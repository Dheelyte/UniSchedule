"""The FTO role (Faculty Timetable Officer).

An FTO has exactly a Faculty Viewer's access, scoped to their faculty, until a
Faculty Editor hands them their editor access. Super Admins and Faculty Editors
(for their own faculty) invite FTOs; only a Super Admin moves an account to or
from the role. Inviting staff stays with a faculty's original editor, even while
their editor access is handed over.
"""
import pytest
from sqlalchemy import select

from core.database import async_session_maker
from modules.auth.models import Invitation, RoleEnum, User
from modules.notifications.models import Notification
from modules.timetable.models import ChangeRequest
# Shared set-up from the HOD tests: a campus with two UG faculties and one ICE
# faculty, and the list of read endpoints a Faculty Viewer uses.
from tests.test_hod_role import (  # noqa: F401  (fixtures are found by name)
    _lecture,
    _logs,
    _ok,
    _reads,
    _staff,
    _stored,
    campus,
    invitation_emails,
    sent_emails,
)

API = "/api/v1"
FTO_LABEL = "Faculty Timetable Officer (FTO)"


async def _invitations() -> list[Invitation]:
    async with async_session_maker() as session:
        return list((await session.execute(select(Invitation).order_by(Invitation.id))).scalars().all())


def _invite(client, role: str, faculty_id: str | None = None, email: str = "fto@example.com"):
    body = {"email": email, "target_role": role}
    if faculty_id is not None:
        body["faculty_id"] = faculty_id
    return client.post(f"{API}/auth/invite", json=body)


def _patch(client, user_id: int, role: str, faculty_id: str | None = None):
    return client.patch(f"{API}/auth/users/{user_id}", json={"role": role, "faculty_id": faculty_id})


# --- Inviting an FTO -------------------------------------------------------

async def test_super_admin_invites_an_fto(campus, client, invitation_emails):
    admin = campus["UG"]["admin"]
    body = await _ok(await _invite(admin, "FTO", "ENG"))

    [invitation] = await _invitations()
    assert (invitation.target_role, invitation.faculty_id, invitation.realm_key) == (RoleEnum.FTO, "ENG", "UG")
    [log] = await _logs("user.invite")
    assert log.description == f"Invited fto@example.com as {FTO_LABEL}"
    assert log.extra["role"] == "FTO"
    [email] = invitation_emails
    assert (email["recipient_email"], email["role"], email["faculty_name"]) == ("fto@example.com", FTO_LABEL, "Eng")

    # Accepting the invitation creates an FTO account in that faculty and realm.
    await _ok(await client.post(f"{API}/auth/register/{body['token']}", json={"password": "Password123"}))
    async with async_session_maker() as session:
        user = (await session.execute(select(User).where(User.email == "fto@example.com"))).scalar_one()
    assert (user.role, user.faculty_id, user.realm_key) == (RoleEnum.FTO, "ENG", "UG")
    [log] = await _logs("user.register")
    assert log.description == f"fto@example.com registered as {FTO_LABEL}"
    assert "FTO" in {u["role"] for u in await _ok(await admin.get(f"{API}/auth/users"))}


async def test_fto_invite_needs_a_faculty(campus):
    response = await _invite(campus["UG"]["admin"], "FTO")
    assert response.status_code == 400, response.text
    assert await _invitations() == []


async def test_faculty_editor_invites_an_fto_to_their_own_faculty(campus, make_client, make_user, login, invitation_emails):
    editor, _ = await _staff(make_client, make_user, login, RoleEnum.FACULTY_EDITOR, campus["UG"])
    # Naming their faculty, or leaving it out: either way it is their own.
    await _ok(await _invite(editor, "FTO", "ENG", email="one@example.com"))
    await _ok(await _invite(editor, "FTO", email="two@example.com"))

    assert [(i.email, i.target_role, i.faculty_id, i.realm_key) for i in await _invitations()] == [
        ("one@example.com", RoleEnum.FTO, "ENG", "UG"),
        ("two@example.com", RoleEnum.FTO, "ENG", "UG"),
    ]
    assert [e["role"] for e in invitation_emails] == [FTO_LABEL, FTO_LABEL]
    # They see their pending invitations, as they do for DEOs.
    pending = await _ok(await editor.get(f"{API}/auth/invitations"))
    assert {(i["email"], i["target_role"]) for i in pending} == {("one@example.com", "FTO"), ("two@example.com", "FTO")}


