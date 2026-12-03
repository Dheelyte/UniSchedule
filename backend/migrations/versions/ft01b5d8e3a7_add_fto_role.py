"""Add the FTO role (Faculty Timetable Officer) and remember each editor access holder's earlier role

Revision ID: ft01b5d8e3a7
Revises: tp01c4e8a2b6
Create Date: 2026-11-30 00:00:00.000000

Adds a value to the role enum and one column to editor_handovers, and changes
nothing else. No existing account is converted.

The column records the role a holder goes back to when the editor access is
returned. Its server default, FACULTY_VIEWER, is right for every handover made
so far (only Faculty Viewers could receive the access) and for any the previous
version of the code makes while this is applied, since it never writes the
column.
"""
from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op


revision: str = 'ft01b5d8e3a7'
down_revision: Union[str, Sequence[str], None] = 'tp01c4e8a2b6'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    """Upgrade schema."""
    op.execute("ALTER TYPE roleenum ADD VALUE IF NOT EXISTS 'FTO'")
    op.add_column('editor_handovers', sa.Column(
        'holder_previous_role', sa.String(), nullable=False, server_default='FACULTY_VIEWER',
    ))


def downgrade() -> None:
    """Downgrade schema."""
    op.drop_column('editor_handovers', 'holder_previous_role')
    # Postgres does not support removing enum values in-place.
