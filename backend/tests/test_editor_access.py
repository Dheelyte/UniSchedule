"""A Faculty Editor handing their editor access to a Faculty Timetable Officer (/editor-access)."""
import pytest
from sqlalchemy import select

from core import mail
from core.database import async_session_maker
from modules.audit.models import ActivityLog
from modules.auth.models import RoleEnum, User
from modules.editor_access.models import EditorHandover
from modules.timetable.models import Faculty

API = "/api/v1"

GRANTED_TITLE = "You have been given Faculty Editor access"
RETRACTED_TITLE = "Your Faculty Editor access has been retracted"
REVERSED_TITLE = "Your Faculty Editor access has been reversed"
ONLY_FTOS = "Editor access can only be given to a Faculty Timetable Officer (FTO)"


async def _ok(response):
    assert response.status_code == 200, response.text
    return response.json()


async def _role(user_id: int) -> RoleEnum:
    async with async_session_maker() as session:
        return (await session.get(User, user_id)).role


async def _handovers() -> list[EditorHandover]:
    async with async_session_maker() as session:
        return (await session.execute(select(EditorHandover).order_by(EditorHandover.id))).scalars().all()


async def _logs(action: str) -> list[ActivityLog]:
    async with async_session_maker() as session:
        return (await session.execute(
            select(ActivityLog).where(ActivityLog.action == action).order_by(ActivityLog.id)
        )).scalars().all()


@pytest.fixture(autouse=True)
def sent_emails(monkeypatch):
    """Capture notification emails instead of sending them: (recipients, title, message) tuples."""
    sent: list[tuple[list[str], str, str]] = []

    async def _capture(emails, title, message, link=None):
        sent.append((sorted(emails), title, message))

    monkeypatch.setattr(mail.EmailService, "send_generic_notification", staticmethod(_capture))
    return sent


@pytest.fixture(autouse=True)
async def faculties():
    async with async_session_maker() as session:
        session.add_all([
            Faculty(id="ENG", name="Faculty of Engineering", realm_key="UG"),
            Faculty(id="SCI", name="Faculty of Science", realm_key="UG"),
            Faculty(id="ICE-ENG", name="Faculty of Engineering", realm_key="ICE"),
        ])
        await session.commit()


@pytest.fixture
async def editor(make_client, make_user, login):
    """(client, user) for the original Faculty Editor of Engineering."""
    user = await make_user(RoleEnum.FACULTY_EDITOR, faculty_id="ENG", email="a@unilag.edu.ng")
    client = make_client()
    await login(client, user["email"])
    return client, user


@pytest.fixture
async def officer(make_user):
    """A Faculty Timetable Officer of Engineering: who can receive the editor's access."""
    return await make_user(RoleEnum.FTO, faculty_id="ENG", email="b@unilag.edu.ng")


@pytest.fixture
async def admin(signed_in):
    client, _ = await signed_in(RoleEnum.SUPER_ADMIN)
    return client


def _grant(client, user_id: int):
    return client.post(f"{API}/editor-access/grant", json={"user_id": user_id})


def _retract(client, to_user_id: int | None = None):
    return client.post(f"{API}/editor-access/retract", json={"to_user_id": to_user_id})


async def _status(client) -> dict:
    return await _ok(await client.get(f"{API}/editor-access"))


async def _me(client) -> dict:
    return await _ok(await client.get(f"{API}/auth/me"))


# --- Granting ----------------------------------------------------------------

async def test_grant_swaps_the_two_roles(editor, officer):
    client, me = editor
    await _ok(await _grant(client, officer["id"]))

    assert await _role(officer["id"]) == RoleEnum.FACULTY_EDITOR
    assert await _role(me["id"]) == RoleEnum.FACULTY_VIEWER
    # The editor's own session reflects it on the next request.
    assert (await _me(client))["role"] == "FACULTY_VIEWER"

    [handover] = await _handovers()
    assert (handover.granted_by_id, handover.holder_id, handover.faculty_id, handover.realm_key) == (
        me["id"], officer["id"], "ENG", "UG",
    )
    assert handover.started_at is not None and handover.ended_at is None
    # The role they go back to when the access is returned.
    assert handover.holder_previous_role == "FTO"
    assert (await _status(client))["granted"]["holder_returns_to"] == "FTO"


