from __future__ import annotations

from datetime import datetime

from sqlalchemy import DateTime, Integer, Text, func
from sqlalchemy.engine import ExecutionContext
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base


def compute_position_material(fen: str) -> int:
    """Return both sides' combined material in knights, bishops, rooks and queens."""
    pieces = fen.partition(" ")[0].lower()
    return (
        3 * (pieces.count("n") + pieces.count("b"))
        + 5 * pieces.count("r")
        + 9 * pieces.count("q")
    )


def _default_non_pawn_material(context: ExecutionContext) -> int:
    return compute_position_material(context.get_current_parameters()["fen"])


class Position(Base):
    __tablename__ = "positions"

    id: Mapped[int] = mapped_column(primary_key=True)
    fen: Mapped[str] = mapped_column(Text, unique=True, index=True)
    non_pawn_material: Mapped[int | None] = mapped_column(Integer, default=_default_non_pawn_material)
    total_games: Mapped[int] = mapped_column(Integer, default=0)
    white_wins: Mapped[int] = mapped_column(Integer, default=0)
    draws: Mapped[int] = mapped_column(Integer, default=0)
    black_wins: Mapped[int] = mapped_column(Integer, default=0)
    master_total: Mapped[int | None] = mapped_column(Integer, nullable=True)
    master_white: Mapped[int | None] = mapped_column(Integer, nullable=True)
    master_draws: Mapped[int | None] = mapped_column(Integer, nullable=True)
    master_black: Mapped[int | None] = mapped_column(Integer, nullable=True)
    master_eco: Mapped[str | None] = mapped_column(Text, nullable=True)
    master_opening_name: Mapped[str | None] = mapped_column(Text, nullable=True)
    master_fetched_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
