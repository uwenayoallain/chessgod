"""Tests for the Study Coach and Grandmaster Playbook curriculum."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import chess
import pytest
import pytest_asyncio
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.models.analysis import AnalysisResult
from app.models.base import Base
from app.models.game import Game
from app.models.game_position import GamePosition
from app.models.position import Position
from app.services.study_advisor import _match_opening_playbook, build_study_guide, serialize_playbook
from app.services.study_courses import BUILTIN_COURSE_PRESETS, parse_pgn_chapters
from app.services.study_curriculum import PLAYBOOKS


@pytest_asyncio.fixture
async def db_session():
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    factory = async_sessionmaker(engine, expire_on_commit=False)
    async with factory() as session:
        yield session
    await engine.dispose()


def test_all_playbook_tabiya_fens_are_valid_and_match_color() -> None:
    """Every opening/strategy tabiya FEN must parse cleanly in python-chess."""
    assert len(PLAYBOOKS) >= 12
    for pb in PLAYBOOKS:
        assert pb.core_ideas, f"{pb.id} must have core_ideas"
        assert pb.courses, f"{pb.id} must have at least one recommended course"
        if pb.tabiya_fen:
            # 4-field FENs expand cleanly when given halfmove/fullmove counters.
            board = chess.Board(f"{pb.tabiya_fen} 0 1")
            assert board.is_valid(), f"Invalid tabiya_fen in {pb.id}: {pb.tabiya_fen}"
            if pb.category == "opening" and pb.color in ("white", "black"):
                expected_turn = chess.WHITE if pb.color == "white" else chess.BLACK
                assert (
                    board.turn == expected_turn
                ), f"{pb.id} color is {pb.color} but FEN turn is {'white' if board.turn else 'black'}"


def test_every_tabiya_holds_material_a_real_game_could_reach() -> None:
    """Three tabiyas were typos: a missing c-pawn, two light-squared bishops, a rook endgame with one rook.

    Each read as a real position on the board and only an engine or a careful eye caught
    them. `make course-audit` checks the same, plus the engine's view of each opening tabiya.
    """
    for pb in PLAYBOOKS:
        if not pb.tabiya_fen:
            continue
        board = chess.Board(f"{pb.tabiya_fen} 0 1")
        for color in (chess.WHITE, chess.BLACK):
            shades = [
                (chess.square_file(sq) + chess.square_rank(sq)) % 2
                for sq in board.pieces(chess.BISHOP, color)
            ]
            assert len(shades) == len(set(shades)), f"{pb.id}: two bishops on one square colour"
        label = f"{pb.tabiya_label or ''} {pb.structure_name or ''}".lower()
        for word, piece in (("rook", chess.ROOK), ("queen", chess.QUEEN), ("bishop", chess.BISHOP),
                            ("knight", chess.KNIGHT)):
            if f"{word} endgame" in label:
                assert board.pieces(piece, chess.WHITE) and board.pieces(piece, chess.BLACK), (
                    f"{pb.id}: labelled a {word} endgame without a {word} on each side"
                )
        if pb.category == "opening":
            # Opening tabiyas come straight from move one: every pawn is accounted for.
            for color in (chess.WHITE, chess.BLACK):
                assert len(board.pieces(chess.PAWN, color)) >= 6, f"{pb.id}: pawns missing from an opening"


def test_all_playbooks_reference_their_matching_course_presets() -> None:
    actual = {playbook.id: playbook.course_preset_id for playbook in PLAYBOOKS}
    assert actual == {
        "quiet_moves_planning": "middlegame_mastery_white",
        "blunder_prevention": "middlegame_mastery_white",
        "tactical_punishment": "middlegame_mastery_white",
        "defensive_resilience": "defense_endgame_mastery_white",
        "endgame_technique": "defense_endgame_mastery_white",
        "session_discipline": None,
        "italian_white": "italian_giuoco_white",
        "italian_black": "scotch_kings_gambit_black",
        "scotch_black": "scotch_kings_gambit_black",
        "kings_gambit_black": "scotch_kings_gambit_black",
        "qgd_vs_d4_black": "qgd_vs_d4_black",
        "london_white": "london_aggressive_white",
        "sicilian_white": "anti_sicilian_caro_white",
        "caro_kann_white": "anti_sicilian_caro_white",
        "french_white": "french_pirc_white",
        "scandinavian_white": "anti_sicilian_caro_white",
        "pirc_modern_white": "french_pirc_white",
        "ruy_lopez_e4_e5": "ruy_lopez_black",
        "philidor_and_e4_sidelines_white": "philidor_petrov_white",
        "bishops_and_e5_sidelines_black": "bishops_e5_sidelines_black",
        "reti_fianchetto_white": "philidor_petrov_white",
    }
    assert all(preset_id is None or preset_id in BUILTIN_COURSE_PRESETS for preset_id in actual.values())


# The chapters of the linked course that teach each playbook, and a word every
# one of those chapter titles carries, so "Start learning" lands on the right
# opening rather than on chapter 1 of a shared course.
EXPECTED_COURSE_CHAPTERS = {
    "quiet_moves_planning": ((1, 2, 3), ("Carlsbad", "Prophylaxis", "Outpost")),
    "blunder_prevention": ((4,), ("Blunder-Check",)),
    "tactical_punishment": ((4,), ("Loose Pieces",)),
    "defensive_resilience": ((1,), ("Active Defense",)),
    "endgame_technique": ((2, 3), ("Rook Endgame", "King Activity")),
    "session_discipline": ((), ()),
    "italian_white": ((), ()),
    "italian_black": ((3,), ("Italian",)),
    "scotch_black": ((1,), ("Scotch",)),
    "kings_gambit_black": ((2,), ("King's Gambit",)),
    "qgd_vs_d4_black": ((), ()),
    "london_white": ((), ()),
    "sicilian_white": ((1, 2), ("Rossolimo", "Closed Sicilian")),
    "caro_kann_white": ((3,), ("Caro-Kann",)),
    "french_white": ((1, 2), ("French", "French")),
    "scandinavian_white": ((4,), ("Scandinavian",)),
    "pirc_modern_white": ((3,), ("150 Attack",)),
    "ruy_lopez_e4_e5": ((), ()),
    "philidor_and_e4_sidelines_white": ((1, 2), ("Philidor", "Petrov")),
    "bishops_and_e5_sidelines_black": ((), ()),
    "reti_fianchetto_white": ((3,), ("Reti",)),
}


def test_every_playbook_targets_the_chapters_that_teach_it() -> None:
    assert {playbook.id for playbook in PLAYBOOKS} == set(EXPECTED_COURSE_CHAPTERS)
    for playbook in PLAYBOOKS:
        chapters, keywords = EXPECTED_COURSE_CHAPTERS[playbook.id]
        assert playbook.course_chapters == chapters, playbook.id
        if playbook.course_preset_id is None:
            assert playbook.course_chapters == ()
            continue
        preset = BUILTIN_COURSE_PRESETS[playbook.course_preset_id]
        titles = [chapter["title"] for chapter in parse_pgn_chapters(preset["pgn"], preset["color"])]
        assert len(set(playbook.course_chapters)) == len(playbook.course_chapters), playbook.id
        assert list(playbook.course_chapters) == sorted(playbook.course_chapters), playbook.id
        assert all(1 <= position <= len(titles) for position in playbook.course_chapters), playbook.id
        for position, keyword in zip(playbook.course_chapters, keywords, strict=True):
            assert keyword in titles[position - 1], (playbook.id, position, titles[position - 1])


def test_opening_playbooks_link_a_course_of_their_own_colour() -> None:
    for playbook in PLAYBOOKS:
        if playbook.category != "opening" or playbook.color not in ("white", "black"):
            continue
        assert playbook.course_preset_id is not None, playbook.id
        assert BUILTIN_COURSE_PRESETS[playbook.course_preset_id]["color"] == playbook.color, playbook.id


def test_ruy_lopez_playbook_teaches_the_black_ruy_lopez_course() -> None:
    playbook = next(item for item in PLAYBOOKS if item.id == "ruy_lopez_e4_e5")
    assert (playbook.course_preset_id, playbook.course_chapters) == ("ruy_lopez_black", ())
    preset = BUILTIN_COURSE_PRESETS["ruy_lopez_black"]
    assert preset["color"] == "black"
    for chapter in parse_pgn_chapters(preset["pgn"], preset["color"]):
        main = chapter["lines"][0]["moves"]
        assert [move["san"] for move in main[:5]] == ["e4", "e5", "Nf3", "Nc6", "Bb5"]


def test_serialize_playbook_returns_json_lists() -> None:
    for playbook in PLAYBOOKS:
        data = serialize_playbook(playbook)
        assert data["course_chapters"] == list(playbook.course_chapters)
        assert isinstance(data["course_chapters"], list)
        # A bare string in a tuple field would serialize as a list of single characters.
        for key in ("core_ideas", "white_plans", "black_plans", "key_breaks", "piece_guide", "checklist", "common_traps"):
            assert isinstance(data[key], list)
            assert all(isinstance(item, str) and len(item) > 1 for item in data[key]), (playbook.id, key)
    sicilian = serialize_playbook(next(item for item in PLAYBOOKS if item.id == "sicilian_white"))
    assert sicilian["course_chapters"] == [1, 2]


def test_match_opening_playbook_distinguishes_color_and_structure() -> None:
    assert _match_opening_playbook("black", "C45", "Scotch Game 3...exd4").id == "scotch_black"
    assert _match_opening_playbook("black", "D02", "Queen's Pawn Opening Zukertort Chigorin").id == "qgd_vs_d4_black"
    assert _match_opening_playbook("white", "D02", "London System").id == "london_white"
    assert _match_opening_playbook("white", "B13", "Caro Kann Defense Exchange Variation").id == "caro_kann_white"
    assert _match_opening_playbook("white", "B30", "Sicilian Defense Old Sicilian").id == "sicilian_white"
    assert _match_opening_playbook("white", "C50", "Italian Game").id == "italian_white"
    assert _match_opening_playbook("black", "C50", "Giuoco Piano Game").id == "italian_black"
    assert _match_opening_playbook("white", "B01", "Scandinavian Defense").id == "scandinavian_white"


@pytest.mark.asyncio
async def test_build_study_guide_surfaces_real_opening_leaks(db_session) -> None:
    """A player losing heavily in the Scotch and Chigorin gets those exact playbooks recommended."""
    now = datetime.now(UTC)
    games: list[Game] = []
    # 12 Black Scotch games: 2 wins, 10 losses -> 83.3% loss rate
    for i in range(12):
        res = "win" if i < 2 else "loss"
        games.append(
            Game(
                chesscom_game_url=f"https://chess.com/game/scotch-{i}",
                username="tester",
                white_username=f"opp-{i}",
                black_username="tester",
                user_color="black",
                result="0-1" if res == "win" else "1-0",
                user_result=res,
                time_class="rapid",
                white_rating=1700,
                black_rating=1700,
                pgn="1. e4 e5 2. Nf3 Nc6 3. d4 exd4 *",
                eco="C45",
                opening_name="Scotch Game 3...exd4 4.Nxd4 Nxd4 5.Qxd4",
                played_at=now,
            )
        )
    # Five White Italian games meet the cutoff even with a winning record.
    for i in range(5):
        res = "win" if i < 4 else "draw"
        games.append(
            Game(
                chesscom_game_url=f"https://chess.com/game/italian-{i}",
                username="tester",
                white_username="tester",
                black_username=f"opp2-{i}",
                user_color="white",
                result="1-0" if res == "win" else "1/2-1/2",
                user_result=res,
                time_class="rapid",
                white_rating=1720,
                black_rating=1700,
                pgn="1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5 *",
                eco="C50",
                opening_name="Giuoco Piano Game",
                played_at=now,
            )
        )
    db_session.add_all(games)
    await db_session.commit()

    guide = await build_study_guide(
        db_session,
        username="tester",
        time_class="rapid_blitz",
        min_user_rating=1000,
    )

    rec_ids = [item["playbook_id"] for item in guide["recommended"]]
    assert "scotch_black" in rec_ids
    scotch = next(item["playbook"] for item in guide["recommended"] if item["playbook_id"] == "scotch_black")
    assert scotch["course_preset_id"] == "scotch_kings_gambit_black"
    assert "italian_white" in rec_ids
    assert [item["playbook_id"] for item in guide["your_openings"]] == ["scotch_black", "italian_white"]
    assert [
        tuple(item[field] for field in ("games", "wins", "draws", "losses", "color"))
        for item in guide["your_openings"]
    ] == [(12, 2, 0, 10, "black"), (5, 4, 1, 0, "white")]
    assert guide["player_snapshot"]["latest_rating"] in (1700, 1720)
    assert len(guide["catalog"]) == len(PLAYBOOKS)
    assert {item["id"]: item["course_preset_id"] for item in guide["catalog"]} == {
        playbook.id: playbook.course_preset_id for playbook in PLAYBOOKS
    }
    assert {item["id"]: item["course_chapters"] for item in guide["catalog"]} == {
        playbook.id: list(playbook.course_chapters) for playbook in PLAYBOOKS
    }


@pytest.mark.asyncio
async def test_study_guide_keeps_the_repertoire_and_groups_fixes_by_real_opening(db_session) -> None:
    now = datetime.now(UTC)
    openings = [
        ("white", "C50", "Italian Game"),
        ("white", "C60", "Ruy Lopez"),
        ("white", "B10", "Caro Kann Defense"),
        ("white", "C00", "French Defense"),
        ("white", "D02", "London System"),
        ("white", "B20", "Sicilian Defense"),
        ("white", "B01", "Scandinavian Defense"),
        ("white", "B07", "Pirc Defense"),
        ("black", "C50", "Italian Game"),
        ("black", "C45", "Scotch Game"),
        ("black", "D37", "Queen's Gambit Declined"),
        ("black", "C30", "King's Gambit"),
    ]
    games = []
    for opening_index, (color, eco, name) in enumerate(openings):
        for i in range(5):
            games.append(Game(
                username="repertoire",
                chesscom_game_url=f"https://chess.com/game/repertoire-{opening_index}-{i}",
                white_username="repertoire" if color == "white" else "opponent",
                black_username="repertoire" if color == "black" else "opponent",
                user_color=color,
                result="1-0" if color == "white" else "0-1",
                user_result="win",
                time_class="rapid",
                white_rating=1500,
                black_rating=1500,
                pgn="1. e4 *",
                eco=eco,
                opening_name=name,
                played_at=now - timedelta(days=366) if opening_index == 7 and i == 4 else now,
            ))
    db_session.add_all(games)

    board = chess.Board()
    board.push_san("e4")
    board.push_san("e5")
    parent = Position(fen=" ".join(board.fen().split()[:4]))
    board.push_san("Nf3")
    child = Position(fen=" ".join(board.fen().split()[:4]))
    db_session.add_all([parent, child])
    await db_session.flush()
    db_session.add_all([
        AnalysisResult(position_id=parent.id, depth=22, eval_cp=20, best_move_uci="f1c4", best_move_san="Bc4"),
        AnalysisResult(position_id=child.id, depth=22, eval_cp=-60, best_move_uci="b8c6", best_move_san="Nc6"),
    ])
    for game in [*games[:2], *games[5:7]]:
        db_session.add_all([
            GamePosition(game_id=game.id, position_id=parent.id, ply=2, move_uci="e7e5", move_san="e5"),
            GamePosition(game_id=game.id, position_id=child.id, ply=3, move_uci="g1f3", move_san="Nf3"),
        ])
    await db_session.commit()

    guide = await build_study_guide(db_session, username="repertoire")

    by_id = {item["playbook_id"]: item for item in guide["your_openings"]}
    assert set(by_id) == {
        _match_opening_playbook(color, eco, name).id
        for index, (color, eco, name) in enumerate(openings)
        if index != 7
    }
    assert len(by_id) == 11
    assert len(guide["recommended"]) == 10
    for playbook_id, name in (("italian_white", "Italian Game"), ("ruy_lopez_e4_e5", "Ruy Lopez")):
        [fix] = by_id[playbook_id]["concrete_fixes"]
        assert fix["opening_name"] == name
        assert fix["occurrences"] == 2
        assert fix["average_loss_cp"] == 80
        assert fix["last_move_uci"] == "e7e5"
        assert fix["best_uci"] == "f1c4"
    assert by_id["italian_black"]["concrete_fixes"] == []


@pytest.mark.asyncio
async def test_study_guide_shares_the_points_and_habits_cache(db_session, monkeypatch) -> None:
    """A cold guide publishes the entries its pages read, and a second guide builds nothing."""
    from app.services import study_advisor
    from app.services.cache import get_shared_cache

    now = datetime.now(UTC)
    db_session.add_all([
        Game(
            chesscom_game_url=f"https://chess.com/game/cache-{i}",
            username="cached",
            white_username="cached",
            black_username=f"opp-{i}",
            user_color="white",
            result="0-1",
            user_result="loss",
            time_class="blitz",
            white_rating=1500,
            black_rating=1500,
            pgn="1. d4 d5 2. Bf4 *",
            eco="D02",
            opening_name="London System",
            played_at=now,
        )
        for i in range(12)
    ])
    await db_session.commit()

    cold = await build_study_guide(db_session, username="cached", time_class="rapid_blitz", min_user_rating=1000)

    cache = get_shared_cache()
    points = await cache.get_json(await cache.versioned_key("improvement:losses:cached:v2:both:rapid_blitz:1000"))
    habits = await cache.get_json(await cache.versioned_key("improvement:habits:cached:1000"))
    assert points is not None and points["username"] == "cached"
    assert habits is not None and habits["username"] == "cached"
    assert await cache.get_json("improvement:losseslast:cached:v2:both:rapid_blitz:1000") == points
    assert await cache.get_json("training:habitslast:cached:1000") == habits

    async def no_build(*_args, **_kwargs):
        raise AssertionError("a fresh cache entry must be reused")

    monkeypatch.setattr(study_advisor, "build_points_lost", no_build)
    monkeypatch.setattr(study_advisor, "build_habits", no_build)
    warm = await build_study_guide(db_session, username="cached", time_class="rapid_blitz", min_user_rating=1000)
    assert warm == cold
    assert "london_white" in [item["playbook_id"] for item in warm["recommended"]]

    # New evidence bumps the generation: the next guide rebuilds instead of reusing.
    await cache.delete_prefix("improvement:losses:cached:", versioned_only=True)
    with pytest.raises(AssertionError, match="fresh cache entry"):
        await build_study_guide(db_session, username="cached", time_class="rapid_blitz", min_user_rating=1000)