async def test_the_new_editor_can_do_what_a_faculty_editor_does(editor, officer, make_client, login):
    client, _ = editor
    await _ok(await _grant(client, officer["id"]))

    holder = make_client()
    await login(holder, officer["email"])
    me = await _me(holder)
    assert (me["role"], me["faculty_id"]) == ("FACULTY_EDITOR", "ENG")
    # e.g. the faculty's staff list, which only editors may read.
    await _ok(await holder.get(f"{API}/auth/users"))


async def test_grant_is_logged(editor, officer):
    client, me = editor
    await _ok(await _grant(client, officer["id"]))

    [log] = await _logs("editor_access.grant")
    assert (log.user_id, log.user_email, log.user_role, log.realm_key) == (
        me["id"], "a@unilag.edu.ng", "FACULTY_EDITOR", "UG",
    )
    assert log.created_at is not None
    assert log.description == (
        "Faculty Editor a@unilag.edu.ng granted editor access to b@unilag.edu.ng (Faculty of Engineering)"
    )
    assert log.extra["gained"] == {"id": officer["id"], "email": "b@unilag.edu.ng"}
    assert log.extra["lost"] == {"id": me["id"], "email": "a@unilag.edu.ng"}
    assert (log.extra["faculty_id"], log.extra["faculty_name"], log.extra["realm_key"]) == (
        "ENG", "Faculty of Engineering", "UG",
    )


async def test_grant_emails_the_person_who_gains_access(editor, officer, sent_emails):
    client, _ = editor
    await _ok(await _grant(client, officer["id"]))

    [(recipients, title, message)] = sent_emails
    assert (recipients, title) == (["b@unilag.edu.ng"], GRANTED_TITLE)
    assert "a@unilag.edu.ng has given you Faculty Editor access for Faculty of Engineering" in message
    assert "except invite staff" in message


async def test_a_mail_outage_does_not_undo_the_grant(editor, officer, monkeypatch):
    async def _fail(*args, **kwargs):
        raise ConnectionError("SMTP is down")

    monkeypatch.setattr(mail.EmailService, "send_generic_notification", staticmethod(_fail))
    client, me = editor
    await _ok(await _grant(client, officer["id"]))
    assert await _role(officer["id"]) == RoleEnum.FACULTY_EDITOR
    assert await _role(me["id"]) == RoleEnum.FACULTY_VIEWER


async def test_status_lists_only_ftos_of_the_editors_faculty(editor, officer, make_user):
    client, _ = editor
    await make_user(RoleEnum.FTO, faculty_id="SCI")
    await make_user(RoleEnum.FTO, faculty_id="ICE-ENG", realm="ICE")
    await make_user(RoleEnum.FACULTY_VIEWER, faculty_id="ENG")
    await make_user(RoleEnum.HOD, faculty_id="ENG")
    await make_user(RoleEnum.DEO, faculty_id="ENG")
    await make_user(RoleEnum.FACULTY_EDITOR, faculty_id="ENG")

    status = await _status(client)
    assert status["can_grant"] is True
    assert (status["granted"], status["received"]) == (None, None)
    assert status["candidates"] == [{"id": officer["id"], "email": "b@unilag.edu.ng"}]


# --- Granting: refusals ------------------------------------------------------

async def _assert_nothing_changed(editor_id: int, other_id: int, other_role: RoleEnum):
    assert await _role(editor_id) == RoleEnum.FACULTY_EDITOR
    assert await _role(other_id) == other_role
    assert await _handovers() == []
    assert await _logs("editor_access.grant") == []


async def test_cannot_grant_to_an_fto_in_another_faculty(editor, make_user):
    client, me = editor
    other = await make_user(RoleEnum.FTO, faculty_id="SCI")
    assert (await _grant(client, other["id"])).status_code == 404
    await _assert_nothing_changed(me["id"], other["id"], RoleEnum.FTO)


async def test_cannot_grant_to_an_fto_in_another_realm(editor, make_user):
    client, me = editor
    other = await make_user(RoleEnum.FTO, faculty_id="ICE-ENG", realm="ICE")
    assert (await _grant(client, other["id"])).status_code == 404
    await _assert_nothing_changed(me["id"], other["id"], RoleEnum.FTO)


