from collections import Counter
from datetime import UTC, datetime

import pytest
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.models.analysis import AnalysisResult
from app.models.base import Base
from app.models.game import Game
from app.models.game_position import GamePosition
from app.models.position import Position, compute_position_material
from app.models.position_outcome import PositionOutcome
from app.schemas.improvement import PhaseLossOut
from app.services import points_lost
from app.services.points_lost import (
    StudyOpeningFixes,
    build_points_lost,
    expected_score,
    loss_kind,
    opening_verdict,
    out_of_opening,
)

START = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -"
AFTER_E4 = "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq -"
AFTER_E5 = "rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq -"
AFTER_QH5 = "rnbqkbnr/pppp1ppp/8/4p2Q/4P3/8/PPPP1PPP/RNB1KBNR b KQkq -"
AFTER_NF3 = "rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq -"
AFTER_BC4 = "rnbqkbnr/pppp1ppp/8/4p3/2B1P3/8/PPPP1PPP/RNBQK1NR b KQkq -"
# Full armies: a middlegame by material.
MIDDLE = "r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq -"
MIDDLE_AFTER = "r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPPQPPP/RNB1KB1R b KQkq -"
# One rook: an endgame.
ENDING = "8/5k2/8/8/8/8/5K2/7R w - -"
ENDING_AFTER = "8/5k2/8/8/8/8/6K1/7R b - -"
THIRTEEN_POINTS = "3r2k1/8/8/8/8/8/8/R3K1B1 w - -"
FOURTEEN_POINTS = "3r2k1/8/8/8/8/8/8/Q3K3 w - -"
PAWNS_ONLY = "4k3/4p3/8/8/8/8/4P3/4K3 w - -"


class Library:
    """Games for one player, with an evaluation for every position reached."""

    def __init__(self) -> None:
        self.positions: dict[str, int] = {}
        self.evals: dict[int, tuple[int, str, str, int]] = {}
        self.games: list[Game] = []
        self.game_positions: list[GamePosition] = []
        self.outcomes: list[PositionOutcome] = []

    def position(self, fen: str, cp: int, best_uci: str, best_san: str, depth: int = 22) -> int:
        position_id = self.positions.setdefault(fen, len(self.positions) + 1)
        self.evals[position_id] = (cp, best_uci, best_san, depth)
        return position_id

    def game(self, plies: list[tuple[int, str, str | None, str | None]], *,
             opening_name: str = "Test Opening") -> None:
        game_id = len(self.games) + 1
        self.games.append(Game(
            id=game_id,
            chesscom_game_url=f"https://chess.com/game/{game_id}",
            chesscom_game_id=str(game_id),
            username="tester",
            white_username="tester",
            black_username="opponent",
            user_color="white",
            result="1-0",
            user_result="win",
            time_class="rapid",
            time_control="600",
            white_rating=1200,
            black_rating=1200,
            pgn="1. e4 1-0",
            opening_name=opening_name,
            played_at=datetime(2025, 1, game_id % 28 + 1, tzinfo=UTC),
            num_moves=len(plies),
        ))
        for ply, fen, move_uci, move_san in plies:
            self.game_positions.append(GamePosition(
                game_id=game_id, position_id=self.positions[fen], ply=ply,
                move_uci=move_uci, move_san=move_san,
            ))

    async def measure(self, username: str = "tester", *, verify_null_fallback: bool = False, **kwargs):
        engine = create_async_engine("sqlite+aiosqlite:///:memory:")
        async with engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)
        async with async_sessionmaker(engine, expire_on_commit=False)() as session:
            session.add_all(Position(id=position_id, fen=fen) for fen, position_id in self.positions.items())
            session.add_all(self.games)
            await session.flush()
            session.add_all(self.game_positions)
            session.add_all(self.outcomes)
            session.add_all(
                AnalysisResult(
                    position_id=position_id, depth=depth, eval_cp=cp,
                    best_move_uci=best_uci, best_move_san=best_san, multipv_rank=1,
                )
                for position_id, (cp, best_uci, best_san, depth) in self.evals.items()
            )
            await session.commit()
            scope = dict(username=username, color="both", time_class="rapid_blitz", min_user_rating=1000)
            result = await build_points_lost(session, **scope, **kwargs)
            if verify_null_fallback:
                await session.execute(update(Position).values(non_pawn_material=None))
                fallback = await build_points_lost(session, **scope)
                assert fallback.model_dump_json() == result.model_dump_json()
        await engine.dispose()
        return result


