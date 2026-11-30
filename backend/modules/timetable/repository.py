from fastapi import Depends
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select, or_, any_, case, func
from sqlalchemy.orm import aliased
from datetime import date, datetime, timezone
from core.database import get_db
from modules.calendar.models import AcademicSession, Semester
from modules.calendar.repository import realm_semester_ids
from modules.realms.models import Realm
from modules.timetable.models import Faculty, HallGroup, Room, Course, ScheduleItem, Department, TimetableLock, CourseEnrollment, ChangeRequest, ConflictDismissal, CourseScope


def _realm_course_ids(realm_key: str):
    return select(Course.id).where(Course.realm_key == realm_key)


def _realm_faculty_ids(realm_key: str):
    return select(Faculty.id).where(Faculty.realm_key == realm_key)


def _realm_item_ids(realm_key: str):
    return select(ScheduleItem.id).where(ScheduleItem.realm_key == realm_key)


# What the course and schedule item lists send (CourseResponse, ScheduleItemResponse), in that order.
COURSE_LIST_COLUMNS = (
    Course.id, Course.code, Course.title, Course.credit_load, Course.lecturers, Course.department_id,
    Course.scope, Course.level, Course.semester, Course.is_cbt_exam,
)
ENROLLMENT_COLUMNS = (
    CourseEnrollment.id, CourseEnrollment.course_id, CourseEnrollment.department_id, CourseEnrollment.level,
    CourseEnrollment.enrolled_at,
)
SCHEDULE_ITEM_LIST_COLUMNS = (
    ScheduleItem.course_id, ScheduleItem.room_ids, ScheduleItem.faculty_id, ScheduleItem.day_of_week,
    ScheduleItem.start_time, ScheduleItem.end_time, ScheduleItem.type, ScheduleItem.week, ScheduleItem.exam_date,
    ScheduleItem.semester_id, ScheduleItem.is_online, ScheduleItem.id,
)