async def test_same_faculty_id_in_another_realm_is_refused(editor, make_user):
    # Faculty ids are unique across realms, but a stray account must not slip through.
    client, me = editor
    other = await make_user(RoleEnum.FTO, faculty_id="ENG", realm="ICE")
    assert (await _grant(client, other["id"])).status_code == 404
    await _assert_nothing_changed(me["id"], other["id"], RoleEnum.FTO)


@pytest.mark.parametrize("role", [RoleEnum.FACULTY_VIEWER, RoleEnum.HOD, RoleEnum.DEO, RoleEnum.FACULTY_EDITOR])
async def test_cannot_grant_to_someone_who_is_not_an_fto(editor, make_user, role):
    client, me = editor
    other = await make_user(role, faculty_id="ENG")
    response = await _grant(client, other["id"])
    assert response.status_code == 400, response.text
    assert response.json()["detail"] == ONLY_FTOS
    await _assert_nothing_changed(me["id"], other["id"], role)


async def test_cannot_grant_to_a_missing_account(editor):
    client, _ = editor
    assert (await _grant(client, 9999)).status_code == 404


@pytest.mark.parametrize("role, faculty_id", [
    (RoleEnum.FACULTY_VIEWER, "ENG"),
    (RoleEnum.FTO, "ENG"),
    (RoleEnum.DEO, "ENG"),
    (RoleEnum.SUPER_ADMIN, None),
    (RoleEnum.GS_ADMIN, None),
])
async def test_only_a_faculty_editor_can_grant(signed_in, officer, role, faculty_id):
    client, user = await signed_in(role, faculty_id=faculty_id)
    assert (await _grant(client, officer["id"])).status_code == 403
    assert await _role(officer["id"]) == RoleEnum.FTO
    assert await _role(user["id"]) == role


async def test_super_admin_acting_as_editor_cannot_grant(admin, officer):
    await _ok(await admin.post(f"{API}/auth/impersonate", json={"role": "FACULTY_EDITOR", "faculty_id": "ENG"}))
    assert (await _grant(admin, officer["id"])).status_code == 403
    assert await _role(officer["id"]) == RoleEnum.FTO
    assert await _handovers() == []


async def test_the_new_editor_cannot_hand_the_access_on(editor, officer, make_user, make_client, login):
    client, me = editor
    await _ok(await _grant(client, officer["id"]))
    third = await make_user(RoleEnum.FTO, faculty_id="ENG")

    holder = make_client()
    await login(holder, officer["email"])
    status = await _status(holder)
    assert status["can_grant"] is False
    assert status["received"]["granted_by"]["email"] == "a@unilag.edu.ng"
    assert status["candidates"] == []

    response = await _grant(holder, third["id"])
    assert response.status_code == 403, response.text
    assert "can't hand it on" in response.json()["detail"]
    assert await _role(third["id"]) == RoleEnum.FTO
    assert await _role(officer["id"]) == RoleEnum.FACULTY_EDITOR
    assert len(await _handovers()) == 1


async def test_cannot_grant_to_an_editor_who_has_handed_over_their_own(editor, officer, make_user, make_client, login):
    client, me = editor
    await _ok(await _grant(client, officer["id"]))

    # A second editor of the faculty tries to give their access to the first,
    # who is a Faculty Viewer only while their own access is handed over.
    other_editor = await make_user(RoleEnum.FACULTY_EDITOR, faculty_id="ENG")
    other = make_client()
    await login(other, other_editor["email"])
    assert me["id"] not in [c["id"] for c in (await _status(other))["candidates"]]
    response = await _grant(other, me["id"])
    assert response.status_code == 400, response.text
    assert await _role(me["id"]) == RoleEnum.FACULTY_VIEWER
    assert await _role(other_editor["id"]) == RoleEnum.FACULTY_EDITOR


# --- Retracting --------------------------------------------------------------