async def test_faculty_editor_cannot_invite_an_fto_to_another_faculty(campus, make_client, make_user, login, invitation_emails):
    editor, _ = await _staff(make_client, make_user, login, RoleEnum.FACULTY_EDITOR, campus["UG"])
    for faculty_id in ("SCI", campus["ICE"]["eng"]["id"]):
        response = await _invite(editor, "FTO", faculty_id)
        assert response.status_code == 403, response.text
    assert await _invitations() == []
    assert invitation_emails == []


@pytest.mark.parametrize("role", ["FACULTY_VIEWER", "HOD", "FACULTY_EDITOR", "SUPER_ADMIN"])
async def test_faculty_editor_still_invites_only_deos_and_ftos(campus, make_client, make_user, login, role):
    editor, _ = await _staff(make_client, make_user, login, RoleEnum.FACULTY_EDITOR, campus["UG"])
    response = await _invite(editor, role, "ENG")
    assert response.status_code == 403, response.text
    assert response.json()["detail"] == "Faculty Editors can only invite DEOs and FTOs"
    assert await _invitations() == []


@pytest.mark.parametrize("role", [RoleEnum.FTO, RoleEnum.FACULTY_VIEWER, RoleEnum.HOD, RoleEnum.DEO])
async def test_viewers_and_ftos_cannot_invite_anyone(campus, make_client, make_user, login, role):
    client, _ = await _staff(make_client, make_user, login, role, campus["UG"])
    for target in ("FTO", "DEO"):
        assert (await _invite(client, target, "ENG")).status_code == 403
    assert await _invitations() == []


# --- Onboarding stays with the original editor during a handover ------------

@pytest.fixture
async def handed_over(campus, make_client, make_user, login):
    """The Engineering editor has handed their access to an FTO: (editor client, holder client, holder)."""
    ug = campus["UG"]
    editor, _ = await _staff(make_client, make_user, login, RoleEnum.FACULTY_EDITOR, ug)
    holder, officer = await _staff(make_client, make_user, login, RoleEnum.FTO, ug)
    await _ok(await editor.post(f"{API}/editor-access/grant", json={"user_id": officer["id"]}))
    assert (await _ok(await holder.get(f"{API}/auth/me")))["role"] == "FACULTY_EDITOR"
    assert (await _ok(await editor.get(f"{API}/auth/me")))["role"] == "FACULTY_VIEWER"
    return editor, holder, officer


async def test_the_fto_holding_editor_access_cannot_invite(handed_over, invitation_emails):
    editor, holder, _ = handed_over
    for role in ("FTO", "DEO"):
        for faculty_id in ("ENG", None):
            response = await _invite(holder, role, faculty_id, email=f"{role.lower()}@example.com")
            assert response.status_code == 403, response.text
    assert "stays with" in response.json()["detail"]
    assert await _invitations() == []
    assert invitation_emails == []


async def test_the_original_editor_still_invites_during_the_handover(handed_over, invitation_emails):
    editor, _, _ = handed_over
    await _ok(await _invite(editor, "FTO", email="new-fto@example.com"))
    await _ok(await _invite(editor, "DEO", "ENG", email="new-deo@example.com"))
    assert [(i.email, i.target_role, i.faculty_id) for i in await _invitations()] == [
        ("new-fto@example.com", RoleEnum.FTO, "ENG"),
        ("new-deo@example.com", RoleEnum.DEO, "ENG"),
    ]
    assert [e["faculty_name"] for e in invitation_emails] == ["Eng", "Eng"]
    [first, second] = await _logs("user.invite")
    assert (first.user_role, second.user_role) == ("FACULTY_VIEWER", "FACULTY_VIEWER")


async def test_the_original_editor_keeps_the_invite_rules_during_the_handover(handed_over):
    editor, _, _ = handed_over
    assert (await _invite(editor, "FTO", "SCI")).status_code == 403
    assert (await _invite(editor, "FACULTY_VIEWER", "ENG")).status_code == 403
    assert await _invitations() == []


async def test_onboarding_follows_the_access_when_it_returns(handed_over):
    editor, holder, officer = handed_over
    await _ok(await editor.post(f"{API}/editor-access/retract", json={}))
    assert (await _stored(officer["id"])).role == RoleEnum.FTO

    assert (await _invite(holder, "DEO", "ENG", email="x@example.com")).status_code == 403
    await _ok(await _invite(editor, "DEO", "ENG", email="y@example.com"))
    assert [i.email for i in await _invitations()] == ["y@example.com"]


# --- Changing an account to and from FTO -----------------------------------

