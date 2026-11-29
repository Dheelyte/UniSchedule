"""Timetable export data.

The PDFs and CSVs are drawn by the frontend's renderer (src/lib/pdfExport.js and
friends): in the browser for signed-in staff, and on the frontend server for
public downloads. This module only gathers the data, in one request, so neither
has to load the whole app state first.
"""
import pydantic_core
from fastapi import Depends, HTTPException
from pydantic import TypeAdapter

from modules.auth.models import RoleEnum
from modules.calendar.repository import CalendarRepository
from modules.export.repository import ExportRepository
from modules.export.schemas import (
    BundleRealm,
    DownloadOptions,
    OptionDepartment,
    OptionFaculty,
    PublicBlockedSlot,
    PublicCourse,
    PublicDepartment,
    PublicEnrollment,
    PublicFaculty,
    PublicRoom,
    PublicScheduleItem,
    PublicSignoff,
    PublishedTimetable,
)
from modules.realms.repository import RealmRepository
from modules.signoff.service import SignoffService
from modules.timetable.models import ScheduleItem
from modules.timetable.schemas import BlockedSlotResponse, DepartmentResponse, FacultyResponse, RoomResponse
from modules.timetable.service import TimetableService, _has_global_read_scope, _has_global_scope


def _dump(schema, objects) -> list:
    """ORM objects as JSON-ready dicts in a response schema's shape (for the short lists)."""
    adapter = TypeAdapter(list[schema])
    return adapter.dump_python(adapter.validate_python(objects, from_attributes=True), mode="json")


def _only(rows: list[dict], schema) -> list[dict]:
    """Rows trimmed to a public schema's fields."""
    keys = list(schema.model_fields)
    return [{k: row[k] for k in keys if k in row} for row in rows]


def as_json(data: dict) -> bytes:
    return pydantic_core.to_json(data)


def _public_reader(realm_key: str) -> dict:
    """A read-only, realm-wide view used for public downloads (never written with)."""
    return {"realm": realm_key, "role": RoleEnum.SUPER_VIEWER.value, "sub": None, "faculty_id": None}