async def test_status_while_handed_over_offers_the_retract_options(editor, officer, make_user):
    client, _ = editor
    await _ok(await _grant(client, officer["id"]))
    third = await make_user(RoleEnum.FTO, faculty_id="ENG", email="c@unilag.edu.ng")
    await make_user(RoleEnum.FACULTY_VIEWER, faculty_id="ENG")

    status = await _status(client)
    assert status["can_grant"] is False
    assert status["granted"]["holder"] == {"id": officer["id"], "email": "b@unilag.edu.ng"}
    assert status["granted"]["faculty_name"] == "Faculty of Engineering"
    assert status["candidates"] == [{"id": third["id"], "email": "c@unilag.edu.ng"}]


async def test_retract_back_to_self(editor, officer, sent_emails):
    client, me = editor
    await _ok(await _grant(client, officer["id"]))
    sent_emails.clear()

    await _ok(await _retract(client))

    assert await _role(me["id"]) == RoleEnum.FACULTY_EDITOR
    assert await _role(officer["id"]) == RoleEnum.FTO
    assert (await _me(client))["role"] == "FACULTY_EDITOR"
    [handover] = await _handovers()
    assert (handover.end_reason, handover.ended_by_id) == ("returned", me["id"])
    assert handover.ended_at is not None

    [log] = await _logs("editor_access.retract")
    assert (log.user_email, log.realm_key) == ("a@unilag.edu.ng", "UG")
    assert log.description == (
        "a@unilag.edu.ng retracted the editor access they gave b@unilag.edu.ng "
        "and is Faculty Editor again (Faculty of Engineering)"
    )
    assert log.extra["outcome"] == "returned"
    assert log.extra["gained"]["email"] == "a@unilag.edu.ng"
    assert log.extra["lost"]["email"] == "b@unilag.edu.ng"
    assert log.extra["lost_returns_to"] == "FTO"

    [(recipients, title, message)] = sent_emails
    assert (recipients, title) == (["b@unilag.edu.ng"], RETRACTED_TITLE)
    assert "You are back to Faculty Timetable Officer (FTO)" in message

    # And the editor can hand it over again.
    assert (await _status(client))["can_grant"] is True


async def test_passing_your_own_id_also_returns_the_access(editor, officer):
    client, me = editor
    await _ok(await _grant(client, officer["id"]))
    await _ok(await _retract(client, me["id"]))
    assert await _role(me["id"]) == RoleEnum.FACULTY_EDITOR
    assert await _role(officer["id"]) == RoleEnum.FTO


async def test_redirect_to_another_fto(editor, officer, make_user, sent_emails):
    client, me = editor
    await _ok(await _grant(client, officer["id"]))
    third = await make_user(RoleEnum.FTO, faculty_id="ENG", email="c@unilag.edu.ng")
    sent_emails.clear()

    await _ok(await _retract(client, third["id"]))

    assert await _role(me["id"]) == RoleEnum.FACULTY_VIEWER
    assert await _role(officer["id"]) == RoleEnum.FTO
    assert await _role(third["id"]) == RoleEnum.FACULTY_EDITOR

    old, new = await _handovers()
    assert (old.holder_id, old.end_reason) == (officer["id"], "redirected")
    assert (new.granted_by_id, new.holder_id, new.ended_at, new.holder_previous_role) == (
        me["id"], third["id"], None, "FTO",
    )

    [log] = await _logs("editor_access.retract")
    assert log.description == (
        "a@unilag.edu.ng retracted the editor access they gave b@unilag.edu.ng "
        "and gave it to c@unilag.edu.ng (Faculty of Engineering)"
    )
    assert log.extra["outcome"] == "redirected"
    assert log.extra["lost"] == {"id": officer["id"], "email": "b@unilag.edu.ng"}
    assert log.extra["gained"] == {"id": third["id"], "email": "c@unilag.edu.ng"}

    by_recipient = {tuple(r): (t, m) for r, t, m in sent_emails}
    assert sorted(by_recipient) == [("b@unilag.edu.ng",), ("c@unilag.edu.ng",)]
    assert by_recipient[("b@unilag.edu.ng",)][0] == RETRACTED_TITLE
    assert "You are back to Faculty Timetable Officer (FTO)" in by_recipient[("b@unilag.edu.ng",)][1]
    assert by_recipient[("c@unilag.edu.ng",)][0] == GRANTED_TITLE

    # Still only the original editor can take it back, now from the new holder.
    await _ok(await _retract(client))
    assert await _role(me["id"]) == RoleEnum.FACULTY_EDITOR
    assert await _role(third["id"]) == RoleEnum.FTO