def _opening_library() -> Library:
    library = Library()
    library.position(START, 30, "e2e4", "e4")
    library.position(AFTER_E4, 30, "e7e5", "e5")
    library.position(AFTER_E5, 30, "g1f3", "Nf3")
    library.position(AFTER_QH5, -150, "b8c6", "Nc6")
    library.position(AFTER_NF3, 30, "b8c6", "Nc6")
    library.position(AFTER_BC4, -170, "g8f6", "Nf6")
    opening = [(0, START, None, None), (1, AFTER_E4, "e2e4", "e4"), (2, AFTER_E5, "e7e5", "e5")]
    for _ in range(3):
        library.game(opening + [(3, AFTER_QH5, "d1h5", "Qh5")], opening_name="Wayward Queen")
    for _ in range(2):
        library.game(opening + [(3, AFTER_BC4, "f1c4", "Bc4")])
    library.game(opening + [(3, AFTER_NF3, "g1f3", "Nf3")])
    return library


@pytest.mark.asyncio
async def test_a_repeated_losing_opening_move_is_named_with_its_answer() -> None:
    result = await _opening_library().measure()

    assert [fix.played_san for fix in result.opening_fixes] == ["Qh5"]
    fix = result.opening_fixes[0]
    assert fix.best_san == "Nf3"
    assert fix.occurrences == 3
    assert fix.average_loss_cp == 180
    assert fix.fen == AFTER_E5
    assert fix.last_move_uci == "e7e5"
    assert fix.side_to_move == "white"
    assert fix.opening_name == "Wayward Queen"


@pytest.mark.asyncio
async def test_a_losing_move_played_only_twice_is_not_a_fix() -> None:
    # 2.Bc4 loses 2 pawns here, but twice is not yet a habit worth a line on the card.
    result = await _opening_library().measure()
    assert "Bc4" not in {fix.played_san for fix in result.opening_fixes}


@pytest.mark.asyncio
async def test_study_fixes_group_shared_positions_by_opening_and_keep_the_default_report() -> None:
    def study_library() -> Library:
        library = _opening_library()
        library.position(AFTER_BC4, -50, "g8f6", "Nf6")
        library.games[0].opening_name = "Italian Game"
        library.games[1].opening_name = "Italian Game"
        library.games[2].opening_name = "Ruy Lopez"
        return library

    study_fixes = StudyOpeningFixes({
        ("white", "Italian Game"): "italian",
        ("white", "Ruy Lopez"): "ruy_lopez",
        ("white", "Test Opening"): "test",
    })

    result = await study_library().measure(study_opening_fixes=study_fixes)

    assert result == await study_library().measure()
    [report_fix] = result.opening_fixes
    assert (report_fix.opening_name, report_fix.occurrences) == ("Italian Game", 3)
    assert [
        (fix.opening_name, fix.played_san, fix.occurrences, fix.average_loss_cp)
        for fix in study_fixes.rows
    ] == [("Italian Game", "Qh5", 2, 180), ("Test Opening", "Bc4", 2, 80)]


def test_study_fix_budget_prioritizes_one_example_per_opening(monkeypatch) -> None:
    groups = {("white", "Italian Game"): "italian", ("white", "Ruy Lopez"): "ruy_lopez"}
    moves = [
        ((1, "d1h5", "white", "Italian Game"), 1.0),
        ((2, "d1f3", "white", "Italian Game"), 0.75),
        ((3, "d1e2", "white", "Ruy Lopez"), 0.5),
    ]
    fixes = {
        key: points_lost._Fix(occurrences=2, loss_cp=200, lost=impact, best=Counter({("g1f3", "Nf3"): 2}))
        for key, impact in moves
    }
    monkeypatch.setattr(points_lost, "STUDY_FIX_LIMIT", 2)

    assert [key for key, _ in points_lost._choose_study_fixes(fixes, groups)] == [moves[0][0], moves[2][0]]


