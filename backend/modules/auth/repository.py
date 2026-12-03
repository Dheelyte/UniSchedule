from fastapi import Depends
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import func, or_, select, update
from sqlalchemy.orm import joinedload
from core.database import get_db
from modules.auth.models import PasswordResetToken, User, Invitation, RoleEnum, CROSS_REALM_ROLES
from modules.editor_access.models import EditorHandover
from modules.realms.defaults import DEFAULT_REALM_KEY
from modules.timetable.models import Faculty


def is_in_realm(role: RoleEnum, account_realm_key: str | None, realm_key: str) -> bool:
    """Whether an account (or invitation) shows up in a realm's staff list.

    Cross-realm is judged by role, as in get_current_user; a realm-bound
    account with no realm counts as UG there too.
    """
    return role in CROSS_REALM_ROLES or (account_realm_key or DEFAULT_REALM_KEY) == realm_key


def _in_realm(role_col, realm_col, realm_key: str):
    # SQL form of is_in_realm.
    return or_(
        role_col.in_(list(CROSS_REALM_ROLES)),
        func.coalesce(realm_col, DEFAULT_REALM_KEY) == realm_key,
    )


class AuthRepository:
    def __init__(self, db: AsyncSession = Depends(get_db)):
        self.db = db

    async def get_user_by_email(self, email: str) -> User | None:
        result = await self.db.execute(select(User).where(User.email == email))
        return result.scalars().first()

    async def get_invitations_by_email(self, email: str) -> list[Invitation]:
        result = await self.db.execute(select(Invitation).where(Invitation.email == email))
        return list(result.scalars().all())

    async def create_user(self, user: User) -> User:
        self.db.add(user)
        await self.db.flush()
        return user

    async def get_invitation_by_token(self, token: str) -> Invitation | None:
        result = await self.db.execute(select(Invitation).where(Invitation.token == token))
        return result.scalars().first()
    
    async def create_invitation(self, invitation: Invitation) -> Invitation:
        self.db.add(invitation)
        await self.db.flush()
        return invitation

    async def get_users(self, *, realm_key: str) -> list[User]:
        """Accounts in the realm, plus the cross-realm ones."""
        result = await self.db.execute(select(User).where(_in_realm(User.role, User.realm_key, realm_key)))
        return list(result.scalars().all())

    async def get_users_by_role(self, role: RoleEnum) -> list[User]:
        result = await self.db.execute(select(User).where(User.role == role))
        return list(result.scalars().all())

    async def get_users_by_ids(self, ids: list[int]) -> list[User]:
        if not ids:
            return []
        result = await self.db.execute(select(User).where(User.id.in_(ids)))
        return list(result.scalars().all())

    async def get_faculty_editors_in_faculties(self, faculty_ids: list[str], *, realm_key: str) -> list[User]:
        if not faculty_ids:
            return []
        result = await self.db.execute(
            select(User).where(
                User.role == RoleEnum.FACULTY_EDITOR,
                User.faculty_id.in_(faculty_ids),
                func.coalesce(User.realm_key, DEFAULT_REALM_KEY) == realm_key,
            )
        )
        return list(result.scalars().all())


    async def get_invitations(self, *, realm_key: str) -> list[Invitation]:
        """Open invitations to the realm, plus those for cross-realm roles."""
        result = await self.db.execute(
            select(Invitation).where(
                Invitation.is_used.is_(False),
                _in_realm(Invitation.target_role, Invitation.realm_key, realm_key),
            )
        )
        return list(result.scalars().all())
    
    async def get_user_by_id(self, id: int) -> User | None:
        result = await self.db.execute(select(User).where(User.id == id))
        return result.scalars().first()

    async def is_in_active_editor_handover(self, user_id: int) -> bool:
        """Whether this account handed over, or holds, editor access right now."""
        result = await self.db.execute(
            select(EditorHandover.id).where(
                EditorHandover.ended_at.is_(None),
                or_(EditorHandover.granted_by_id == user_id, EditorHandover.holder_id == user_id),
            )
        )
        return result.scalars().first() is not None

    async def active_editor_handover_given(self, user_id: int) -> EditorHandover | None:
        """The editor access this account handed over and has not taken back."""
        result = await self.db.execute(
            select(EditorHandover).where(EditorHandover.ended_at.is_(None), EditorHandover.granted_by_id == user_id)
        )
        return result.scalars().first()

    async def active_editor_handover_held(self, user_id: int) -> EditorHandover | None:
        """The editor access someone else gave this account, if it holds one now."""
        result = await self.db.execute(
            select(EditorHandover).where(EditorHandover.ended_at.is_(None), EditorHandover.holder_id == user_id)
        )
        return result.scalars().first()

    async def faculty_exists(self, faculty_id: str, *, realm_key: str) -> bool:
        result = await self.db.execute(
            select(Faculty.id).where(Faculty.id == faculty_id, Faculty.realm_key == realm_key)
        )
        return result.scalars().first() is not None

    async def get_faculty(self, faculty_id: str, *, realm_key: str) -> Faculty | None:
        result = await self.db.execute(
            select(Faculty).where(Faculty.id == faculty_id, Faculty.realm_key == realm_key)
        )
        return result.scalars().first()

    async def delete_user(self, user: User) -> None:
        await self.db.delete(user)
        await self.db.flush()

    async def get_invitation_by_id(self, id: int) -> Invitation | None:
        result = await self.db.execute(select(Invitation).where(Invitation.id == id))
        return result.scalars().first()

    async def delete_invitation(self, invitation: Invitation) -> None:
        await self.db.delete(invitation)
        await self.db.flush()


class PasswordRepository:
    def __init__(self, db: AsyncSession = Depends(get_db)):
        self.db = db

    async def add(self, reset_token: PasswordResetToken):
        self.db.add(reset_token)
        await self.db.flush()

    async def get_token(self, code_hash: str, email: str):
        stmt = (
            select(PasswordResetToken)
            .join(User)
            .options(joinedload(PasswordResetToken.user))
            .where(
                PasswordResetToken.code_hash == code_hash,
                PasswordResetToken.is_used.is_(False),
                PasswordResetToken.expires_at > func.now(),
                User.email == email,
            )
        )
        result = await self.db.execute(stmt)
        return result.scalar_one_or_none()
    
    async def update_token(self, user_id: int):
        stmt = (
            update(PasswordResetToken)
            .where(
                PasswordResetToken.user_id == user_id,
                PasswordResetToken.is_used.is_(False),
            )
            .values(is_used=True)
        )
        await self.db.execute(stmt)