async def test_cannot_redirect_to_an_fto_in_another_faculty(editor, officer, make_user):
    client, me = editor
    await _ok(await _grant(client, officer["id"]))
    other = await make_user(RoleEnum.FTO, faculty_id="SCI")

    assert (await _retract(client, other["id"])).status_code == 404
    assert await _role(officer["id"]) == RoleEnum.FACULTY_EDITOR
    assert await _role(other["id"]) == RoleEnum.FTO
    assert await _logs("editor_access.retract") == []


async def test_cannot_redirect_to_the_current_holder(editor, officer):
    client, _ = editor
    await _ok(await _grant(client, officer["id"]))
    assert (await _retract(client, officer["id"])).status_code == 400
    assert await _role(officer["id"]) == RoleEnum.FACULTY_EDITOR


async def test_retract_by_someone_who_did_not_grant(editor, officer, make_user, make_client, login):
    client, me = editor
    await _ok(await _grant(client, officer["id"]))

    # A Faculty Viewer of the faculty who handed nothing over.
    bystander = await make_user(RoleEnum.FACULTY_VIEWER, faculty_id="ENG")
    other = make_client()
    await login(other, bystander["email"])
    assert (await _retract(other)).status_code == 404
    assert (await _retract(other, bystander["id"])).status_code == 404

    # Another FTO of the faculty.
    other_officer = await make_user(RoleEnum.FTO, faculty_id="ENG")
    fto = make_client()
    await login(fto, other_officer["email"])
    assert (await _retract(fto, other_officer["id"])).status_code == 403

    # The holder (a Faculty Editor) can't hand it back or on through retract either.
    holder = make_client()
    await login(holder, officer["email"])
    assert (await _retract(holder)).status_code == 403

    assert await _role(officer["id"]) == RoleEnum.FACULTY_EDITOR
    assert await _role(me["id"]) == RoleEnum.FACULTY_VIEWER
    assert await _role(bystander["id"]) == RoleEnum.FACULTY_VIEWER
    assert await _role(other_officer["id"]) == RoleEnum.FTO
    assert await _logs("editor_access.retract") == []


async def test_retract_with_nothing_handed_over_is_404(signed_in):
    client, _ = await signed_in(RoleEnum.FACULTY_VIEWER, faculty_id="ENG")
    assert (await _retract(client)).status_code == 404


# --- Faculty Viewers and HODs never receive editor access --------------------

@pytest.fixture(params=[RoleEnum.FACULTY_VIEWER, RoleEnum.HOD])
async def non_fto(request, make_user):
    return await make_user(request.param, faculty_id="ENG", email="v@unilag.edu.ng")


async def test_a_viewer_or_hod_is_never_offered_to_grant_or_redirect_to(editor, officer, non_fto):
    client, _ = editor
    status = await _status(client)
    assert status["candidates"] == [{"id": officer["id"], "email": "b@unilag.edu.ng"}]

    await _ok(await _grant(client, officer["id"]))
    assert (await _status(client))["candidates"] == []


async def test_cannot_redirect_to_a_viewer_or_hod(editor, officer, non_fto):
    client, me = editor
    await _ok(await _grant(client, officer["id"]))

    response = await _retract(client, non_fto["id"])
    assert response.status_code == 400, response.text
    assert response.json()["detail"] == ONLY_FTOS
    assert await _role(officer["id"]) == RoleEnum.FACULTY_EDITOR
    assert await _role(me["id"]) == RoleEnum.FACULTY_VIEWER
    assert await _role(non_fto["id"]) == RoleEnum(non_fto["role"])
    [handover] = await _handovers()
    assert (handover.holder_id, handover.ended_at) == (officer["id"], None)
    assert await _logs("editor_access.retract") == []


