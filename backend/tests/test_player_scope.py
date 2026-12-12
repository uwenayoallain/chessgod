"""A second imported account must not show up in the first one's numbers.

`positions.total_games` and `position_moves.game_count` count every imported
game by anyone. The opening tree, "You against the book" and Theory Deviations
read them as the active player's: with three accounts imported, a player with
4,411 rapid and blitz games was shown "Your games from here: 25,306".
"""

from datetime import UTC, datetime

import pytest
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.models.base import Base
from app.models.game import Game
from app.models.game_position import GamePosition
from app.models.position import Position
from app.models.position_move import PositionMove
from app.routers.theory import theory_compare, theory_deviations
from app.routers.tree import get_games_for_position, get_position_tree
from app.services.cache import get_shared_cache


def game(game_id: int, username: str, user_color: str, result: str, day: int = 1) -> Game:
    won = (result == "1-0") == (user_color == "white")
    opponent = "opponent"
    return Game(
        id=game_id,
        chesscom_game_url=f"https://chess.com/game/{game_id}",
        chesscom_game_id=str(game_id),
        username=username,
        white_username=username if user_color == "white" else opponent,
        black_username=opponent if user_color == "white" else username,
        user_color=user_color,
        result=result,
        user_result="draw" if result == "1/2-1/2" else "win" if won else "loss",
        time_class="rapid",
        time_control="600",
        white_rating=1500,
        black_rating=1500,
        pgn="pgn",
        eco=None,
        opening_name=None,
        played_at=datetime(2024, 1, day, tzinfo=UTC),
        num_moves=1,
    )


def first_move(game_id: int, to_position_id: int, san: str, uci: str) -> list[GamePosition]:
    return [
        GamePosition(game_id=game_id, position_id=1, ply=0, move_san=None, move_uci=None),
        GamePosition(game_id=game_id, position_id=to_position_id, ply=1, move_san=san, move_uci=uci),
    ]


async def library() -> tuple[object, AsyncSession]:
    """`mine` opens 1.e4 three times; `other` opens 1.b3 nine times.

    The masters play 1.d4 here, so both players deviate, each with their own
    move. The library-wide counters say what they said on the real database:
    twelve games, 1.b3 the "usual" move.
    """

    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    session_factory = async_sessionmaker(engine, expire_on_commit=False)
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)
    session = session_factory()

    session.add_all(
        [
            Position(
                id=1, fen="start", total_games=12, white_wins=8, draws=0, black_wins=4,
                master_eco="A00", master_opening_name="Start",
                master_fetched_at=datetime(2024, 1, 1, tzinfo=UTC),
                master_total=100, master_white=40, master_draws=30, master_black=30,
            ),
            Position(id=2, fen="after-e4", total_games=3, white_wins=2, draws=0, black_wins=1),
            Position(id=3, fen="after-b3", total_games=9, white_wins=6, draws=0, black_wins=3),
            Position(id=4, fen="after-d4", total_games=0, white_wins=0, draws=0, black_wins=0),
        ]
    )
    session.add_all(
        [
            PositionMove(
                from_position_id=1, to_position_id=2, move_san="e4", move_uci="e2e4",
                move_number=1, is_white_move=True, game_count=3, white_wins=2, draws=0, black_wins=1,
            ),
            PositionMove(
                from_position_id=1, to_position_id=3, move_san="b3", move_uci="b2b3",
                move_number=1, is_white_move=True, game_count=9, white_wins=6, draws=0, black_wins=3,
            ),
            PositionMove(
                from_position_id=1, to_position_id=4, move_san="d4", move_uci="d2d4",
                move_number=1, is_white_move=True, game_count=0, white_wins=0, draws=0, black_wins=0,
                master_game_count=100, master_white_wins=40, master_draws=30, master_black_wins=30,
            ),
        ]
    )
    for game_id in (1, 2, 3):
        session.add(game(game_id, "mine", "white", "1-0" if game_id < 3 else "0-1", day=game_id))
        session.add_all(first_move(game_id, 2, "e4", "e2e4"))
    for game_id in range(10, 19):
        session.add(game(game_id, "other", "white", "1-0" if game_id < 16 else "0-1", day=20))
        session.add_all(first_move(game_id, 3, "b3", "b2b3"))
    await session.commit()
    return engine, session