@pytest.mark.asyncio
async def test_position_material_is_persisted_on_insert() -> None:
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    try:
        async with engine.begin() as connection:
            await connection.run_sync(Position.__table__.create)
        async with async_sessionmaker(engine)() as session:
            session.add_all(Position(fen=fen) for fen in (START, THIRTEEN_POINTS, FOURTEEN_POINTS, PAWNS_ONLY))
            await session.flush()
            stored = dict((await session.execute(select(Position.fen, Position.non_pawn_material))).all())
            assert stored == {START: 62, THIRTEEN_POINTS: 13, FOURTEEN_POINTS: 14, PAWNS_ONLY: 0}
    finally:
        await engine.dispose()


@pytest.mark.parametrize(("fen", "material", "phase"), [
    (START, 62, "middlegame"),
    (THIRTEEN_POINTS, 13, "endgame"),
    (FOURTEEN_POINTS, 14, "middlegame"),
    (PAWNS_ONLY, 0, "endgame"),
])
def test_position_material_preserves_the_phase_boundary(fen, material, phase) -> None:
    assert compute_position_material(fen) == material
    assert points_lost._phase(20, material) == "opening"
    assert points_lost._phase(21, material) == phase


@pytest.mark.asyncio
async def test_phases_are_split_by_ply_then_material() -> None:
    library = _opening_library()
    library.position(MIDDLE, 0, "d2d4", "d4")
    library.position(MIDDLE_AFTER, -300, "c6d4", "Nxd4")
    library.position(ENDING, 500, "h1h7", "Rh7+")
    library.position(ENDING_AFTER, 500, "f7e6", "Ke6")
    library.game([(20, MIDDLE, "b8c6", "Nc6"), (21, MIDDLE_AFTER, "d1e2", "Qe2")])
    library.game([(40, ENDING, "g8f7", "Kf7"), (41, ENDING_AFTER, "f2g2", "Kg2")])

    result = await library.measure(verify_null_fallback=True)

    by_phase = {phase.phase: phase for phase in result.phases}
    assert by_phase["opening"].analyzed_decisions == 6 * 2
    assert by_phase["middlegame"].analyzed_decisions == 1
    assert by_phase["endgame"].analyzed_decisions == 1
    assert sum(phase.share_of_loss for phase in result.phases) == pytest.approx(1.0, abs=1e-3)
    # The middlegame move let the opponent capture: it is filed under that kind.
    kinds = {kind.key: kind for kind in result.kinds}
    assert kinds["left_capturable"].decisions == 1
    assert kinds["left_capturable"].share_of_loss == pytest.approx(1.0)
    # A move that kept a won ending won loses nothing.
    assert by_phase["endgame"].average_loss == 0


@pytest.mark.asyncio
async def test_searches_too_far_apart_are_not_measured() -> None:
    library = _opening_library()
    # The parent searched to 30 and the child to 22 measure the gap, not the move.
    library.position(AFTER_E5, 30, "g1f3", "Nf3", depth=30)
    result = await library.measure()
    assert result.opening_fixes == []
    assert result.analyzed_decisions == 6 * 1


@pytest.mark.asyncio
@pytest.mark.parametrize("has_games", [False, True])
async def test_totals_survive_when_no_decisions_can_be_scored(has_games: bool) -> None:
    library = _opening_library() if has_games else Library()
    library.evals.clear()

    result = await library.measure()

    assert result.total_decisions == (12 if has_games else 0)
    assert result.analyzed_decisions == 0
    assert result.opening_fixes == []