@pytest.mark.parametrize("role", [RoleEnum.HOD, RoleEnum.FACULTY_VIEWER, RoleEnum.FTO])
async def test_no_handover_controls_without_a_handover(make_user, make_client, login, officer, role):
    user = await make_user(role, faculty_id="ENG")
    client = make_client()
    await login(client, user["email"])
    assert await _status(client) == {"can_grant": False, "granted": None, "received": None, "candidates": []}
    assert (await _grant(client, officer["id"])).status_code == 403
    assert (await _retract(client, officer["id"])).status_code in (403, 404)
    assert await _role(officer["id"]) == RoleEnum.FTO
    assert await _role(user["id"]) == role


# --- Handovers made to Faculty Viewers before only FTOs could receive one ----

@pytest.fixture
async def old_handover(editor, make_user):
    """An active handover made under the old rule: the holder was a Faculty Viewer.

    Written the way the previous version of the code wrote it, without the
    holder's earlier role, so the column's server default fills it in.
    """
    _, me = editor
    viewer = await make_user(RoleEnum.FACULTY_VIEWER, faculty_id="ENG", email="old@unilag.edu.ng")
    async with async_session_maker() as session:
        (await session.get(User, me["id"])).role = RoleEnum.FACULTY_VIEWER
        (await session.get(User, viewer["id"])).role = RoleEnum.FACULTY_EDITOR
        session.add(EditorHandover(
            realm_key="UG", faculty_id="ENG",
            granted_by_id=me["id"], granted_by_email=me["email"],
            holder_id=viewer["id"], holder_email=viewer["email"],
        ))
        await session.commit()
    [handover] = await _handovers()
    assert handover.holder_previous_role == "FACULTY_VIEWER"
    return viewer


async def test_an_old_handover_retracted_returns_the_holder_to_faculty_viewer(editor, old_handover, sent_emails):
    client, me = editor
    assert (await _status(client))["granted"]["holder_returns_to"] == "FACULTY_VIEWER"

    await _ok(await _retract(client))

    assert await _role(me["id"]) == RoleEnum.FACULTY_EDITOR
    assert await _role(old_handover["id"]) == RoleEnum.FACULTY_VIEWER
    [(recipients, title, message)] = sent_emails
    assert (recipients, title) == (["old@unilag.edu.ng"], RETRACTED_TITLE)
    assert "You are back to Faculty Viewer." in message


async def test_an_old_handover_redirected_returns_the_holder_to_faculty_viewer(editor, old_handover, officer):
    client, me = editor
    await _ok(await _retract(client, officer["id"]))

    assert await _role(old_handover["id"]) == RoleEnum.FACULTY_VIEWER
    assert await _role(officer["id"]) == RoleEnum.FACULTY_EDITOR
    # The new holder goes back to FTO in turn.
    await _ok(await _retract(client))
    assert await _role(officer["id"]) == RoleEnum.FTO
    assert await _role(me["id"]) == RoleEnum.FACULTY_EDITOR


async def test_an_old_handover_reversed_returns_the_holder_to_faculty_viewer(editor, old_handover, admin, sent_emails):
    _, me = editor
    [listed] = await _ok(await admin.get(f"{API}/editor-access/handovers"))
    assert listed["holder_returns_to"] == "FACULTY_VIEWER"

    await _ok(await admin.post(f"{API}/editor-access/handovers/{listed['id']}/reverse"))

    assert await _role(me["id"]) == RoleEnum.FACULTY_EDITOR
    assert await _role(old_handover["id"]) == RoleEnum.FACULTY_VIEWER
    [log] = await _logs("editor_access.reverse_by_admin")
    assert log.description.endswith("old@unilag.edu.ng is back to Faculty Viewer")
    by_recipient = {tuple(r): m for r, _, m in sent_emails}
    assert "you are back to Faculty Viewer." in by_recipient[("old@unilag.edu.ng",)]


# --- Super admin -------------------------------------------------------------