class ExportService:
    def __init__(
        self,
        timetable: TimetableService = Depends(),
        signoff: SignoffService = Depends(),
        cal_repo: CalendarRepository = Depends(),
        realm_repo: RealmRepository = Depends(),
        repo: ExportRepository = Depends(),
    ):
        self.timetable = timetable
        self.signoff = signoff
        self.cal_repo = cal_repo
        self.realm_repo = realm_repo
        self.repo = repo

    async def bundle(self, current_user: dict, semester_id: int, timetable_type: str) -> dict:
        """What the caller would see on the timetable page, for one semester and type,
        in ExportBundle's shape (plain data, ready for as_json).

        Uses the same rules as the page, so a role sees exactly what it can see today.
        A semester of another realm is not found.

        The big lists are read as plain rows and filtered in the database: only this
        timetable type's items, and only the courses and enrollments they use. UG
        has thousands of courses; loading them all as ORM objects (and copying them
        into response models) took the request past the Lambda's limits.
        """
        realm_key = current_user["realm"]
        semester = await self.cal_repo.get_semester(semester_id, realm_key=realm_key)
        if not semester:
            raise HTTPException(status_code=404, detail="Semester not found")
        session = await self.cal_repo.get_session(semester.session_id, realm_key=realm_key)
        realm = await self.realm_repo.get_realm(realm_key)
        repo = self.timetable.repo

        read_faculty = None if _has_global_read_scope(current_user) else current_user.get("faculty_id")
        item_filter = dict(realm_key=realm_key, semester_id=semester_id, faculty_id=read_faculty, item_type=timetable_type)
        items = await repo.schedule_item_rows(**item_filter)
        used = repo._schedule_items_query(**item_filter, columns=[ScheduleItem.course_id])
        courses = await repo.course_rows(
            realm_key=realm_key, faculty_id=read_faculty, prioritize_faculty_id=current_user.get("faculty_id"), only_ids=used,
        )
        if _has_global_scope(current_user):
            enrollments = await repo.enrollment_rows(realm_key=realm_key, course_ids=used)
        elif current_user.get("faculty_id"):
            enrollments = await repo.enrollment_rows(realm_key=realm_key, faculty_id=current_user["faculty_id"], course_ids=used)
        else:
            enrollments = []

        signoff = await self.signoff.export_signoff(semester_id, timetable_type, current_user)
        return {
            "realm": BundleRealm(key=realm.key, name=realm.name, config=realm.config).model_dump(mode="json"),
            "session_name": session.name if session else "",
            "semester_id": semester.id,
            "semester_name": semester.name,
            "timetable_type": timetable_type,
            "is_locked": signoff.is_locked,
            "signoff": signoff.model_dump(mode="json"),
            "schedule_items": items,
            "courses": courses,
            "enrollments": enrollments,
            "faculties": _dump(FacultyResponse, await self.timetable.get_faculties(current_user, all=True)),
            "departments": _dump(DepartmentResponse, await self.timetable.get_departments(current_user, all=True)),
            "rooms": _dump(RoomResponse, await self.timetable.get_rooms(current_user, all=True)),
            "blocked_slots": _dump(BlockedSlotResponse, await self.timetable.get_blocked_slots(current_user, semester_id=semester_id)),
        }

    async def _final_bundle(self, realm_key: str, semester_id: int, timetable_type: str) -> dict:
        """The full bundle of a FINAL timetable in a live realm. Drafts are not found."""
        realm = await self.realm_repo.get_realm(realm_key)
        if not realm or not realm.is_live:
            raise HTTPException(status_code=404, detail="No published timetable")
        lock = await self.timetable.repo.get_lock(semester_id, timetable_type, realm_key=realm_key)
        if not lock or not lock.is_locked:
            raise HTTPException(status_code=404, detail="No published timetable")
        return await self.bundle(_public_reader(realm_key), semester_id, timetable_type)

    async def public_bundle(self, realm_key: str, semester_id: int, timetable_type: str) -> dict:
        """A FINAL timetable as anyone may download it, in PublicExportBundle's shape.

        Trimmed to what a printed timetable shows. Never includes the signature
        or stamp images: public copies carry the signatory's name, the QR code
        and the verification code instead, so the images can't be lifted from a
        public download and reused.
        """
        b = await self._final_bundle(realm_key, semester_id, timetable_type)
        return {
            **{k: b[k] for k in ("realm", "session_name", "semester_id", "semester_name", "timetable_type", "is_locked")},
            "signoff": PublicSignoff.model_validate(b["signoff"]).model_dump(mode="json"),
            "schedule_items": _only(b["schedule_items"], PublicScheduleItem),
            "courses": _only(b["courses"], PublicCourse),
            "enrollments": _only(b["enrollments"], PublicEnrollment),
            "faculties": TypeAdapter(list[PublicFaculty]).dump_python(TypeAdapter(list[PublicFaculty]).validate_python(b["faculties"]), mode="json"),
            "departments": _only(b["departments"], PublicDepartment),
            "rooms": _only(b["rooms"], PublicRoom),
            "blocked_slots": _only(b["blocked_slots"], PublicBlockedSlot),
        }

    async def options(self, realm_key: str, semester_id: int, kind: str) -> DownloadOptions:
        """The faculties, departments and levels a published timetable has something for.

        Counts a course for the department that owns it and for every department
        enrolled in it, as the export filter does.
        """
        timetable_type = "exam" if kind == "cbt" else kind
        bundle = await self._final_bundle(realm_key, semester_id, timetable_type)
        courses = {c["id"]: c for c in bundle["courses"]}
        if kind == "cbt":
            courses = {cid: c for cid, c in courses.items() if c["is_cbt_exam"]}
        items = [item for item in bundle["schedule_items"] if item["course_id"] in courses]
        used = {item["course_id"] for item in items}

        dept_faculty = {d["id"]: d["faculty_id"] for d in bundle["departments"]}
        faculty_ids = {item["faculty_id"] for item in items if item["faculty_id"]}
        dept_ids: set[int] = set()
        levels: set[int] = set()
        for course_id in used:
            course = courses[course_id]
            if course["department_id"]:
                dept_ids.add(course["department_id"])
            if course["level"]:
                levels.add(course["level"])
        for enrollment in bundle["enrollments"]:
            if enrollment["course_id"] in used:
                dept_ids.add(enrollment["department_id"])
                levels.add(enrollment["level"])
        faculty_ids |= {dept_faculty[d] for d in dept_ids if d in dept_faculty}

        every = sorted(
            (OptionFaculty(id=f["id"], name=f["name"], is_special=bool(f.get("is_special"))) for f in bundle["faculties"]),
            key=lambda f: f.name.lower(),
        )
        return DownloadOptions(
            faculties=[f for f in every if f.id in faculty_ids],
            all_faculties=every,
            departments=sorted(
                (OptionDepartment(id=d["id"], name=d["name"], faculty_id=d["faculty_id"]) for d in bundle["departments"] if d["id"] in dept_ids),
                key=lambda d: d.name.lower(),
            ),
            levels=sorted(levels),
        )

    async def published(self) -> list[PublishedTimetable]:
        return [PublishedTimetable(**row) for row in await self.repo.published_timetables()]