class TimetableRepository:
    """Everything here is realm-scoped: its reads take a required, keyword-only
    `realm_key`, so a forgotten filter is a TypeError rather than a leak.
    Hall groups are the one link between realms (see `get_linked_rooms`)."""

    def __init__(self, db: AsyncSession = Depends(get_db)):
        self.db = db

    async def create_faculty(self, faculty: Faculty) -> Faculty:
        self.db.add(faculty)
        await self.db.flush()
        return faculty

    async def get_faculties(self, *, realm_key: str, faculty_id: str | None = None) -> list[Faculty]:
        query = select(Faculty).where(Faculty.realm_key == realm_key)
        if faculty_id:
            query = query.where(Faculty.id == faculty_id)
        result = await self.db.execute(query)
        return list(result.scalars().all())

    async def get_faculty(self, id: str, *, realm_key: str) -> Faculty | None:
        result = await self.db.execute(select(Faculty).where(Faculty.id == id, Faculty.realm_key == realm_key))
        return result.scalar_one_or_none()

    async def faculty_id_exists(self, id: str) -> bool:
        """In any realm: faculty ids are primary keys, so a new one must be free everywhere."""
        result = await self.db.execute(select(Faculty.id).where(Faculty.id == id))
        return result.scalar_one_or_none() is not None

    async def update_faculty(self, faculty: Faculty) -> Faculty:
        await self.db.flush()
        return faculty

    async def delete_faculty(self, faculty: Faculty) -> None:
        await self.db.delete(faculty)
        await self.db.flush()

    async def create_department(self, dept: Department) -> Department:
        self.db.add(dept)
        await self.db.flush()
        return dept

    # A department's realm is the realm of its faculty.

    async def get_departments(self, *, realm_key: str, faculty_id: str | None = None) -> list[Department]:
        query = select(Department).where(Department.faculty_id.in_(_realm_faculty_ids(realm_key)))
        if faculty_id:
            query = query.where(Department.faculty_id == faculty_id)
        result = await self.db.execute(query)
        return list(result.scalars().all())

    async def get_department(self, id: int, *, realm_key: str) -> Department | None:
        result = await self.db.execute(
            select(Department).where(Department.id == id, Department.faculty_id.in_(_realm_faculty_ids(realm_key)))
        )
        return result.scalar_one_or_none()

    async def update_department(self, dept: Department) -> Department:
        await self.db.flush()
        return dept

    async def delete_department(self, dept: Department) -> None:
        await self.db.delete(dept)
        await self.db.flush()

    async def create_room(self, room: Room) -> Room:
        self.db.add(room)
        await self.db.flush()
        return room

    async def get_rooms(self, *, realm_key: str, faculty_id: str | None = None) -> list[Room]:
        query = select(Room).where(Room.realm_key == realm_key)
        if faculty_id:
            query = query.where(Room.faculty_id == faculty_id)
        query = query.order_by(Room.display_order.asc(), Room.name.asc())
        result = await self.db.execute(query)
        return list(result.scalars().all())

    async def room_rows(self, *, realm_key: str) -> list[dict]:
        """get_rooms as plain rows of the fields an import matches on, in the same order."""
        query = (
            select(Room.id, Room.name, Room.capacity, Room.faculty_id, Room.is_active)
            .where(Room.realm_key == realm_key)
            .order_by(Room.display_order.asc(), Room.name.asc())
        )
        return [dict(row) for row in (await self.db.execute(query)).mappings()]

    async def course_code_rows(self, *, realm_key: str) -> list[dict]:
        """Every course of the realm as a plain row of the fields an import matches on (id, code, title, scope)."""
        query = select(Course.id, Course.code, Course.title, Course.scope).where(Course.realm_key == realm_key)
        return [dict(row) for row in (await self.db.execute(query)).mappings()]

    async def get_room(self, id: int, *, realm_key: str) -> Room | None:
        result = await self.db.execute(select(Room).where(Room.id == id, Room.realm_key == realm_key))
        return result.scalar_one_or_none()

    async def get_rooms_by_ids(self, ids: list[int], *, realm_key: str) -> list[Room]:
        if not ids:
            return []
        result = await self.db.execute(select(Room).where(Room.id.in_(ids), Room.realm_key == realm_key))
        return list(result.scalars().all())

    async def update_room(self, room: Room) -> Room:
        await self.db.flush()
        return room

    async def delete_room(self, room: Room) -> None:
        await self.db.delete(room)
        await self.db.flush()

    # ---------- Hall groups ----------
    # The same physical hall is one room per realm, joined by a hall group.
    # These are the only reads that deliberately cross realms.

    async def create_hall_group(self) -> HallGroup:
        group = HallGroup()
        self.db.add(group)
        await self.db.flush()
        return group

    async def get_linked_rooms(self, *, realm_key: str, room_ids: list[int] | None = None) -> list[dict]:
        """For the realm's rooms that are in a hall group: the other realms' rooms in that group."""
        mine, other = aliased(Room), aliased(Room)
        query = (
            select(mine.id, other.id, other.name, other.realm_key, Realm.name)
            .join(other, other.hall_group_id == mine.hall_group_id)
            .join(Realm, Realm.key == other.realm_key)
            .where(mine.realm_key == realm_key, other.realm_key != realm_key, mine.hall_group_id.is_not(None))
            .order_by(mine.id, Realm.sort_order)
        )
        if room_ids is not None:
            query = query.where(mine.id.in_(room_ids))
        result = await self.db.execute(query)
        return [
            {"room_id": room_id, "linked_room_id": linked_id, "name": name, "realm_key": key, "realm_name": realm_name}
            for room_id, linked_id, name, key, realm_name in result.all()
        ]

    async def get_other_realm_rooms(self, *, realm_key: str, source_realm_key: str) -> list[Room]:
        """Another realm's rooms: the catalogue a realm adds halls from, or a super admin links to."""
        if source_realm_key == realm_key:
            return []
        result = await self.db.execute(
            select(Room).where(Room.realm_key == source_realm_key).order_by(Room.display_order.asc(), Room.name.asc())
        )
        return list(result.scalars().all())

    async def get_realm_name(self, realm_key: str) -> str | None:
        result = await self.db.execute(select(Realm.name).where(Realm.key == realm_key))
        return result.scalar_one_or_none()

    async def is_room_name_taken(self, name: str, faculty_id: str, *, realm_key: str) -> bool:
        """Room names are unique per realm and faculty (rooms with no faculty are not constrained)."""
        result = await self.db.execute(
            select(Room.id).where(Room.realm_key == realm_key, Room.name == name, Room.faculty_id == faculty_id).limit(1)
        )
        return result.scalar() is not None

    async def get_room_outside_realm(self, id: int, *, realm_key: str) -> Room | None:
        """A room of any other realm, for a super admin linking two rooms as one hall."""
        result = await self.db.execute(select(Room).where(Room.id == id, Room.realm_key != realm_key))
        return result.scalar_one_or_none()

    async def get_room_in_hall_group(self, hall_group_id: int, *, realm_key: str) -> Room | None:
        result = await self.db.execute(
            select(Room).where(Room.hall_group_id == hall_group_id, Room.realm_key == realm_key)
        )
        return result.scalar_one_or_none()

    async def create_course(self, course: Course) -> Course:
        self.db.add(course)
        await self.db.flush()
        return course

    async def get_courses(self, *, realm_key: str, faculty_id: str | None = None, prioritize_faculty_id: str | None = None) -> list[Course]:
        query = await self._courses_query(realm_key=realm_key, faculty_id=faculty_id, prioritize_faculty_id=prioritize_faculty_id)
        result = await self.db.execute(query)
        return list(result.scalars().all())

    async def course_rows(
        self, *, realm_key: str, faculty_id: str | None = None, prioritize_faculty_id: str | None = None, only_ids=None,
    ) -> list[dict]:
        """The course list as plain rows of COURSE_LIST_COLUMNS, in get_courses' order.

        For GET /courses: UG has thousands of courses, and full ORM objects (plus a
        response model for each) took about three times the memory and four times
        the time, enough to push the request past the Lambda's limits.
        """
        query = await self._courses_query(
            realm_key=realm_key, faculty_id=faculty_id, prioritize_faculty_id=prioritize_faculty_id, columns=COURSE_LIST_COLUMNS,
        )
        if only_ids is not None:
            # e.g. only the courses a timetable uses (a subquery of course ids)
            query = query.where(Course.id.in_(only_ids))
        return [dict(row) for row in (await self.db.execute(query)).mappings()]

    async def _courses_query(self, *, realm_key: str, faculty_id: str | None, prioritize_faculty_id: str | None, columns=None):
        entity = columns or (Course,)
        if faculty_id:
            dept_result = await self.db.execute(select(Department.id).where(Department.faculty_id == faculty_id))
            dept_ids = [r for r in dept_result.scalars().all()]
            conditions = [Course.scope.in_([CourseScope.INTERFACULTY, CourseScope.UNIVERSITY_WIDE])]
            if dept_ids:
                conditions.append(Course.department_id.in_(dept_ids))
            query = select(*entity).where(Course.realm_key == realm_key, or_(*conditions))
        else:
            query = select(*entity).where(Course.realm_key == realm_key)

        if prioritize_faculty_id:
            dept_result = await self.db.execute(select(Department.id).where(Department.faculty_id == prioritize_faculty_id))
            dept_ids = [r for r in dept_result.scalars().all()]
            if dept_ids:
                query = query.order_by(case((Course.department_id.in_(dept_ids), 0), else_=1))
        return query

    async def get_course(self, id: int, *, realm_key: str) -> Course | None:
        result = await self.db.execute(select(Course).where(Course.id == id, Course.realm_key == realm_key))
        return result.scalar_one_or_none()



    async def update_course(self, course: Course) -> Course:
        await self.db.flush()
        return course

    async def delete_course(self, course: Course) -> None:
        await self.db.delete(course)
        await self.db.flush()

    async def is_course_referenced_by_schedule(self, course_id: int, *, realm_key: str) -> bool:
        from modules.timetable.models import ScheduleItem
        query = select(ScheduleItem.id).where(
            ScheduleItem.course_id == course_id, ScheduleItem.realm_key == realm_key
        ).limit(1)
        result = await self.db.execute(query)
        return result.scalar() is not None

    async def is_room_referenced_by_schedule(self, room_id: int, *, realm_key: str) -> bool:
        # A room is used only by its own realm's sessions.
        query = select(ScheduleItem.id).where(
            room_id == any_(ScheduleItem.room_ids), ScheduleItem.realm_key == realm_key
        ).limit(1)
        result = await self.db.execute(query)
        return result.scalar() is not None

    async def create_schedule_item(self, item: ScheduleItem) -> ScheduleItem:
        self.db.add(item)
        await self.db.flush()
        return item

    def _schedule_items_query(
        self, *, realm_key: str, semester_id: int | None = None, faculty_id: str | None = None,
        item_type: str | None = None, columns=None,
    ):
        query = select(*(columns or [ScheduleItem])).where(ScheduleItem.realm_key == realm_key)
        if semester_id is not None:
            query = query.where(ScheduleItem.semester_id == semester_id)
        if item_type is not None:
            query = query.where(ScheduleItem.type == item_type)
        if faculty_id is not None:
            enrolled_subq = (
                select(CourseEnrollment.course_id)
                .join(Department, Department.id == CourseEnrollment.department_id)
                .where(Department.faculty_id == faculty_id)
            )
            query = query.where(or_(
                ScheduleItem.faculty_id == faculty_id,
                ScheduleItem.course_id.in_(enrolled_subq),
            ))
        return query

    async def get_schedule_items(
        self, *, realm_key: str, semester_id: int | None = None, faculty_id: str | None = None,
        item_type: str | None = None,
    ) -> list[ScheduleItem]:
        result = await self.db.execute(self._schedule_items_query(
            realm_key=realm_key, semester_id=semester_id, faculty_id=faculty_id, item_type=item_type,
        ))
        return list(result.scalars().all())

    async def schedule_item_rows(
        self, *, realm_key: str, semester_id: int | None = None, faculty_id: str | None = None,
        item_type: str | None = None,
    ) -> list[dict]:
        """get_schedule_items as plain rows of SCHEDULE_ITEM_LIST_COLUMNS, for GET /schedule-items."""
        result = await self.db.execute(self._schedule_items_query(
            realm_key=realm_key, semester_id=semester_id, faculty_id=faculty_id, item_type=item_type,
            columns=SCHEDULE_ITEM_LIST_COLUMNS,
        ))
        return [dict(row) for row in result.mappings()]

    async def room_usage(self, *, realm_key: str, faculty_id: str | None = None) -> dict[int, int]:
        """How many schedule items (every semester) use each room, among the items `faculty_id` sees."""
        items = self._schedule_items_query(
            realm_key=realm_key, faculty_id=faculty_id,
            columns=[func.unnest(ScheduleItem.room_ids).label("room_id")],
        ).subquery()
        result = await self.db.execute(select(items.c.room_id, func.count()).group_by(items.c.room_id))
        return {room_id: count for room_id, count in result.all()}

    async def get_schedule_item(self, id: int, *, realm_key: str) -> ScheduleItem | None:
        result = await self.db.execute(
            select(ScheduleItem).where(ScheduleItem.id == id, ScheduleItem.realm_key == realm_key)
        )
        return result.scalar_one_or_none()



    async def update_schedule_item(self, item: ScheduleItem) -> ScheduleItem:
        await self.db.flush()
        return item

    async def delete_schedule_item(self, item: ScheduleItem) -> None:
        await self.db.delete(item)
        await self.db.flush()

    async def get_schedule_items_by_ids(self, ids: list[int], *, realm_key: str) -> list[ScheduleItem]:
        if not ids:
            return []
        result = await self.db.execute(
            select(ScheduleItem).where(ScheduleItem.id.in_(ids), ScheduleItem.realm_key == realm_key)
        )
        return list(result.scalars().all())

    async def get_other_realms_current_items(
        self,
        *,
        realm_key: str,
        item_type: str | None = None,
        day_of_week: str | None = None,
        exam_date: date | None = None,
    ) -> list[dict]:
        """Bookings the other realms hold, in their current semesters, on halls
        this realm also has a room for (the same hall group).

        `room_ids` are this realm's room ids, so a caller compares and draws
        them like its own. It returns only what a room clash needs, never the
        item itself, and nothing for rooms that are not linked.
        """
        links = await self.get_linked_rooms(realm_key=realm_key)
        own_room_of = {link["linked_room_id"]: link["room_id"] for link in links}
        if not own_room_of:
            return []
        query = (
            select(ScheduleItem, Course.code, Realm.name, Faculty.is_special)
            .join(Semester, Semester.id == ScheduleItem.semester_id)
            .join(AcademicSession, AcademicSession.id == Semester.session_id)
            .join(Realm, Realm.key == ScheduleItem.realm_key)
            .join(Course, Course.id == ScheduleItem.course_id)
            .outerjoin(Faculty, Faculty.id == ScheduleItem.faculty_id)
            .where(
                ScheduleItem.realm_key != realm_key,
                # An online session holds no room.
                ScheduleItem.is_online.is_(False),
                Semester.is_current == True,
                AcademicSession.realm_key == ScheduleItem.realm_key,
            )
            .order_by(ScheduleItem.id)
        )
        if item_type is not None:
            query = query.where(ScheduleItem.type == item_type)
        if day_of_week is not None:
            query = query.where(ScheduleItem.day_of_week == day_of_week)
        if exam_date is not None:
            query = query.where(ScheduleItem.exam_date == exam_date)
        result = await self.db.execute(query)
        return [
            {
                "id": item.id,
                "realm_key": item.realm_key,
                "realm_name": realm_name,
                "type": item.type,
                "room_ids": [own_room_of[rid] for rid in item.room_ids if rid in own_room_of],
                "day_of_week": item.day_of_week,
                "exam_date": item.exam_date,
                "start_time": item.start_time,
                "end_time": item.end_time,
                "course_code": course_code,
                "is_special_faculty": bool(is_special),
            }
            for item, course_code, realm_name, is_special in result.all()
            if any(rid in own_room_of for rid in (item.room_ids or []))
        ]

    # ---------- Conflict Dismissals ----------

    async def create_dismissal(self, dismissal: ConflictDismissal) -> ConflictDismissal:
        self.db.add(dismissal)
        await self.db.flush()
        return dismissal

    # A dismissal's realm is the realm of its item_a.

    async def get_dismissals(self, *, realm_key: str) -> list[ConflictDismissal]:
        result = await self.db.execute(
            select(ConflictDismissal)
            .where(ConflictDismissal.item_a_id.in_(_realm_item_ids(realm_key)))
            .order_by(ConflictDismissal.created_at.desc())
        )
        return list(result.scalars().all())

    async def get_dismissal(self, id: int, *, realm_key: str) -> ConflictDismissal | None:
        result = await self.db.execute(
            select(ConflictDismissal).where(
                ConflictDismissal.id == id,
                ConflictDismissal.item_a_id.in_(_realm_item_ids(realm_key)),
            )
        )
        return result.scalar_one_or_none()

    async def find_dismissal(self, conflict_type: str, item_a_id: int, item_b_id: int | None, *, realm_key: str) -> ConflictDismissal | None:
        query = select(ConflictDismissal).where(
            ConflictDismissal.conflict_type == conflict_type,
            ConflictDismissal.item_a_id == item_a_id,
            ConflictDismissal.item_a_id.in_(_realm_item_ids(realm_key)),
        )
        if item_b_id is None:
            query = query.where(ConflictDismissal.item_b_id.is_(None))
        else:
            query = query.where(ConflictDismissal.item_b_id == item_b_id)
        result = await self.db.execute(query)
        return result.scalar_one_or_none()

    async def delete_dismissal(self, dismissal: ConflictDismissal) -> None:
        await self.db.delete(dismissal)
        await self.db.flush()

    # ---------- Blocked Slots ----------

    async def create_blocked_slot(self, slot: 'BlockedSlot') -> 'BlockedSlot':
        self.db.add(slot)
        await self.db.flush()
        return slot

    # A blocked slot's (and a lock's) realm is the realm of its semester.

    async def get_blocked_slots(self, *, realm_key: str, semester_id: int | None = None) -> list['BlockedSlot']:
        from modules.timetable.models import BlockedSlot
        query = select(BlockedSlot).where(BlockedSlot.semester_id.in_(realm_semester_ids(realm_key)))
        if semester_id:
            query = query.where(BlockedSlot.semester_id == semester_id)
        result = await self.db.execute(query)
        return list(result.scalars().all())

    async def get_relevant_blocked_slots(self, semester_id: int, day_of_week: str | None = None, exact_date: date | None = None, *, realm_key: str) -> list['BlockedSlot']:
        from modules.timetable.models import BlockedSlot
        from sqlalchemy import or_
        
        conditions = [BlockedSlot.semester_id == semester_id, BlockedSlot.semester_id.in_(realm_semester_ids(realm_key))]
        or_conditions = []
        if day_of_week:
            or_conditions.append(BlockedSlot.day_of_week == day_of_week)
        if exact_date:
            or_conditions.append(BlockedSlot.date == exact_date)
            
        if not or_conditions:
            return []
        
        conditions.append(or_(*or_conditions))
        
        result = await self.db.execute(select(BlockedSlot).where(*conditions))
        return list(result.scalars().all())

    async def delete_blocked_slot(self, slot: 'BlockedSlot') -> None:
        await self.db.delete(slot)
        await self.db.flush()

    async def get_blocked_slot(self, id: int, *, realm_key: str) -> 'BlockedSlot | None':
        from modules.timetable.models import BlockedSlot
        result = await self.db.execute(
            select(BlockedSlot).where(BlockedSlot.id == id, BlockedSlot.semester_id.in_(realm_semester_ids(realm_key)))
        )
        return result.scalar_one_or_none()

    # ---------- Timetable Locks ----------

    async def get_lock(self, semester_id: int, timetable_type: str, *, realm_key: str) -> TimetableLock | None:
        result = await self.db.execute(
            select(TimetableLock).where(
                TimetableLock.semester_id == semester_id,
                TimetableLock.timetable_type == timetable_type,
                TimetableLock.semester_id.in_(realm_semester_ids(realm_key)),
            )
        )
        return result.scalar_one_or_none()

    async def list_locks(self, semester_id: int, *, realm_key: str) -> list[TimetableLock]:
        result = await self.db.execute(
            select(TimetableLock).where(
                TimetableLock.semester_id == semester_id,
                TimetableLock.semester_id.in_(realm_semester_ids(realm_key)),
            )
        )
        return list(result.scalars().all())

    async def upsert_lock(self, semester_id: int, timetable_type: str, is_locked: bool, user_id: int | None, *, realm_key: str) -> TimetableLock:
        """The caller checks the semester is in the realm before creating a lock for it."""
        lock = await self.get_lock(semester_id, timetable_type, realm_key=realm_key)
        now = datetime.now(timezone.utc) if is_locked else None
        actor = user_id if is_locked else None
        if lock is None:
            lock = TimetableLock(
                semester_id=semester_id,
                timetable_type=timetable_type,
                is_locked=is_locked,
                locked_by=actor,
                locked_at=now,
            )
            self.db.add(lock)
        else:
            lock.is_locked = is_locked
            lock.locked_by = actor
            lock.locked_at = now
        await self.db.flush()
        return lock

    # ---------- Course Enrollments (per dept × level) ----------

    # An enrollment's realm is the realm of its course.

    async def list_enrollments(
        self,
        *,
        realm_key: str,
        faculty_id: str | None = None,
        course_id: int | None = None,
        department_id: int | None = None,
    ) -> list[CourseEnrollment]:
        query = select(CourseEnrollment).where(CourseEnrollment.course_id.in_(_realm_course_ids(realm_key)))
        if course_id is not None:
            query = query.where(CourseEnrollment.course_id == course_id)
        if department_id is not None:
            query = query.where(CourseEnrollment.department_id == department_id)
        if faculty_id is not None:
            query = query.join(Department, Department.id == CourseEnrollment.department_id).where(
                Department.faculty_id == faculty_id
            )
        result = await self.db.execute(query)
        return list(result.scalars().all())

    async def enrollment_rows(self, *, realm_key: str, faculty_id: str | None = None, course_ids=None) -> list[dict]:
        """list_enrollments as plain rows of ENROLLMENT_COLUMNS, optionally only for some courses (a subquery)."""
        query = select(*ENROLLMENT_COLUMNS).where(CourseEnrollment.course_id.in_(_realm_course_ids(realm_key)))
        if course_ids is not None:
            query = query.where(CourseEnrollment.course_id.in_(course_ids))
        if faculty_id is not None:
            query = query.join(Department, Department.id == CourseEnrollment.department_id).where(
                Department.faculty_id == faculty_id
            )
        return [dict(row) for row in (await self.db.execute(query)).mappings()]

    async def get_enrollment(self, course_id: int, department_id: int, level: int, *, realm_key: str) -> CourseEnrollment | None:
        result = await self.db.execute(
            select(CourseEnrollment).where(
                CourseEnrollment.course_id == course_id,
                CourseEnrollment.course_id.in_(_realm_course_ids(realm_key)),
                CourseEnrollment.department_id == department_id,
                CourseEnrollment.level == level,
            )
        )
        return result.scalar_one_or_none()

    async def create_enrollment(self, enrollment: CourseEnrollment) -> CourseEnrollment:
        self.db.add(enrollment)
        await self.db.flush()
        return enrollment

    async def delete_enrollment(self, enrollment: CourseEnrollment) -> None:
        await self.db.delete(enrollment)
        await self.db.flush()

    # ---------- Change Requests ----------

    async def create_change_request(self, request: ChangeRequest) -> ChangeRequest:
        self.db.add(request)
        await self.db.flush()
        return request

    async def get_change_request(self, id: int, *, realm_key: str) -> ChangeRequest | None:
        result = await self.db.execute(
            select(ChangeRequest).where(ChangeRequest.id == id, ChangeRequest.realm_key == realm_key)
        )
        return result.scalar_one_or_none()

    async def list_change_requests(
        self,
        *,
        realm_key: str,
        semester_id: int | None = None,
        timetable_type: str | None = None,
        status: str | None = None,
        requested_by: int | None = None,
    ) -> list[ChangeRequest]:
        query = select(ChangeRequest).where(ChangeRequest.realm_key == realm_key)
        if semester_id is not None:
            query = query.where(ChangeRequest.semester_id == semester_id)
        if timetable_type is not None:
            query = query.where(ChangeRequest.timetable_type == timetable_type)
        if status is not None:
            query = query.where(ChangeRequest.status == status)
        if requested_by is not None:
            query = query.where(ChangeRequest.requested_by == requested_by)
        query = query.order_by(ChangeRequest.created_at.desc())
        result = await self.db.execute(query)
        return list(result.scalars().all())

    async def update_change_request(self, request: ChangeRequest) -> ChangeRequest:
        await self.db.flush()
        return request