@pytest.mark.asyncio
async def test_the_opening_tree_counts_only_the_players_games() -> None:
    engine, session = await library()
    try:
        everyone = await get_position_tree(fen="start", color="both", time_class=None, session=session)
        assert everyone.total_games == 12

        mine = await get_position_tree(
            fen="start", color="both", time_class=None, username="mine", session=session
        )
        assert mine.total_games == 3
        assert (mine.white_wins, mine.draws, mine.black_wins) == (2, 0, 1)
        assert [(move.san, move.game_count) for move in mine.moves] == [("e4", 3)]

        # The filters still apply on top of the player.
        as_black = await get_position_tree(
            fen="start", color="black", time_class=None, username="mine", session=session
        )
        assert as_black.total_games == 0 and as_black.moves == []

        nobody = await get_position_tree(
            fen="start", color="both", time_class=None, username="stranger", session=session
        )
        assert nobody.total_games == 0 and nobody.moves == []
    finally:
        await session.close()
        await engine.dispose()


@pytest.mark.asyncio
async def test_games_from_a_position_are_the_players_own() -> None:
    engine, session = await library()
    try:
        everyone = await get_games_for_position(fen="start", page=1, per_page=50, session=session)
        assert everyone.total == 12

        mine = await get_games_for_position(
            fen="start", page=1, per_page=50, username="mine", session=session
        )
        assert mine.total == 3
        assert [row.id for row in mine.games] == [3, 2, 1]
    finally:
        await session.close()
        await engine.dispose()


@pytest.mark.asyncio
async def test_your_moves_against_the_book_are_the_players_own() -> None:
    engine, session = await library()
    try:
        everyone = await theory_compare(fen="start", session=session)
        assert [(move.san, move.game_count) for move in everyone.user_moves][:2] == [("b3", 9), ("e4", 3)]

        mine = await theory_compare(fen="start", username="mine", session=session)
        assert [(move.san, move.game_count) for move in mine.user_moves] == [("e4", 3)]
        # White to move, two of the three won by White.
        assert mine.user_moves[0].win_rate == pytest.approx(0.6667, abs=1e-4)
        # The book is the same whoever asks.
        assert [move.san for move in mine.master_moves] == [move.san for move in everyone.master_moves]
        assert mine.master_data_state == everyone.master_data_state == "synced"

        stranger = await theory_compare(fen="start", username="stranger", session=session)
        assert stranger.user_moves == []
        assert [move.san for move in stranger.master_moves] == [move.san for move in mine.master_moves]
    finally:
        await session.close()
        await engine.dispose()


@pytest.mark.asyncio
async def test_a_deviation_is_the_players_own_move_in_their_own_game() -> None:
    engine, session = await library()
    await get_shared_cache().delete_prefix("deviations:")
    try:
        mine = await theory_deviations(color="white", min_games=2, username="mine", session=session)
        assert len(mine) == 1
        deviation = mine[0]
        assert (deviation.user_top_move.san, deviation.user_top_move.game_count) == ("e4", 3)
        assert deviation.master_top_move.san == "d4"
        # The game it opens is the player's newest with that move, not the other account's.
        assert deviation.representative_game_id == 3
        assert deviation.representative_user_result == "loss"

        other = await theory_deviations(color="white", min_games=2, username="other", session=session)
        assert [(row.user_top_move.san, row.user_top_move.game_count) for row in other] == [("b3", 9)]
        assert other[0].representative_game_id == 18

        # Three games do not reach a floor of five, whatever the library holds.
        assert await theory_deviations(color="white", min_games=5, username="mine", session=session) == []
        # Nobody played these positions as Black.
        assert await theory_deviations(color="black", min_games=1, username="mine", session=session) == []
    finally:
        await get_shared_cache().delete_prefix("deviations:")
        await session.close()
        await engine.dispose()


@pytest.mark.asyncio
async def test_an_opponents_move_is_not_the_players_deviation() -> None:
    """With Black, 1.b3 on the board was the opponent's choice."""

    engine, session = await library()
    await get_shared_cache().delete_prefix("deviations:")
    try:
        for game_id in range(30, 35):
            session.add(game(game_id, "mine", "black", "1-0", day=5))
            session.add_all(first_move(game_id, 3, "b3", "b2b3"))
        await session.commit()

        mine = await theory_deviations(color="white", min_games=2, username="mine", session=session)
        assert [(row.user_top_move.san, row.user_top_move.game_count) for row in mine] == [("e4", 3)]
    finally:
        await get_shared_cache().delete_prefix("deviations:")
        await session.close()
        await engine.dispose()