async def test_super_admin_moves_a_viewer_to_fto_and_back(campus, make_user, sent_emails):
    admin = campus["UG"]["admin"]
    viewer = await make_user(RoleEnum.FACULTY_VIEWER, faculty_id="ENG", email="jane@example.com")

    body = await _ok(await _patch(admin, viewer["id"], "FTO", "ENG"))
    assert (body["role"], body["faculty_id"], body["realm_key"]) == ("FTO", "ENG", "UG")
    assert (await _stored(viewer["id"])).role == RoleEnum.FTO

    body = await _ok(await _patch(admin, viewer["id"], "FACULTY_VIEWER", "SCI"))
    assert (body["role"], body["faculty_id"]) == ("FACULTY_VIEWER", "SCI")

    to_fto, from_fto = await _logs("user.role_change")
    assert to_fto.description == f"Changed jane@example.com from FACULTY_VIEWER to {FTO_LABEL} (faculty ENG)"
    assert (to_fto.extra["from_role"], to_fto.extra["to_role"]) == ("FACULTY_VIEWER", "FTO")
    assert from_fto.description == f"Changed jane@example.com from {FTO_LABEL} to FACULTY_VIEWER (faculty SCI)"

    async with async_session_maker() as session:
        messages = [n.message for n in (await session.execute(
            select(Notification).where(Notification.user_id == viewer["id"]).order_by(Notification.id)
        )).scalars().all()]
    expected = [
        f"Your role has been changed from Faculty Viewer to {FTO_LABEL} for Eng. "
        "The change applies the next time you use UniSchedule.",
        f"Your role has been changed from {FTO_LABEL} to Faculty Viewer for Sci. "
        "The change applies the next time you use UniSchedule.",
    ]
    assert messages == expected
    assert [message for _, _, message in sent_emails] == expected


async def test_fto_role_change_needs_a_faculty(campus, make_user):
    viewer = await make_user(RoleEnum.FACULTY_VIEWER, faculty_id="ENG")
    response = await _patch(campus["UG"]["admin"], viewer["id"], "FTO")
    assert response.status_code == 400, response.text
    assert (await _stored(viewer["id"])).role == RoleEnum.FACULTY_VIEWER


@pytest.mark.parametrize("role", [RoleEnum.FACULTY_EDITOR, RoleEnum.FTO, RoleEnum.FACULTY_VIEWER])
async def test_only_a_super_admin_can_assign_or_remove_fto(campus, make_client, make_user, login, role):
    client, _ = await _staff(make_client, make_user, login, role, campus["UG"])
    viewer = await make_user(RoleEnum.FACULTY_VIEWER, faculty_id="ENG")
    fto = await make_user(RoleEnum.FTO, faculty_id="ENG")

    assert (await _patch(client, viewer["id"], "FTO", "ENG")).status_code == 403
    assert (await _patch(client, fto["id"], "FACULTY_VIEWER", "ENG")).status_code == 403
    assert (await _stored(viewer["id"])).role == RoleEnum.FACULTY_VIEWER
    assert (await _stored(fto["id"])).role == RoleEnum.FTO


async def test_super_admin_can_view_as_fto(campus):
    admin = campus["UG"]["admin"]
    assert (await admin.post(f"{API}/auth/impersonate", json={"role": "FTO"})).status_code == 400
    await _ok(await admin.post(f"{API}/auth/impersonate", json={"role": "FTO", "faculty_id": "ENG"}))
    me = await _ok(await admin.get(f"{API}/auth/me"))
    assert (me["role"], me["faculty_id"], me["impersonating"]) == ("FTO", "ENG", True)
    [log] = await _logs("auth.impersonate.start")
    assert log.description.endswith(f"started acting as {FTO_LABEL} (faculty ENG)")


# --- Same access as a Faculty Viewer while not holding editor access ---------

async def test_fto_reads_exactly_what_a_faculty_viewer_reads(campus, make_client, make_user, login):
    ug = campus["UG"]
    fto, _ = await _staff(make_client, make_user, login, RoleEnum.FTO, ug)
    viewer, _ = await _staff(make_client, make_user, login, RoleEnum.FACULTY_VIEWER, ug)

    fto_reads = await _reads(fto, ug)
    assert fto_reads == await _reads(viewer, ug)
    assert all(status == 200 for status, _ in fto_reads.values()), fto_reads

    for path in ("/notifications", "/editor-access", "/auth/me"):
        fto_status = (await fto.get(f"{API}{path}")).status_code
        assert fto_status == (await viewer.get(f"{API}{path}")).status_code == 200, path


