"""Spell "Van 't Kruijs" with its apostrophe, which Chess.com's ECOUrl slug drops."""
from alembic import op

revision = "029_van_t_kruijs"
down_revision = "028_position_material"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute(
        "UPDATE games SET opening_name = regexp_replace(opening_name, '\\mVan t Kruijs\\M', 'Van ''t Kruijs', 'g') "
        "WHERE opening_name ~ '\\mVan t Kruijs\\M'"
    )


def downgrade() -> None:
    op.execute(
        "UPDATE games SET opening_name = replace(opening_name, 'Van ''t Kruijs', 'Van t Kruijs') "
        "WHERE opening_name LIKE '%Van ''t Kruijs%'"
    )