@pytest.mark.asyncio
async def test_reused_pairs_grade_each_visit_and_require_the_preceding_ply() -> None:
    library = Library()
    library.position(MIDDLE, 0, "d2d4", "d4")
    stopped = library.position(MIDDLE_AFTER, 100, "c6d4", "Nxd4", depth=32)
    library.outcomes.append(PositionOutcome(position_id=stopped, white_result=-1, reason="checkmate"))
    parent = (20, MIDDLE, "b8c6", "Nc6")
    for ply in (21, 21, 23):
        library.game([parent, (ply, MIDDLE_AFTER, "d1e2", "Qe2")])

    result = await library.measure(username="TeStEr")

    # The terminal result wins over the search with an incompatible depth.
    # The game with a missing ply contributes to the totals but cannot be graded.
    assert result.total_decisions == 3
    assert result.analyzed_decisions == 2
    assert result.phases[1].analyzed_decisions == 2
    assert result.phases[1].average_loss == pytest.approx(0.4994)
    [opening] = result.out_of_opening
    assert opening.games == 3
    assert opening.average_cp == 0


def test_loss_kinds_follow_the_drill_classifier_order() -> None:
    assert loss_kind(50, "Qxd5", "Nf3") == "small"
    assert loss_kind(300, "Qxd5+", "Nf3") == "left_capturable"
    assert loss_kind(300, "Qh5+", "Nf3") == "allowed_check"
    assert loss_kind(300, "Nf6", "Bxf7+") == "missed_forcing"
    assert loss_kind(300, "Nf6", "Qh5#") == "missed_forcing"
    assert loss_kind(300, "Nf6", "Nf3") == "quiet"
    assert loss_kind(300, None, None) == "quiet"


def test_expected_score_counts_a_pawn_at_equality_more_than_in_a_won_game() -> None:
    assert expected_score(0) == pytest.approx(0.5)
    assert expected_score(300) + expected_score(-300) == pytest.approx(1.0)
    level = expected_score(0) - expected_score(-100)
    winning = expected_score(800) - expected_score(700)
    assert level > 4 * winning


def _phases(opening_share_of_moves: float, opening_share_of_loss: float, decisions: int = 500):
    return [
        PhaseLossOut(phase="opening", analyzed_decisions=decisions,
                     share_of_moves=opening_share_of_moves, share_of_loss=opening_share_of_loss,
                     average_loss=0.03),
        PhaseLossOut(phase="middlegame", analyzed_decisions=decisions,
                     share_of_moves=1 - opening_share_of_moves, share_of_loss=1 - opening_share_of_loss,
                     average_loss=0.05),
        PhaseLossOut(phase="endgame", analyzed_decisions=0, share_of_moves=0, share_of_loss=0,
                     average_loss=0),
    ]


def test_the_opening_verdict_compares_its_loss_with_its_share_of_moves() -> None:
    assert opening_verdict(_phases(0.24, 0.19)) == "lighter"
    assert opening_verdict(_phases(0.24, 0.25)) == "even"
    assert opening_verdict(_phases(0.24, 0.40)) == "heavier"


def test_the_opening_verdict_refuses_thin_evidence() -> None:
    few = points_lost.MIN_PHASE_DECISIONS - 1
    assert opening_verdict(_phases(0.24, 0.10, decisions=few)) == "insufficient"


def test_out_of_opening_is_read_from_each_colour_s_own_side() -> None:
    rows = [
        # White: level, level, a pawn up.
        ("white", "win", 20), ("white", "loss", -30), ("white", "win", 150),
        # Black: White's view +250 is Black two and a half pawns down.
        ("black", "loss", 250), ("black", "loss", 120), ("black", "win", 0), ("black", "draw", 10),
    ]
    white, black = out_of_opening(rows)
    assert (white.color, white.games, white.average_cp, white.worse_share) == ("white", 3, 47, 0.0)
    assert white.score_when_worse is None
    assert (black.games, black.average_cp, black.worse_share) == (4, -95, 0.5)
    assert black.score_when_worse == 0.0
    assert black.score_when_level == 0.75