async def test_fto_sees_only_their_faculty_and_realm(campus, make_client, make_user, login):
    ug, ice = campus["UG"], campus["ICE"]
    fto, _ = await _staff(make_client, make_user, login, RoleEnum.FTO, ug)

    async def ids(path: str) -> set:
        return {row["id"] for row in await _ok(await fto.get(f"{API}{path}"))}

    assert await ids("/timetable/faculties") == {"ENG"}
    assert await ids("/timetable/rooms") == {ug["eng_room"]["id"]}
    assert await ids("/timetable/schedule-items") == {ug["eng_item"]["id"], ug["sci_item"]["id"]}
    assert await ids(f"/timetable/schedule-items?semester_id={ice['semester']['id']}") == set()
    response = await fto.get(f"{API}/export/bundle", params={"semester_id": ice["semester"]["id"], "timetable_type": "lecture"})
    assert response.status_code == 404, response.text


async def test_fto_cannot_change_anything_a_viewer_cannot(campus, make_client, make_user, login):
    ug = campus["UG"]
    fto, _ = await _staff(make_client, make_user, login, RoleEnum.FTO, ug)
    viewer, _ = await _staff(make_client, make_user, login, RoleEnum.FACULTY_VIEWER, ug)

    def writes(client):
        return {
            "add course": client.post(f"{API}/timetable/courses", json={
                "code": "ENG301", "title": "New", "department_id": ug["eng_department"]["id"], "level": 300,
                "scope": "INTERFACULTY",
            }),
            "schedule": client.post(f"{API}/timetable/schedule-items", json=_lecture(ug, start_time="14:00:00", end_time="16:00:00")),
            "move": client.put(f"{API}/timetable/schedule-items/{ug['eng_item']['id']}", json=_lecture(ug, start_time="14:00:00", end_time="16:00:00")),
            "delete item": client.delete(f"{API}/timetable/schedule-items/{ug['eng_item']['id']}"),
            "add room": client.post(f"{API}/timetable/rooms", json={"name": "ENG 102", "faculty_id": "ENG"}),
            "add department": client.post(f"{API}/timetable/departments", json={"name": "New", "faculty_id": "ENG"}),
            "dismiss conflict": client.post(f"{API}/timetable/conflict-dismissals", json={
                "conflict_type": "time", "item_a_id": ug["eng_item"]["id"], "reason": "fine",
            }),
            "list staff": client.get(f"{API}/auth/users"),
            "list invitations": client.get(f"{API}/auth/invitations"),
            "activity log": client.get(f"{API}/audit/logs"),
        }

    fto_statuses = {name: (await call).status_code for name, call in writes(fto).items()}
    viewer_statuses = {name: (await call).status_code for name, call in writes(viewer).items()}
    assert fto_statuses == viewer_statuses
    assert all(status == 403 for status in fto_statuses.values()), fto_statuses


async def test_fto_submits_a_change_request_while_unlocked(campus, make_client, make_user, login):
    ug = campus["UG"]
    fto, user = await _staff(make_client, make_user, login, RoleEnum.FTO, ug)
    request = await _ok(await fto.post(f"{API}/timetable/change-requests", json=_lecture(
        ug, timetable_type="lecture", action="ADD", start_time="14:00:00", end_time="16:00:00", reason="extra class",
    )))
    assert request["status"] == "PENDING"
    async with async_session_maker() as session:
        stored = await session.get(ChangeRequest, request["id"])
    assert (stored.requested_by, stored.realm_key) == (user["id"], "UG")
    assert [r["id"] for r in await _ok(await fto.get(f"{API}/timetable/change-requests"))] == [request["id"]]


async def test_fto_change_requests_follow_the_viewer_rules(campus, make_client, make_user, login):
    ug = campus["UG"]
    fto, _ = await _staff(make_client, make_user, login, RoleEnum.FTO, ug)
    viewer, _ = await _staff(make_client, make_user, login, RoleEnum.FACULTY_VIEWER, ug)
    other_faculty = _lecture(ug, "sci", timetable_type="lecture", action="ADD", start_time="14:00:00", end_time="16:00:00", reason="x")
    assert (await fto.post(f"{API}/timetable/change-requests", json=other_faculty)).status_code == \
        (await viewer.post(f"{API}/timetable/change-requests", json=other_faculty)).status_code == 403

    await _ok(await ug["admin"].put(
        f"{API}/timetable/locks/lecture", params={"semester_id": ug["semester"]["id"]}, json={"is_locked": True}
    ))
    body = _lecture(ug, timetable_type="lecture", action="ADD", start_time="14:00:00", end_time="16:00:00", reason="x")
    fto_status = (await fto.post(f"{API}/timetable/change-requests", json=body)).status_code
    assert fto_status == (await viewer.post(f"{API}/timetable/change-requests", json=body)).status_code
    assert fto_status >= 400