async def test_super_admin_lists_and_reverses_a_handover(editor, officer, admin, sent_emails):
    client, me = editor
    await _ok(await _grant(client, officer["id"]))
    sent_emails.clear()

    [listed] = await _ok(await admin.get(f"{API}/editor-access/handovers"))
    assert (listed["faculty_name"], listed["granted_by"]["email"], listed["holder"]["email"]) == (
        "Faculty of Engineering", "a@unilag.edu.ng", "b@unilag.edu.ng",
    )
    assert listed["holder_returns_to"] == "FTO"

    await _ok(await admin.post(f"{API}/editor-access/handovers/{listed['id']}/reverse"))

    assert await _role(me["id"]) == RoleEnum.FACULTY_EDITOR
    assert await _role(officer["id"]) == RoleEnum.FTO
    [handover] = await _handovers()
    assert handover.end_reason == "reversed_by_admin"
    assert await _ok(await admin.get(f"{API}/editor-access/handovers")) == []

    [log] = await _logs("editor_access.reverse_by_admin")
    assert log.user_role == "SUPER_ADMIN"
    assert log.description == (
        f"Super Admin {log.user_email} reversed the editor access handover in Faculty of Engineering: "
        "a@unilag.edu.ng is Faculty Editor again and b@unilag.edu.ng is back to Faculty Timetable Officer (FTO)"
    )
    assert log.extra["lost_returns_to"] == "FTO"

    by_recipient = {tuple(r): (t, m) for r, t, m in sent_emails}
    holder_title, holder_message = by_recipient[("b@unilag.edu.ng",)]
    assert holder_title == REVERSED_TITLE
    assert holder_message.startswith("A Super Admin has reversed the editing roles")
    assert "you are back to Faculty Timetable Officer (FTO)" in holder_message
    assert "Your editing rights have been restored" in by_recipient[("a@unilag.edu.ng",)][1]

    # Already over.
    assert (await admin.post(f"{API}/editor-access/handovers/{listed['id']}/reverse")).status_code == 404


async def test_handovers_in_another_realm_are_hidden_from_the_admin(signed_in, make_user, make_client, login):
    ice_editor = await make_user(RoleEnum.FACULTY_EDITOR, faculty_id="ICE-ENG", realm="ICE")
    ice_officer = await make_user(RoleEnum.FTO, faculty_id="ICE-ENG", realm="ICE")
    client = make_client()
    await login(client, ice_editor["email"])
    await _ok(await _grant(client, ice_officer["id"]))
    [handover] = await _handovers()
    assert handover.realm_key == "ICE"

    ug_admin, _ = await signed_in(RoleEnum.SUPER_ADMIN)
    assert await _ok(await ug_admin.get(f"{API}/editor-access/handovers")) == []
    assert (await ug_admin.post(f"{API}/editor-access/handovers/{handover.id}/reverse")).status_code == 404
    assert await _role(ice_officer["id"]) == RoleEnum.FACULTY_EDITOR


@pytest.mark.parametrize("role, faculty_id", [
    (RoleEnum.FACULTY_EDITOR, "ENG"),
    (RoleEnum.SUPER_VIEWER, None),
    (RoleEnum.CITS_ADMIN, None),
])
async def test_only_a_super_admin_can_reverse(editor, officer, signed_in, role, faculty_id):
    client, _ = editor
    await _ok(await _grant(client, officer["id"]))
    [handover] = await _handovers()

    other, _ = await signed_in(role, faculty_id=faculty_id)
    assert (await other.get(f"{API}/editor-access/handovers")).status_code == 403
    assert (await other.post(f"{API}/editor-access/handovers/{handover.id}/reverse")).status_code == 403
    assert await _role(officer["id"]) == RoleEnum.FACULTY_EDITOR


@pytest.mark.parametrize("person", ["original_editor", "holder"])
async def test_role_change_or_delete_is_refused_during_a_handover(editor, officer, admin, person):
    client, me = editor
    await _ok(await _grant(client, officer["id"]))
    user_id = me["id"] if person == "original_editor" else officer["id"]
    role = await _role(user_id)

    response = await admin.patch(f"{API}/auth/users/{user_id}", json={"role": "GS_ADMIN"})
    assert response.status_code == 409, response.text
    assert "Reverse the handover first" in response.json()["detail"]
    assert (await admin.delete(f"{API}/auth/users/{user_id}")).status_code == 409
    assert await _role(user_id) == role

    # Once reversed, both work again.
    [handover] = await _handovers()
    await _ok(await admin.post(f"{API}/editor-access/handovers/{handover.id}/reverse"))
    await _ok(await admin.patch(f"{API}/auth/users/{user_id}", json={"role": "GS_ADMIN"}))
    await _ok(await admin.delete(f"{API}/auth/users/{user_id}"))
