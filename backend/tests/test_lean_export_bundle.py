"""The export bundle is read as plain rows, filtered in the database (only the
timetable's own items, courses and enrollments), to fit the Lambda's memory and
time. It must hold exactly what the ORM-based version did."""
from pydantic import TypeAdapter

from core.database import async_session_maker
from modules.auth.models import RoleEnum
from modules.export.schemas import ExportBundle, PublicExportBundle
from modules.timetable.repository import TimetableRepository
from modules.timetable.schemas import CourseEnrollmentResponse, CourseResponse, ScheduleItemResponse
from tests.test_hod_role import API, _lecture, _ok, _staff, campus, invitation_emails, sent_emails  # noqa: F401


def _json(schema, objects):
    adapter = TypeAdapter(list[schema])
    return adapter.dump_python(adapter.validate_python(objects, from_attributes=True), mode="json")


async def _old_lists(realm_key, semester_id, timetable_type, *, enrollment_faculty=None, prioritize=None):
    """What the bundle's big lists held before: everything loaded as ORM objects, then filtered in Python."""
    async with async_session_maker() as session:
        repo = TimetableRepository(session)
        items = [i for i in await repo.get_schedule_items(realm_key=realm_key, semester_id=semester_id) if i.type == timetable_type]
        used = {i.course_id for i in items}
        courses = [c for c in await repo.get_courses(realm_key=realm_key, prioritize_faculty_id=prioritize) if c.id in used]
        enrollments = [
            e for e in await repo.list_enrollments(realm_key=realm_key, faculty_id=enrollment_faculty) if e.course_id in used
        ]
        return {
            "schedule_items": _json(ScheduleItemResponse, items),
            "courses": _json(CourseResponse, courses),
            "enrollments": _json(CourseEnrollmentResponse, enrollments),
        }


async def test_the_bundle_holds_what_it_did(campus, make_client, make_user, login):
    ug = campus["UG"]
    admin = ug["admin"]
    sem = ug["semester"]["id"]
    # An exam and a course that's never scheduled (so must not be in any bundle).
    await _ok(await admin.post(f"{API}/timetable/schedule-items", json=_lecture(
        ug, "sci", type="exam", day_of_week=None, exam_date="2026-12-04", start_time="09:00:00", end_time="11:00:00",
    )))
    await _ok(await admin.post(f"{API}/timetable/courses", json={
        "code": "UNU101", "title": "Unused", "department_id": ug["eng_department"]["id"], "scope": "DEPARTMENTAL", "level": 300,
    }))

    for kind in ("lecture", "exam"):
        bundle = await _ok(await admin.get(f"{API}/export/bundle", params={"semester_id": sem, "timetable_type": kind}))
        ExportBundle.model_validate(bundle)  # still the documented shape
        assert {k: bundle[k] for k in ("schedule_items", "courses", "enrollments")} == await _old_lists("UG", sem, kind)
        assert {i["type"] for i in bundle["schedule_items"]} == {kind}
        assert "UNU101" not in {c["code"] for c in bundle["courses"]}

    # A Faculty Editor: the same items and courses, their own faculty's courses first,
    # and only their faculty's enrollments.
    editor, _ = await _staff(make_client, make_user, login, RoleEnum.FACULTY_EDITOR, ug, "sci")
    sci = ug["sci"]["id"]
    mine = await _ok(await editor.get(f"{API}/export/bundle", params={"semester_id": sem, "timetable_type": "lecture"}))
    old = await _old_lists("UG", sem, "lecture", enrollment_faculty=sci, prioritize=sci)
    assert {k: mine[k] for k in ("schedule_items", "courses", "enrollments")} == old
    assert mine["courses"][0]["code"] == "SCI201"
    assert {e["department_id"] for e in mine["enrollments"]} == {ug["sci_department"]["id"]}

    # Another realm's semester is not found.
    assert (await campus["ICE"]["admin"].get(f"{API}/export/bundle", params={"semester_id": sem, "timetable_type": "lecture"})).status_code == 404


async def test_the_public_bundle_is_the_old_trim_of_the_full_one(campus, client):
    ug = campus["UG"]
    admin = ug["admin"]
    sem = ug["semester"]["id"]
    await _ok(await admin.put(f"{API}/timetable/locks/lecture?semester_id={sem}", json={"is_locked": True}))
    full = await _ok(await admin.get(f"{API}/export/bundle", params={"semester_id": sem, "timetable_type": "lecture"}))
    public = await _ok(await client.get(f"{API}/public/export/bundle?realm=UG&semester_id={sem}&timetable_type=lecture"))
    # Before, the public bundle was the full one validated into the public schema.
    assert public == PublicExportBundle.model_validate(full).model_dump(mode="json")
    assert "signature_image" not in str(public) and "stamp_image" not in str(public)

    # The options (and so the faculty index) still work from the trimmed data.
    options = await _ok(await client.get(f"{API}/public/timetables/UG/{sem}/lecture/options"))
    assert {f["id"] for f in options["faculties"]} == {ug["eng"]["id"], ug["sci"]["id"]}
    assert options["levels"] == [200]
