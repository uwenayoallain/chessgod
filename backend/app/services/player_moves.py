"""What one player played from a position, counted from their own games.

`positions.total_games` and `position_moves.game_count` are kept by the tree
builder across every imported game, whoever it belongs to. They are right for
deciding which positions are worth fetching master data for and wrong for
anything shown to a player as theirs: with three accounts imported, a player
with 4,411 rapid and blitz games was told "Your games from here: 25,306", and
Theory Deviations listed another account's opening moves as "your move".

Everything here counts games, once each: a game that reaches a position twice
and plays the same move both times is one game for that move.
"""

from __future__ import annotations

from dataclasses import dataclass

from sqlalchemy import and_, case, distinct, func, literal, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from app.models.game import Game
from app.models.game_position import GamePosition
from app.models.position import Position
from app.models.position_move import PositionMove


@dataclass(frozen=True)
class PlayerMove:
    """One move from one position, with the attribute names `PositionMove` uses."""

    from_position_id: int
    to_position_id: int
    move_uci: str
    move_san: str
    move_number: int
    game_count: int
    white_wins: int
    draws: int
    black_wins: int


def _result_count(column, result: str):
    return func.sum(case((column == result, 1), else_=0))


def _player_move(row) -> PlayerMove:
    return PlayerMove(
        from_position_id=row.from_position_id,
        to_position_id=row.to_position_id,
        move_uci=row.move_uci,
        move_san=row.move_san or row.move_uci,
        move_number=row.ply,
        game_count=row.game_count,
        white_wins=row.white_wins or 0,
        draws=row.draws or 0,
        black_wins=row.black_wins or 0,
    )


async def load_player_moves(
    session: AsyncSession, position_id: int, username: str
) -> list[PlayerMove]:
    """Moves played from a position in one player's games, most played first.

    Either side's moves count, as they did when the library held one player:
    this is "what happened in your games from here".
    """

    child = aliased(GamePosition)
    played = (
        select(
            child.move_uci,
            func.min(child.move_san).label("move_san"),
            func.min(child.position_id).label("to_position_id"),
            func.min(child.ply).label("ply"),
            func.min(Game.result).label("result"),
        )
        .select_from(GamePosition)
        .join(Game, Game.id == GamePosition.game_id)
        .join(
            child,
            and_(
                child.game_id == GamePosition.game_id,
                child.ply == GamePosition.ply + 1,
                child.move_uci.is_not(None),
            ),
        )
        .where(GamePosition.position_id == position_id, Game.username == username)
        .group_by(GamePosition.game_id, child.move_uci)
        .subquery()
    )
    game_count = func.count().label("game_count")
    move_san = func.min(played.c.move_san).label("move_san")
    rows = await session.execute(
        select(
            literal(position_id).label("from_position_id"),
            played.c.move_uci,
            move_san,
            func.min(played.c.to_position_id).label("to_position_id"),
            func.min(played.c.ply).label("ply"),
            game_count,
            _result_count(played.c.result, "1-0").label("white_wins"),
            _result_count(played.c.result, "1/2-1/2").label("draws"),
            _result_count(played.c.result, "0-1").label("black_wins"),
        )
        .group_by(played.c.move_uci)
        .order_by(game_count.desc(), move_san.asc())
    )
    return [_player_move(row) for row in rows]


async def load_player_candidate_positions(
    session: AsyncSession,
    username: str,
    color: str,
    min_games: int,
    limit: int,
) -> list[tuple[Position, list[PositionMove], PlayerMove]]:
    """Positions where the player chose a move, with the move they choose most.

    Only the player's own moves: with `color` white, the games they had White
    and the plies White moved on. A position they only met from the other side
    was the opponent's decision, and what opponents play there is not a
    deviation of theirs. Each position comes back with the library's
    `PositionMove` rows from it, which is where the master data lives.
    """

    is_white = color == "white"
    limit = max(1, min(limit, 5_000))
    parent = aliased(GamePosition)
    # A game from the standard start has White on the odd plies.
    own_ply = GamePosition.ply % 2 == (1 if is_white else 0)
    per_game = (
        select(
            parent.position_id.label("from_position_id"),
            GamePosition.move_uci,
            Game.id.label("game_id"),
            func.min(GamePosition.move_san).label("move_san"),
            func.min(GamePosition.position_id).label("to_position_id"),
            func.min(GamePosition.ply).label("ply"),
            func.min(Game.result).label("result"),
        )
        .select_from(Game)
        .join(GamePosition, GamePosition.game_id == Game.id)
        .join(
            parent,
            and_(parent.game_id == Game.id, parent.ply == GamePosition.ply - 1),
        )
        .where(
            Game.username == username,
            Game.user_color == color,
            GamePosition.move_uci.is_not(None),
            own_ply,
        )
        .group_by(parent.position_id, GamePosition.move_uci, Game.id)
        .cte("player_moves_per_game")
    )
    position_games = func.count(distinct(per_game.c.game_id)).label("position_games")
    busiest = (
        select(per_game.c.from_position_id, position_games)
        .group_by(per_game.c.from_position_id)
        .having(func.count(distinct(per_game.c.game_id)) >= min_games)
        .order_by(position_games.desc(), per_game.c.from_position_id.asc())
        .limit(limit)
        .subquery()
    )
    game_count = func.count().label("game_count")
    move_san = func.min(per_game.c.move_san).label("move_san")
    rows = (
        await session.execute(
            select(
                per_game.c.from_position_id,
                per_game.c.move_uci,
                move_san,
                func.min(per_game.c.to_position_id).label("to_position_id"),
                func.min(per_game.c.ply).label("ply"),
                game_count,
                _result_count(per_game.c.result, "1-0").label("white_wins"),
                _result_count(per_game.c.result, "1/2-1/2").label("draws"),
                _result_count(per_game.c.result, "0-1").label("black_wins"),
                busiest.c.position_games,
            )
            .join(busiest, busiest.c.from_position_id == per_game.c.from_position_id)
            .group_by(per_game.c.from_position_id, per_game.c.move_uci, busiest.c.position_games)
            .order_by(
                busiest.c.position_games.desc(),
                per_game.c.from_position_id.asc(),
                game_count.desc(),
                move_san.asc(),
            )
        )
    ).all()
    if not rows:
        return []

    # Ordered by the position, then by the move's games: the first row of each
    # position is the move the player chooses most.
    top_moves: dict[int, PlayerMove] = {}
    for row in rows:
        if row.from_position_id not in top_moves:
            top_moves[row.from_position_id] = _player_move(row)

    position_ids = list(top_moves)
    positions = {
        position.id: position
        for position in (
            await session.execute(select(Position).where(Position.id.in_(position_ids)))
        ).scalars()
    }
    library_moves: dict[int, list[PositionMove]] = {}
    for move in (
        await session.execute(
            select(PositionMove)
            .where(
                PositionMove.from_position_id.in_(position_ids),
                PositionMove.is_white_move == is_white,
            )
            .order_by(PositionMove.game_count.desc(), PositionMove.move_san.asc())
        )
    ).scalars():
        library_moves.setdefault(move.from_position_id, []).append(move)

    return [
        (positions[position_id], library_moves.get(position_id, []), top_move)
        for position_id, top_move in top_moves.items()
        if position_id in positions
    ]
