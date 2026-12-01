"""Persist the non-pawn material used to classify game phases."""

import sqlalchemy as sa
from alembic import op

revision = "028_position_material"
down_revision = "027_study_courses"
branch_labels = None
depends_on = None


def upgrade() -> None:
    placement = "split_part(fen, ' ', 1)"
    minor_pieces = f"(octet_length({placement}) - octet_length(translate({placement}, 'nNbB', '')))"
    rooks = f"(octet_length({placement}) - octet_length(translate({placement}, 'rR', '')))"
    queens = f"(octet_length({placement}) - octet_length(translate({placement}, 'qQ', '')))"

    # Let PostgreSQL fill the column in one table rewrite. A separate UPDATE
    # would also leave a dead copy of every row and add entries to each index.
    op.add_column(
        "positions",
        sa.Column(
            "non_pawn_material", sa.Integer(),
            sa.Computed(f"3 * {minor_pieces} + 5 * {rooks} + 9 * {queens}", persisted=True),
            nullable=True,
        ),
    )
    op.execute("ALTER TABLE positions ALTER COLUMN non_pawn_material DROP EXPRESSION")


def downgrade() -> None:
    op.drop_column("positions", "non_pawn_material")
