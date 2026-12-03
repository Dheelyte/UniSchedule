'use client';

import { useState, useMemo, useEffect, useCallback, useRef } from 'react';
import { useApp, ACTION_TYPES } from '@/context/AppContext';
import { useAuth } from '@/context/AuthContext';
import { timeToMinutes, isRoomActive } from '@/lib/utils';
import { hourRange, timeOptions as realmTimeOptions, minutesFromDayStart, isAllowedExamDate } from '@/lib/realm';
import { apiClient } from '@/lib/apiClient';
import { detectConflicts, detectAllConflicts, dismissalSignatureSet } from '@/lib/conflicts';
import { useToast } from '@/components/Toast/Toast';
import { useConfirm } from '@/components/ConfirmModal/ConfirmContext';
import SearchableSelect from '@/components/SearchableSelect/SearchableSelect';
import ConflictManager from '@/components/ConflictManager/ConflictManager';
import { hasGlobalScope, isGsAdmin, isViewerRole } from '@/lib/roles';
import styles from './TimetableGrid.module.css';

/** Safely parse a YYYY-MM-DD string into a Date without timezone issues */
function parseLocalDate(ds) {
    if (!ds) return new Date();
    const [y, m, d] = ds.split('-').map(Number);
    return new Date(y, m - 1, d);
}

/** Format YYYY-MM-DD to readable label */
function formatDateLabel(ds, opts) {
    return parseLocalDate(ds).toLocaleDateString('en-GB', opts);
}

const pad2 = (n) => String(n).padStart(2, '0');

/** Minutes since midnight ➜ "HH:MM" */
function minutesToTime(min) {
    return `${pad2(Math.floor(min / 60))}:${pad2(min % 60)}`;
}

/** "18:00" ➜ "6:00 PM" */
function formatClock(time) {
    const [h, m] = time.split(':').map(Number);
    return `${h % 12 || 12}:${pad2(m)} ${h < 12 ? 'AM' : 'PM'}`;
}

/** ["Friday", "Saturday", "Sunday"] ➜ "Friday, Saturday or Sunday" */
function listDays(days) {
    return days.length > 1 ? `${days.slice(0, -1).join(', ')} or ${days[days.length - 1]}` : days[0];
}

// Color palette for course blocks. `text` is a theme token (see globals.css)
// so the course code stays readable in light and dark mode.
const COLORS = [
    { bg: 'rgba(99, 102, 241, 0.1)', border: '#6366f1', text: 'var(--tone-indigo)' },
    { bg: 'rgba(8, 145, 178, 0.1)', border: '#0891b2', text: 'var(--tone-cyan)' },
    { bg: 'rgba(5, 150, 105, 0.1)', border: '#059669', text: 'var(--tone-emerald)' },
    { bg: 'rgba(217, 119, 6, 0.1)', border: '#d97706', text: 'var(--tone-amber)' },
    { bg: 'rgba(139, 92, 246, 0.1)', border: '#8b5cf6', text: 'var(--tone-violet)' },
    { bg: 'rgba(219, 39, 119, 0.1)', border: '#db2777', text: 'var(--tone-pink)' },
    { bg: 'rgba(37, 99, 235, 0.1)', border: '#2563eb', text: 'var(--tone-blue)' },
    { bg: 'rgba(22, 163, 74, 0.1)', border: '#16a34a', text: 'var(--tone-green)' },
    { bg: 'rgba(234, 88, 12, 0.1)', border: '#ea580c', text: 'var(--tone-orange)' },
    { bg: 'rgba(220, 38, 38, 0.1)', border: '#dc2626', text: 'var(--tone-red)' },
];

function getColor(index) {
    return COLORS[index % COLORS.length];
}

/**
 * Compute vertical stacking layout for overlapping events in the SAME ROOM.
 */
function computeVerticalOverlapLayout(events) {
    if (!events || events.length === 0) return new Map();
    if (events.length === 1) {
        const map = new Map();
        map.set(events[0].id, { offset: 0, total: 1 });
        return map;
    }

    const sorted = [...events].sort((a, b) => {
        const diff = timeToMinutes(a.startTime) - timeToMinutes(b.startTime);
        return diff !== 0 ? diff : timeToMinutes(a.endTime) - timeToMinutes(b.endTime);
    });

    const lanes = [];
    const assignments = new Map();

    for (let i = 0; i < sorted.length; i++) {
        const ev = sorted[i];
        const start = timeToMinutes(ev.startTime);
        const end = timeToMinutes(ev.endTime);
        let placed = false;
        for (let l = 0; l < lanes.length; l++) {
            if (lanes[l] <= start) {
                lanes[l] = end;
                assignments.set(ev.id, { offset: l, total: 1 });
                placed = true;
                break;
            }
        }
        if (!placed) {
            assignments.set(ev.id, { offset: lanes.length, total: 1 });
            lanes.push(end);
        }
    }

    let cluster = [];
    let clusterMaxEnd = -1;

    const finalizeCluster = (items) => {
        let maxLanes = 1;
        for (let i = 0; i < items.length; i++) {
            const assign = assignments.get(items[i].id);
            if (assign && assign.offset + 1 > maxLanes) maxLanes = assign.offset + 1;
        }
        for (let i = 0; i < items.length; i++) {
            const assign = assignments.get(items[i].id);
            if (assign) assign.total = maxLanes;
        }
    };

    for (let i = 0; i < sorted.length; i++) {
        const ev = sorted[i];
        const start = timeToMinutes(ev.startTime);
        const end = timeToMinutes(ev.endTime);
        if (cluster.length === 0 || start < clusterMaxEnd) {
            cluster.push(ev);
            if (end > clusterMaxEnd) clusterMaxEnd = end;
        } else {
            finalizeCluster(cluster);
            cluster = [ev];
            clusterMaxEnd = end;
        }
    }
    if (cluster.length > 0) finalizeCluster(cluster);

    return assignments;
}

const NO_EXTERNAL_BOOKINGS = [];

export default function TimetableGrid({ mode = 'lecture', semesterId = null, semesterName = null, readOnly = false, readOnlyReasons = [], blockedSlots = [], enrollmentsByCourse = null, cbtOnly = false, externalBookings = NO_EXTERNAL_BOOKINGS }) {
    const { state, dispatch, getSchedulesWithDetails } = useApp();
    const { faculties, departments, courses, rooms } = state;
    const { addToast } = useToast();
    const confirm = useConfirm();
    const { user, realmConfig: config } = useAuth();

    // The realm's day window: one grid column per hour from day_start to day_end.
    const hourCols = useMemo(() => hourRange(config).slice(0, -1), [config]);
    const dayEndMin = timeToMinutes(config.day_end);
    const conflictOptions = useMemo(() => ({ config, externalBookings }), [config, externalBookings]);
    const isOwnItem = useCallback((schedule) => {
        if (!schedule) return false;
        if (isViewerRole(user?.role)) return false;
        if (user?.role === 'SUPER_ADMIN') return true;
        if (isGsAdmin(user?.role)) return schedule.courseScope === 'UNIVERSITY_WIDE';
        return !!user?.faculty_id && schedule.facultyId === user.faculty_id;
    }, [user?.role, user?.faculty_id]);

    const getRoomDisplayName = useCallback((room) => {
        if (!room) return '';
        let roomLabel = room.name || room.id;
        const facId = room.faculty_id || room.facultyId;
        if (facId) {
            const fac = faculties.find(f => String(f.id) === String(facId));
            if (fac) {
                let facShortName = fac.name;
                const prefix = "Faculty of";
                if (facShortName.toLowerCase().startsWith(prefix.toLowerCase())) {
                    facShortName = facShortName.slice(prefix.length).trim();
                }
                return `${roomLabel} (${facShortName})`;
            }
        }
        return roomLabel;
    }, [faculties]);

    const activeDays = mode === 'exam' ? config.exam_days : config.lecture_days;

    // Filters
    const [filterFaculty, setFilterFaculty] = useState('');
    const [filterDept, setFilterDept] = useState('');
    const [hideEmptyRooms, setHideEmptyRooms] = useState(false);

    // State for selected day
    const [currentDay, setCurrentDay] = useState(activeDays[0]);

    useEffect(() => {
        if (!activeDays.includes(currentDay)) {
            setCurrentDay(activeDays[0]);
        }
    }, [activeDays, currentDay]);

    // Schedule modal
    const [showModal, setShowModal] = useState(false);
    const [editing, setEditing] = useState(null);
    const [modalForm, setModalForm] = useState({
        courseId: '',
        roomIds: [''],
        day: config.lecture_days[0],
        examDate: '',
        startTime: config.day_start,
        endTime: minutesToTime(Math.min(timeToMinutes(config.day_start) + 120, timeToMinutes(config.day_end))),
        isOnline: false,
    });

    const [isSaving, setIsSaving] = useState(false);
    const [modalConflicts, setModalConflicts] = useState([]);
    const [deleteTarget, setDeleteTarget] = useState(null);

    // Drag & drop state
    const [dragItem, setDragItem] = useState(null);
    const [dragOverCell, setDragOverCell] = useState(null);

    // Date state (exam mode only)
    const examDates = useMemo(() => {
        if (mode !== 'exam') return [];
        const dateSet = new Set();
        getSchedulesWithDetails.filter(s => s.type === 'exam').forEach(s => {
            if (s.examDate) {
                dateSet.add(s.examDate);
            } else if (s.day) {
                // Legacy exams without exam_date: use day_of_week as a synthetic key
                dateSet.add(`legacy:${s.day}`);
            }
        });
        return Array.from(dateSet).sort();
    }, [getSchedulesWithDetails, mode]);

    const [addedDates, setAddedDates] = useState([]);

    const allActiveDates = useMemo(() => {
        const ds = new Set([...examDates, ...addedDates]);
        const arr = Array.from(ds).sort();
        return arr;
    }, [examDates, addedDates]);

    const [currentDate, setCurrentDate] = useState(() => new Date().toISOString().split('T')[0]);

    useEffect(() => {
        if (mode === 'exam' && allActiveDates.length > 0 && !allActiveDates.includes(currentDate)) {
            setCurrentDate(allActiveDates[0]);
        }
    }, [mode, allActiveDates, currentDate]);

    const filteredDepts = filterFaculty
        ? departments.filter((d) => d.facultyId === filterFaculty)
        : departments;

    // ALL schedules of this mode (for conflicts across days/weeks)
    const allModeSchedules = useMemo(() => {
        let list = getSchedulesWithDetails.filter((s) => s.type === mode);
        if (cbtOnly) {
            list = list.filter((s) => {
                const course = courses.find((c) => c.id === s.courseId);
                return course?.isCbtExam || course?.is_cbt_exam;
            });
        }
        return list;
    }, [getSchedulesWithDetails, mode, cbtOnly, courses]);

    const departmentsById = useMemo(() => {
        const m = new Map();
        departments.forEach((d) => m.set(d.id, d.name));
        return m;
    }, [departments]);

    // Persisted conflict dismissals (manually acknowledged conflicts).
    const [dismissals, setDismissals] = useState([]);
    const [showConflictManager, setShowConflictManager] = useState(false);
    const refreshDismissals = useCallback(() => {
        return apiClient
            .get('/timetable/conflict-dismissals')
            .then((res) => setDismissals(res || []))
            .catch(() => setDismissals([]));
    }, []);
    useEffect(() => {
        refreshDismissals();
    }, [refreshDismissals]);

    const dismissedSignatures = useMemo(() => dismissalSignatureSet(dismissals), [dismissals]);

    const canManageConflicts = !readOnly && !isViewerRole(user?.role);

    const conflictMap = useMemo(() => {
        return detectAllConflicts(allModeSchedules, enrollmentsByCourse, departmentsById, dismissedSignatures, conflictOptions);
    }, [allModeSchedules, enrollmentsByCourse, departmentsById, dismissedSignatures, conflictOptions]);

    // First schedule item (in render order) that has at least one error-severity conflict.
    const firstConflictItem = useMemo(() => {
        return allModeSchedules.find((s) => {
            const list = conflictMap.get(s.id);
            return list && list.some((c) => c.severity === 'error');
        }) || null;
    }, [allModeSchedules, conflictMap]);

    const totalConflictCount = useMemo(() => {
        let n = 0;
        for (const list of conflictMap.values()) {
            if (list.some((c) => c.severity === 'error')) n++;
        }
        return n;
    }, [conflictMap]);

    const [flashScheduleId, setFlashScheduleId] = useState(null);
    const flashTimerRef = useRef(null);
    const eventNodeRefs = useRef(new Map()); // session id -> Set of its blocks on screen

    useEffect(() => () => {
        if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    }, []);

    // Show one session: open its day (or exam date), scroll to it and flash it.
    const jumpToItem = (item) => {
        if (!item) return;
        // Clear filters that would hide it.
        if (filterFaculty && item.facultyId !== filterFaculty) {
            setFilterFaculty('');
            setFilterDept('');
        } else if (filterDept && item.departmentId !== Number(filterDept)) {
            setFilterDept('');
        }
        if (mode === 'exam') {
            setCurrentDate(item.examDate || `legacy:${item.day}`);
        } else if (item.day) {
            setCurrentDay(item.day);
        }
        setFlashScheduleId(item.id);
        setVenueNav(null);
        // Allow the grid to re-render after the day/date change before scrolling.
        requestAnimationFrame(() => requestAnimationFrame(() => {
            // A session in several venues has a block in each room's row (all flash).
            // Scroll to the top one, and offer Prev/Next to visit the others.
            const nodes = orderedBlocks(item.id);
            scrollToBlock(nodes[0]);
            if (nodes.length > 1) {
                setVenueNav({
                    itemId: item.id,
                    code: item.courseCode,
                    rooms: nodes.map((n) => ({ id: n.dataset.roomId, name: n.dataset.roomName })),
                    index: 0,
                });
            }
        }));
        if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
        flashTimerRef.current = setTimeout(() => setFlashScheduleId(null), 2400);
    };

    // A session's blocks on screen, top to bottom (one per venue).
    const orderedBlocks = (id) => [...(eventNodeRefs.current.get(id) || [])]
        .filter((n) => n.isConnected)
        .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);

    const scrollToBlock = (node) => {
        if (node && typeof node.scrollIntoView === 'function') {
            node.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'center' });
        }
    };

    // Stepping through the venues of a session in several rooms.
    const [venueNav, setVenueNav] = useState(null); // { itemId, code, rooms: [{ id, name }], index }

    const stepVenue = (delta) => {
        if (!venueNav) return;
        const count = venueNav.rooms.length;
        const index = (venueNav.index + delta + count) % count;
        const target = venueNav.rooms[index];
        const node = orderedBlocks(venueNav.itemId).find((n) => n.dataset.roomId === target.id);
        if (!node) {
            setVenueNav(null);
            return;
        }
        scrollToBlock(node);
        setVenueNav({ ...venueNav, index });
    };

    const jumpToFirstConflict = () => jumpToItem(firstConflictItem);

    // Course search: matches a course's code or title, ignoring case and spaces
    // ("csc 301" finds CSC301), across every day or date of this timetable.
    const [searchQuery, setSearchQuery] = useState('');
    const [searchOpen, setSearchOpen] = useState(false);
    const [searchActive, setSearchActive] = useState(0);
    const searchNeedle = searchQuery.trim().toLowerCase();
    const searchMatches = useMemo(() => {
        if (!searchNeedle) return [];
        const squash = (v) => String(v || '').toLowerCase().replace(/\s+/g, '');
        const needle = squash(searchNeedle);
        const dayIndex = new Map(activeDays.map((d, i) => [d, i]));
        return allModeSchedules
            .filter((s) => squash(s.courseCode).includes(needle) || String(s.courseTitle || '').toLowerCase().includes(searchNeedle))
            .sort((a, b) =>
                String(a.courseCode).localeCompare(String(b.courseCode))
                || (mode === 'exam'
                    ? String(a.examDate || '').localeCompare(String(b.examDate || ''))
                    : (dayIndex.get(a.day) ?? 99) - (dayIndex.get(b.day) ?? 99))
                || String(a.startTime).localeCompare(String(b.startTime)));
    }, [searchNeedle, allModeSchedules, activeDays, mode]);
    const searchMatchIds = useMemo(() => new Set(searchMatches.map((s) => s.id)), [searchMatches]);
    const SEARCH_LIMIT = 50;

    const pickSearchResult = (item) => {
        setSearchOpen(false);
        jumpToItem(item);
    };

    const onSearchKeyDown = (e) => {
        const shown = Math.min(searchMatches.length, SEARCH_LIMIT);
        if (e.key === 'ArrowDown') {
            e.preventDefault();
            setSearchOpen(true);
            setSearchActive((i) => (shown ? (i + 1) % shown : 0));
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            setSearchActive((i) => (shown ? (i - 1 + shown) % shown : 0));
        } else if (e.key === 'Enter') {
            e.preventDefault();
            if (shown) pickSearchResult(searchMatches[Math.min(searchActive, shown - 1)]);
        } else if (e.key === 'Escape') {
            if (searchOpen) setSearchOpen(false);
            else setSearchQuery('');
        }
    };

    // Filtered mode schedules (respecting faculty, dept, week) but independent of day
    const filteredModeSchedules = useMemo(() => {
        const deptId = filterDept ? Number(filterDept) : null;
        return allModeSchedules.filter((s) => {
            if (filterFaculty && s.facultyId !== filterFaculty) return false;
            if (deptId !== null && s.departmentId !== deptId) return false;
            return true;
        });
    }, [allModeSchedules, filterFaculty, filterDept]);

    // Rooms to render: own-faculty rooms + any room referenced by a visible schedule item.
    // Global-scope users see everything; this trims the grid for FACULTY editors/viewers.
    const displayedRooms = useMemo(() => {
        const activeRooms = rooms.filter(isRoomActive);
        if (cbtOnly) {
            return activeRooms.filter((r) => r.name && r.name.toUpperCase().includes('CBT'));
        }
        let finalRooms = activeRooms;
        if (!hasGlobalScope(user?.role) && user?.faculty_id) {
            const referenced = new Set();
            allModeSchedules.forEach((s) => (s.roomIds || []).forEach((rid) => referenced.add(rid)));
            finalRooms = activeRooms.filter((r) => r.faculty_id === user.faculty_id || r.faculty_id === null || referenced.has(r.id));
        } else if (filterFaculty) {
            const referenced = new Set();
            filteredModeSchedules.forEach((s) => (s.roomIds || []).forEach((rid) => referenced.add(rid)));
            finalRooms = activeRooms.filter((r) => r.faculty_id === filterFaculty || r.faculty_id === null || referenced.has(r.id));
        }
        return finalRooms;
    }, [rooms, allModeSchedules, filteredModeSchedules, user?.role, user?.faculty_id, cbtOnly, filterFaculty]);

    // Schedules for ONLY the current day/date
    const daySchedules = useMemo(() => {
        if (mode === 'exam') {
            if (currentDate.startsWith('legacy:')) {
                const legacyDay = currentDate.replace('legacy:', '');
                return filteredModeSchedules.filter(s => !s.examDate && s.day === legacyDay);
            }
            return filteredModeSchedules.filter(s => s.examDate === currentDate);
        }
        return filteredModeSchedules.filter(s => s.day === currentDay);
    }, [filteredModeSchedules, currentDay, currentDate, mode]);

    // The venue stepper only shows while its session is on the day/date in view.
    const activeVenueNav = venueNav && daySchedules.some((s) => s.id === venueNav.itemId) ? venueNav : null;
    const currentVenueId = activeVenueNav ? activeVenueNav.rooms[activeVenueNav.index].id : null;

    // Other realms' sessions of this type on the current day/date. They are
    // drawn read-only and never counted as this realm's items.
    const dayExternalBookings = useMemo(() => {
        return externalBookings.filter((b) => {
            if (b.type !== mode) return false;
            return mode === 'exam' ? b.examDate === currentDate : b.day === currentDay;
        });
    }, [externalBookings, mode, currentDay, currentDate]);

    // Pre-index schedules by room ID for O(1) cell and layout lookups
    const schedulesByRoom = useMemo(() => {
        const map = new Map();
        for (let i = 0; i < daySchedules.length; i++) {
            const s = daySchedules[i];
            const rids = s.roomIds?.length ? s.roomIds : (s.roomId ? [s.roomId] : []);
            for (let j = 0; j < rids.length; j++) {
                const rid = rids[j];
                let list = map.get(rid);
                if (!list) {
                    list = [];
                    map.set(rid, list);
                }
                list.push(s);
            }
            if (s.is_online || s.isOnline) {
                let onlineList = map.get('online_virtual_room');
                if (!onlineList) {
                    onlineList = [];
                    map.set('online_virtual_room', onlineList);
                }
                onlineList.push(s);
            }
        }
        return map;
    }, [daySchedules]);

    const visibleRooms = useMemo(() => {
        const list = [...displayedRooms];
        if (schedulesByRoom.has('online_virtual_room')) {
            list.unshift({ id: 'online_virtual_room', name: '🌐 Online Classes', capacity: '—', isVirtual: true });
        }
        if (!hideEmptyRooms) return list;
        return list.filter((r) => schedulesByRoom.has(r.id));
    }, [displayedRooms, hideEmptyRooms, schedulesByRoom]);

    // Blocked slots relevant for the current day/date
    const activeBlockedSlots = useMemo(() => {
        if (!blockedSlots || blockedSlots.length === 0) return [];
        return blockedSlots.filter(slot => {
            // Check applies_to scope
            const scope = slot.applies_to || 'BOTH';
            if (mode === 'lecture' && scope === 'EXAM_ONLY') return false;
            if (mode === 'exam' && scope === 'LECTURE_ONLY') return false;

            if (slot.type === 'HOLIDAY') {
                // For exam mode with exact dates, match the date
                if (mode === 'exam' && !currentDate.startsWith('legacy:')) {
                    return slot.date === currentDate;
                }
                return false; // Holidays don't show on lecture weekly grid
            }
            if (slot.type === 'EXTRACURRICULAR') {
                if (mode === 'exam') {
                    if (currentDate.startsWith('legacy:')) {
                        return slot.day_of_week === currentDate.replace('legacy:', '');
                    }
                    // Date-based blocks (EXAM_ONLY) match exact exam date
                    if (slot.date) return slot.date === currentDate;
                    // Day-of-week blocks (BOTH) match weekday of exam date
                    if (slot.day_of_week) {
                        const examDay = parseLocalDate(currentDate).toLocaleDateString('en-US', { weekday: 'long' });
                        return slot.day_of_week === examDay;
                    }
                    return false;
                }
                return slot.day_of_week === currentDay;
            }
            return false;
        });
    }, [blockedSlots, mode, currentDay, currentDate]);

    // Pre-calculate blocked slot overlays for each hour cell once instead of 4,000+ times
    const blockedSlotsByHour = useMemo(() => {
        const map = {};
        for (const hour of hourCols) {
            const cellStart = hour * 60;
            const cellEnd = (hour + 1) * 60;
            map[hour] = activeBlockedSlots.filter(slot => {
                if (slot.type === 'HOLIDAY') return true;
                if (!slot.start_time || !slot.end_time) return true;
                const slotStart = timeToMinutes(slot.start_time.slice(0, 5));
                const slotEnd = timeToMinutes(slot.end_time.slice(0, 5));
                return slotStart < cellEnd && slotEnd > cellStart;
            }).map((slot, si) => {
                let leftPct = 0;
                let widthPct = 100;
                if (slot.type !== 'HOLIDAY' && slot.start_time && slot.end_time) {
                    const slotStart = timeToMinutes(slot.start_time.slice(0, 5));
                    const slotEnd = timeToMinutes(slot.end_time.slice(0, 5));
                    leftPct = Math.max(0, ((slotStart - cellStart) / 60) * 100);
                    widthPct = Math.min(100, ((Math.min(slotEnd, cellEnd) - Math.max(slotStart, cellStart)) / 60) * 100);
                }
                return { slot, si, leftPct, widthPct };
            });
        }
        return map;
    }, [activeBlockedSlots, hourCols]);

    const courseColorMap = useMemo(() => {
        const map = {};
        let idx = 0;
        daySchedules.forEach((s) => {
            if (!map[s.courseId]) {
                map[s.courseId] = getColor(idx++);
            }
        });
        return map;
    }, [daySchedules]);

    // Pre-compute overlapping per room for the current day only for rooms with schedules
    const overlapLayoutMap = useMemo(() => {
        const roomMap = new Map();
        for (const [roomId, roomSchedules] of schedulesByRoom.entries()) {
            if (roomSchedules && roomSchedules.length > 0) {
                roomMap.set(roomId, computeVerticalOverlapLayout(roomSchedules));
            }
        }
        return roomMap;
    }, [schedulesByRoom]);

    const modalCourses = useMemo(() => {
        let filteredCourses = courses;
        if (cbtOnly) {
            filteredCourses = filteredCourses.filter((c) => c.isCbtExam || c.is_cbt_exam);
        }
        // Restrict to courses offered in the current semester. Legacy courses with
        // no semester set are still shown so older data remains schedulable.
        if (semesterName) {
            filteredCourses = filteredCourses.filter((c) => !c.semester || c.semester === semesterName);
        }
        if (filterDept) {
            const deptId = Number(filterDept);
            filteredCourses = filteredCourses.filter((c) => c.departmentId === deptId);
        } else if (filterFaculty) {
            const deptIds = departments.filter((d) => d.facultyId === filterFaculty).map((d) => d.id);
            filteredCourses = filteredCourses.filter((c) => deptIds.includes(c.departmentId));
        }

        // Hide interfaculty courses originating from another faculty unless this faculty has enrolled in them.
        // Global-scope users (SUPER_ADMIN / SUPER_VIEWER) see everything.
        if (!hasGlobalScope(user?.role) && user?.faculty_id) {
            const facultyOfDept = new Map(departments.map((d) => [d.id, d.facultyId]));
            // Enrolled = some department in this faculty takes the course (course_enrollments).
            const isEnrolledByOwnFaculty = (courseId) =>
                (enrollmentsByCourse?.get(courseId) || []).some(
                    (e) => facultyOfDept.get(e.department_id) === user.faculty_id
                );
            filteredCourses = filteredCourses.filter((c) => {
                if (c.scope !== 'INTERFACULTY') return true;
                const isOwnFaculty = facultyOfDept.get(c.departmentId) === user.faculty_id;
                return isOwnFaculty || isEnrolledByOwnFaculty(c.id);
            });
        }

        // GS admins can only schedule university-wide courses.
        if (isGsAdmin(user?.role) && !editing) {
            filteredCourses = filteredCourses.filter((c) => c.scope === 'UNIVERSITY_WIDE');
        }

        // A course may be scheduled multiple times (e.g. several exam sittings)
        // within a faculty, so already-scheduled courses stay selectable.
        return filteredCourses;
    }, [courses, departments, enrollmentsByCourse, cbtOnly, filterFaculty, filterDept, mode, editing, user?.role, user?.faculty_id, semesterName]);

    const handleCellClick = (roomId, hour) => {
        if (readOnly) return;
        const startTime = `${hour.toString().padStart(2, '0')}:00`;
        const endTime = minutesToTime(Math.min((hour + 2) * 60, dayEndMin));
        setEditing(null);
        setModalConflicts([]);
        setModalForm({
            courseId: '',
            roomIds: roomId ? [roomId] : [''],
            day: currentDay,
            examDate: currentDate,
            startTime,
            endTime,
            isOnline: false,
        });
        setShowModal(true);
    };

    const handleEventClick = (schedule, e) => {
        e.stopPropagation();
        if (readOnly) return; // viewing historical semester - no edits
        if (!isOwnItem(schedule)) return; // taking faculty: read-only on this item
        setEditing(schedule);
        setModalConflicts([]);
        const trimSec = (t) => (typeof t === 'string' ? t.slice(0, 5) : t);
        setModalForm({
            courseId: schedule.courseId,
            roomIds: (schedule.roomIds && schedule.roomIds.length > 0)
                ? schedule.roomIds
                : (schedule.roomId ? [schedule.roomId] : ['']),
            day: schedule.day || config.lecture_days[0],
            examDate: schedule.examDate || currentDate,
            startTime: trimSec(schedule.startTime),
            endTime: trimSec(schedule.endTime),
            isOnline: schedule.isOnline || schedule.is_online || false,
        });
        setShowModal(true);
    };

    // Names of the chosen rooms, for conflict messages about the candidate itself.
    const roomNamesOf = (roomIds) =>
        (roomIds || []).map((rid) => rooms.find((r) => r.id === rid)?.name).filter(Boolean).join(', ') || undefined;

    const enrichCandidate = (formData) => {
        const c = courses.find((cc) => cc.id === formData.courseId);
        const dept = c ? departments.find((d) => d.id === c.departmentId) : null;
        const fac = dept ? faculties.find((f) => f.id === dept.facultyId) : null;
        return {
            ...formData,
            roomNames: roomNamesOf(formData.roomIds),
            type: mode,
            courseId: formData.courseId,
            courseDepartmentId: c?.departmentId ?? null,
            courseLevel: c?.level ?? null,
            courseScope: c?.scope ?? null,
            facultyId: dept?.facultyId ?? null,
            isSpecialFaculty: !!(fac?.is_special ?? fac?.isSpecial),
            is_online: formData.isOnline,
        };
    };

    const validateForm = (formData) => {
        if (!formData.courseId || (!formData.isOnline && !formData.roomIds?.some((r) => r))) return;
        const result = detectConflicts(
            enrichCandidate(formData),
            allModeSchedules,
            editing?.id || null,
            enrollmentsByCourse,
            departmentsById,
            conflictOptions,
        );
        setModalConflicts(result.conflicts);
    };

    const updateForm = (updates) => {
        const newForm = { ...modalForm, ...updates };
        setModalForm(newForm);
        validateForm(newForm);
    };

    const addRoom = () => {
        updateForm({ roomIds: [...modalForm.roomIds, ''] });
    };

    const removeRoom = (index) => {
        if (modalForm.roomIds.length <= 1) return;
        const newRoomIds = modalForm.roomIds.filter((_, i) => i !== index);
        updateForm({ roomIds: newRoomIds });
    };

    const updateRoom = (index, value) => {
        const newRoomIds = [...modalForm.roomIds];
        newRoomIds[index] = value;
        updateForm({ roomIds: newRoomIds });
    };

    const handleSave = async () => {
        const validRoomIds = modalForm.roomIds.filter((r) => r);
        if (!modalForm.courseId || (!modalForm.isOnline && validRoomIds.length === 0)) return;

        const formWithCleanRooms = { ...modalForm, roomIds: validRoomIds };

        if (config.strict && mode === 'exam' && !isAllowedExamDate(modalForm.examDate, config)) {
            addToast({ type: 'error', title: 'Date Not Allowed', message: `Exams in this programme can only be held on a ${listDays(config.exam_days)}.` });
            return;
        }

        const result = detectConflicts(
            enrichCandidate(formWithCleanRooms),
            allModeSchedules,
            editing?.id || null,
            enrollmentsByCourse,
            departmentsById,
            conflictOptions,
        );

        // A room another programme holds can't be ignored: the alerts in this
        // modal explain the clash, and one of the two sessions has to move.
        if (result.conflicts.some((c) => c.external && c.severity === 'error')) {
            setModalConflicts(result.conflicts);
            return;
        }

        const candidateCourse = courses.find((c) => c.id === modalForm.courseId);
        // Conflicts the user chose to ignore — recorded as dismissals after saving.
        let ignoredConflicts = [];
        if (result.hasConflict) {
            const errorConflicts = result.conflicts.filter((c) => c.severity === 'error');
            const ok = await confirm({
                title: 'Schedule despite conflicts?',
                message:
                    `Scheduling "${candidateCourse?.code || 'this course'}" clashes with the following. ` +
                    `You can ignore the conflict(s) and schedule anyway — they'll be recorded as ignored and can be reviewed or restored under "Manage conflicts".`,
                details: errorConflicts.map((c) => c.message),
                confirmLabel: 'Ignore & schedule',
                cancelLabel: 'Cancel',
                tone: 'primary',
            });
            if (!ok) return;
            ignoredConflicts = errorConflicts;
        } else {
            const overrides = result.conflicts.filter((c) => c.priorityOverride);
            if (overrides.length > 0) {
                const ok = await confirm({
                    title: 'Higher-priority schedule will override',
                    message:
                        `Saving "${candidateCourse?.code || 'this course'}" will create the following conflict(s) with lower-priority courses. ` +
                        `It will still be scheduled, but the affected faculty editors will be notified by email to reschedule. Continue?`,
                    details: overrides.map((c) => c.message),
                    confirmLabel: 'Schedule anyway',
                    cancelLabel: 'Cancel',
                    tone: 'primary',
                });
                if (!ok) return;
            } else if (result.hasWarning) {
                result.conflicts.filter((c) => c.severity === 'warning').forEach((c) => {
                    addToast({
                        type: 'warning',
                        title: 'Schedule Warning',
                        message: c.message,
                        duration: 6000,
                    });
                });
            }
        }

        const payload = { ...formWithCleanRooms, is_online: modalForm.isOnline, type: mode };

        let savedItemId = null;
        setIsSaving(true);
        try {
            if (editing) {
                const apiPayload = {
                    room_ids: validRoomIds,
                    day_of_week: mode === 'exam' ? null : payload.day,
                    exam_date: mode === 'exam' ? payload.examDate : null,
                    start_time: payload.startTime,
                    end_time: payload.endTime,
                    is_online: payload.is_online
                };
                await apiClient.put(`/timetable/schedule-items/${editing.id}`, apiPayload);
                dispatch({ type: ACTION_TYPES.UPDATE_SCHEDULE, payload: { id: editing.id, ...payload, isOnline: payload.is_online, is_online: payload.is_online, examDate: payload.examDate } });
                savedItemId = editing.id;
                addToast({ type: 'success', title: 'Schedule Updated', message: `${courses.find(c => c.id === modalForm.courseId)?.code || 'Course'} updated successfully.` });
            } else {
                const course = courses.find(c => c.id === modalForm.courseId);
                const dept = departments.find(d => d.id === course?.departmentId);
                const apiPayload = {
                    course_id: payload.courseId,
                    faculty_id: dept?.facultyId || faculties[0]?.id || '',
                    room_ids: validRoomIds,
                    day_of_week: mode === 'exam' ? null : payload.day,
                    exam_date: mode === 'exam' ? payload.examDate : null,
                    start_time: payload.startTime,
                    end_time: payload.endTime,
                    type: payload.type,
                    is_online: payload.is_online,
                };
                const res = await apiClient.post('/timetable/schedule-items', { ...apiPayload, semester_id: semesterId });
                dispatch({
                    type: ACTION_TYPES.ADD_SCHEDULE, payload: {
                        id: res.id,
                        courseId: parseInt(payload.courseId),
                        roomIds: (payload.roomIds || []).map(r => parseInt(r)),
                        facultyId: dept?.facultyId || faculties[0]?.id || '',
                        day: payload.day,
                        examDate: payload.examDate,
                        startTime: payload.startTime,
                        endTime: payload.endTime,
                        type: payload.type,
                        semester_id: semesterId,
                        isOnline: payload.is_online,
                        is_online: payload.is_online,
                    }
                });
                savedItemId = res.id;
                addToast({ type: 'success', title: 'Course Scheduled', message: `${courses.find(c => c.id === modalForm.courseId)?.code || 'Course'} added to timetable.` });
            }
        } catch (e) {
            console.error('Failed to sync schedule', e);
            addToast({ type: 'error', title: 'Scheduling Error', message: e.message || 'Failed to synchronize with server.', duration: 8000 });
        } finally {
            setIsSaving(false);
        }

        // Record any conflicts the user chose to ignore so they stay suppressed.
        if (savedItemId && ignoredConflicts.length > 0) {
            const reason = `Ignored while scheduling ${candidateCourse?.code || 'course'}`;
            try {
                await Promise.all(ignoredConflicts.map((c) =>
                    apiClient.post('/timetable/conflict-dismissals', {
                        conflict_type: c.type,
                        item_a_id: savedItemId,
                        item_b_id: c.relatedId ?? null,
                        reason,
                    })
                ));
                await refreshDismissals();
            } catch (e) {
                console.error('Failed to record ignored conflicts', e);
                addToast({ type: 'error', title: 'Conflicts not recorded', message: 'The schedule was saved, but the ignored conflict(s) could not be recorded. They may reappear as unresolved.' });
            }
        }
        setShowModal(false);
    };

    const handleDelete = async () => {
        if (deleteTarget) {
            try {
                await apiClient.delete(`/timetable/schedule-items/${deleteTarget.id}`);
                dispatch({ type: ACTION_TYPES.DELETE_SCHEDULE, payload: deleteTarget.id });
                addToast({ type: 'info', title: 'Schedule Removed', message: `${deleteTarget.courseCode || 'Course'} removed.` });
                setDeleteTarget(null);
            } catch (e) {
                console.error('Failed to delete schedule', e);
            }
        }
    };

    const handleDragStart = useCallback((schedule, e) => {
        setDragItem(schedule);
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', schedule.id);
    }, []);

    const handleDragEnd = useCallback(() => {
        setDragItem(null);
        setDragOverCell(null);
    }, []);

    const handleCellDragOver = useCallback((e) => {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
    }, []);

    const handleCellDragEnter = useCallback((roomId, hour) => {
        setDragOverCell(`${roomId}-${hour}`);
    }, []);

    const handleCellDragLeave = useCallback(() => {
        setDragOverCell(null);
    }, []);

    const handleDrop = useCallback(async (roomId, hour, e) => {
        e.preventDefault();
        setDragOverCell(null);
        if (!dragItem) return;

        const oldStart = timeToMinutes(dragItem.startTime);
        const oldEnd = timeToMinutes(dragItem.endTime);
        const duration = oldEnd - oldStart;

        const newStartMin = hour * 60;
        const newEndMin = newStartMin + duration;

        if (newEndMin > dayEndMin) {
            addToast({ type: 'warning', title: 'Cannot Drop', message: `The course would extend past ${formatClock(config.day_end)}.` });
            setDragItem(null);
            return;
        }

        const newStartTime = `${Math.floor(newStartMin / 60).toString().padStart(2, '0')}:${(newStartMin % 60).toString().padStart(2, '0')}`;
        const newEndTime = `${Math.floor(newEndMin / 60).toString().padStart(2, '0')}:${(newEndMin % 60).toString().padStart(2, '0')}`;

        const samePos = mode === 'exam'
            ? (currentDate === dragItem.examDate && newStartTime === dragItem.startTime && dragItem.roomIds?.includes(roomId) && dragItem.roomIds.length === 1)
            : (currentDay === dragItem.day && newStartTime === dragItem.startTime && dragItem.roomIds?.includes(roomId) && dragItem.roomIds.length === 1);
        if (samePos) {
            setDragItem(null);
            return;
        }

        const candidate = {
            courseId: dragItem.courseId,
            roomIds: [roomId],
            roomNames: rooms.find((r) => r.id === roomId)?.name,
            day: mode === 'exam' ? null : currentDay,
            examDate: mode === 'exam' ? currentDate : null,
            startTime: newStartTime,
            endTime: newEndTime,
            type: mode,
            courseDepartmentId: dragItem.courseDepartmentId ?? null,
            courseLevel: dragItem.courseLevel ?? null,
            courseScope: dragItem.courseScope ?? null,
            facultyId: dragItem.facultyId ?? null,
            isSpecialFaculty: dragItem.isSpecialFaculty ?? false,
        };

        const result = detectConflicts(candidate, allModeSchedules, dragItem.id, enrollmentsByCourse, departmentsById, conflictOptions);

        if (result.hasConflict) {
            result.conflicts.filter((c) => c.severity === 'error').forEach((c) => {
                addToast({ type: 'error', title: 'Conflict Detected', message: c.message, duration: 8000 });
            });
            setDragItem(null);
            return;
        }

        const overrides = result.conflicts.filter((c) => c.priorityOverride);
        if (overrides.length > 0) {
            const ok = await confirm({
                title: 'Higher-priority schedule will override',
                message:
                    `Moving "${dragItem.courseCode || 'this course'}" here will create the following conflict(s) with the courses below. ` +
                    `It will still be moved, but the affected faculty editors will be notified by email to reschedule. Continue?`,
                details: overrides.map((c) => c.message),
                confirmLabel: 'Move anyway',
                cancelLabel: 'Cancel',
                tone: 'primary',
            });
            if (!ok) {
                setDragItem(null);
                return;
            }
        } else if (result.hasWarning) {
            result.conflicts.filter((c) => c.severity === 'warning').forEach((c) => {
                addToast({ type: 'warning', title: 'Schedule Warning', message: c.message, duration: 6000 });
            });
        }

        try {
            const apiPayload = {
                room_ids: [roomId],
                day_of_week: mode === 'exam' ? null : currentDay,
                exam_date: mode === 'exam' ? currentDate : null,
                start_time: newStartTime,
                end_time: newEndTime
            };
            await apiClient.put(`/timetable/schedule-items/${dragItem.id}`, apiPayload);

            dispatch({
                type: ACTION_TYPES.UPDATE_SCHEDULE,
                payload: { id: dragItem.id, day: currentDay, examDate: currentDate, startTime: newStartTime, endTime: newEndTime, roomIds: [roomId] },
            });
            const moveLabel = mode === 'exam' ? formatDateLabel(currentDate, { weekday: 'short', month: 'short', day: 'numeric' }) : currentDay;
            addToast({
                type: 'success',
                title: 'Course Moved',
                message: `${dragItem.courseCode || 'Course'} moved to ${moveLabel} ${newStartTime}–${newEndTime}.`,
            });
        } catch (err) {
            console.error('Drop error', err);
            addToast({ type: 'error', title: 'Scheduling Error', message: err.message || 'Failed to synchronize movement with server.', duration: 8000 });
        }

        setDragItem(null);
    }, [dragItem, allModeSchedules, mode, dispatch, addToast, currentDay, currentDate, enrollmentsByCourse, conflictOptions, config, dayEndMin, rooms]);

    const timeOptions = realmTimeOptions(config);
    const hasExternalClash = modalConflicts.some((c) => c.external && c.severity === 'error');

    const visibleConflictCount = daySchedules.filter((s) => conflictMap.has(s.id)).length;

    const getAvailableRooms = (currentIndex) => {
        const selectedIds = modalForm.roomIds.filter((_, i) => i !== currentIndex);
        const currentId = modalForm.roomIds[currentIndex];
        let pool = rooms;
        if (cbtOnly) {
            pool = pool.filter((r) => r.name && r.name.toUpperCase().includes('CBT'));
        } else if (!hasGlobalScope(user?.role) && user?.faculty_id) {
            pool = pool.filter((r) => r.faculty_id === user.faculty_id || r.faculty_id === null);
        }
        // Inactive rooms can't be picked for a new slot, but stay visible if they're already assigned here.
        pool = pool.filter((r) => isRoomActive(r) || r.id === currentId);
        return pool.filter((r) => !selectedIds.includes(r.id));
    };

    return (
        <div className={styles.container}>
            {readOnly && readOnlyReasons.length > 0 && (
                <div data-tour="grid-readonly" style={{
                    background: 'var(--color-warning-bg)', border: '1px solid var(--color-warning-border)', borderRadius: '8px',
                    padding: '10px 16px', marginBottom: '12px', fontSize: '0.875rem',
                    color: 'var(--tone-amber)', display: 'flex', alignItems: 'flex-start', gap: '8px'
                }}>
                    <span aria-hidden>🔒</span>
                    <div>
                        <strong>Read-only view</strong>
                        {readOnlyReasons.length === 1 ? (
                            <span>: {readOnlyReasons[0]}</span>
                        ) : (
                            <ul style={{ margin: '4px 0 0 0px', padding: 0 }}>
                                {readOnlyReasons.map((r, i) => <li key={i}>{r}</li>)}
                            </ul>
                        )}
                    </div>
                </div>
            )}
            {/* Filter Bar */}
            <div className={styles.filterBar}>
                <div className={styles.filterLeft}>
                    <div className={styles.filterItem} data-tour="grid-faculty">
                        <label className={styles.filterLabel}>Faculty</label>
                        <select
                            className={styles.filterSelect}
                            value={filterFaculty}
                            onChange={(e) => { setFilterFaculty(e.target.value); setFilterDept(''); }}
                        >
                            <option value="">All Faculties</option>
                            {faculties.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
                        </select>
                    </div>
                    <div className={styles.filterItem} data-tour="grid-department">
                        <label className={styles.filterLabel}>Department</label>
                        <select
                            className={styles.filterSelect}
                            value={filterDept}
                            onChange={(e) => setFilterDept(e.target.value)}
                        >
                            <option value="">All Departments</option>
                            {filteredDepts.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                        </select>
                    </div>
                    <div className={`${styles.filterItem} ${styles.searchItem}`} data-tour="grid-search">
                        <label className={styles.filterLabel} htmlFor={`grid-search-${mode}`}>Find a course</label>
                        <div className={styles.searchBox}>
                            <svg className={styles.searchIcon} width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                <circle cx="11" cy="11" r="7" />
                                <line x1="21" y1="21" x2="16.65" y2="16.65" />
                            </svg>
                            <input
                                id={`grid-search-${mode}`}
                                type="search"
                                className={styles.searchInput}
                                placeholder="Code or title, e.g. CSC 301"
                                value={searchQuery}
                                autoComplete="off"
                                role="combobox"
                                aria-expanded={searchOpen && !!searchNeedle}
                                aria-controls={`grid-search-results-${mode}`}
                                onChange={(e) => { setSearchQuery(e.target.value); setSearchOpen(true); setSearchActive(0); }}
                                onFocus={() => setSearchOpen(true)}
                                onBlur={() => setSearchOpen(false)}
                                onKeyDown={onSearchKeyDown}
                            />
                            {searchQuery && (
                                <button
                                    type="button"
                                    className={styles.searchClear}
                                    onMouseDown={(e) => e.preventDefault()}
                                    onClick={() => { setSearchQuery(''); setSearchActive(0); }}
                                    aria-label="Clear search"
                                    title="Clear search"
                                >
                                    ×
                                </button>
                            )}
                            {searchOpen && searchNeedle && (
                                <ul className={styles.searchResults} id={`grid-search-results-${mode}`} role="listbox">
                                    {searchMatches.length === 0 && (
                                        <li className={styles.searchEmpty}>No {mode === 'lecture' ? 'lectures' : 'exams'} for &ldquo;{searchQuery.trim()}&rdquo; on this timetable.</li>
                                    )}
                                    {searchMatches.slice(0, SEARCH_LIMIT).map((s, i) => (
                                        <li
                                            key={s.id}
                                            role="option"
                                            aria-selected={i === searchActive}
                                            className={`${styles.searchResult} ${i === searchActive ? styles.searchResultActive : ''}`}
                                            onMouseDown={(e) => e.preventDefault()}
                                            onMouseEnter={() => setSearchActive(i)}
                                            onClick={() => pickSearchResult(s)}
                                        >
                                            <span className={styles.searchCode}>{s.courseCode}</span>
                                            <span className={styles.searchTitle}>{s.courseTitle && s.courseTitle !== 'NIL' ? s.courseTitle : ''}</span>
                                            <span className={styles.searchWhen}>
                                                {mode === 'exam'
                                                    ? (s.examDate ? formatDateLabel(s.examDate, { weekday: 'short', day: 'numeric', month: 'short' }) : s.day)
                                                    : s.day}
                                                {' · '}{String(s.startTime).slice(0, 5)}–{String(s.endTime).slice(0, 5)}
                                                {s.roomNames && s.roomNames !== 'NIL' ? ` · ${s.roomNames}` : ''}
                                            </span>
                                        </li>
                                    ))}
                                    {searchMatches.length > SEARCH_LIMIT && (
                                        <li className={styles.searchEmpty}>Showing {SEARCH_LIMIT} of {searchMatches.length}. Type more to narrow it down.</li>
                                    )}
                                </ul>
                            )}
                        </div>
                    </div>
                    <label data-tour="grid-hide-empty" style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '0.85rem', cursor: 'pointer', userSelect: 'none', color: 'var(--color-text-secondary)', marginLeft: '8px' }}>
                        <input
                            type="checkbox"
                            checked={hideEmptyRooms}
                            onChange={(e) => setHideEmptyRooms(e.target.checked)}
                            style={{ cursor: 'pointer' }}
                        />
                        Hide empty rooms
                    </label>
                </div>
                <div className={styles.filterRight}>
                    <span className={styles.scheduleCount} data-tour="grid-count">
                        {daySchedules.length} {mode === 'lecture' ? 'lecture' : 'exam'}{daySchedules.length !== 1 ? 's' : ''} on {mode === 'exam' ? (currentDate.startsWith('legacy:') ? currentDate.replace('legacy:', '') : formatDateLabel(currentDate, { day: 'numeric', month: 'short', year: 'numeric' })) : currentDay}
                        {visibleConflictCount > 0 && (
                            <span className={styles.conflictBadge} data-tour="grid-conflicts">
                                ⚠ {visibleConflictCount} conflict{visibleConflictCount !== 1 ? 's' : ''}
                            </span>
                        )}
                        {totalConflictCount > 0 && firstConflictItem && (
                            <button
                                type="button"
                                className="btn btn-secondary"
                                style={{ marginLeft: 8, padding: '2px 10px', fontSize: '0.78rem' }}
                                onClick={jumpToFirstConflict}
                                data-tour="grid-jump-conflict"
                                title={`Jump to ${firstConflictItem.courseCode}`}
                            >
                                Go to conflict → {firstConflictItem.courseCode}
                            </button>
                        )}
                        {canManageConflicts && (totalConflictCount > 0 || dismissals.length > 0) && (
                            <button
                                type="button"
                                className="btn btn-secondary"
                                style={{ marginLeft: 8, padding: '2px 10px', fontSize: '0.78rem' }}
                                onClick={() => setShowConflictManager(true)}
                                data-tour="grid-manage-conflicts"
                                title="Dismiss or restore conflicts"
                            >
                                Manage conflicts
                            </button>
                        )}
                    </span>
                </div>
            </div>

            {/* Day selector bar */}
            {mode === 'exam' ? (
                <div className={styles.dayBar} data-tour="grid-days">
                    {allActiveDates.length === 0 && <span style={{ color: 'var(--color-text-muted)', marginRight: '16px', fontSize: '0.9rem' }}>No exam dates scheduled yet.</span>}
                    {allActiveDates.map(date => {
                        const count = filteredModeSchedules.filter(s => s.examDate === date).length;
                        return (
                            <button
                                key={date}
                                className={`${styles.dayBtn} ${currentDate === date ? styles.dayBtnActive : ''}`}
                                onClick={() => setCurrentDate(date)}
                            >
                                {date.startsWith('legacy:') ? `⚠ ${date.replace('legacy:', '')} (no date)` : formatDateLabel(date, { weekday: 'short', month: 'short', day: 'numeric' })}
                                {count > 0 && <span className={styles.dayChip}>{count}</span>}
                            </button>
                        );
                    })}
                    {!readOnly && (
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginLeft: 'auto' }} data-tour="grid-add-date">
                            <input
                                type="date"
                                className="form-input"
                                style={{ padding: '4px 8px', width: 'auto', fontSize: '0.85rem' }}
                                id="exam-date-adder"
                            />
                            <button
                                className={`${styles.dayBtn}`}
                                style={{ whiteSpace: 'nowrap', fontWeight: 600 }}
                                onClick={() => {
                                    const input = document.getElementById('exam-date-adder');
                                    const val = input?.value;
                                    if (val && config.strict && !isAllowedExamDate(val, config)) {
                                        addToast({ type: 'warning', title: 'Date Not Allowed', message: `Exams in this programme can only be held on a ${listDays(config.exam_days)}.` });
                                        return;
                                    }
                                    if (val) {
                                        if (!allActiveDates.includes(val)) {
                                            setAddedDates(prev => [...prev, val]);
                                        }
                                        setCurrentDate(val);
                                        input.value = '';
                                    }
                                }}
                            >
                                + Add Date
                            </button>
                        </div>
                    )}
                </div>
            ) : (
                <div className={styles.dayBar} data-tour="grid-days">
                    {activeDays.map(day => {
                        const count = filteredModeSchedules.filter(s => s.day === day).length;
                        return (
                            <button
                                key={day}
                                className={`${styles.dayBtn} ${currentDay === day ? styles.dayBtnActive : ''}`}
                                onClick={() => setCurrentDay(day)}
                            >
                                {day}
                                {count > 0 && (
                                    <span className={styles.dayChip}>{count}</span>
                                )}
                            </button>
                        );
                    })}
                </div>
            )}

            {/* Grid */}
            <div className={styles.gridWrapper} id="timetable-grid" data-tour="grid">
                {/* 1 room column, then 2 columns per hour of the realm's day (UG: 8:00 to 18:00, 20 columns) */}
                <div
                    className={styles.grid}
                    style={{ '--grid-columns': `180px repeat(${hourCols.length * 2}, 1fr)` }}
                >
                    {/* Header row */}
                    <div className={styles.cornerCell} data-tour="grid-rooms">
                        <span className={styles.cornerLabel}>Room / Time</span>
                    </div>
                    {/* Time slots (only showing 8:00, 9:00, etc. but spanning 2 columns) */}
                    {hourCols.map((hour) => (
                        <div key={hour} className={styles.timeHeader} style={{ gridColumn: 'span 2' }}>
                            <span className={styles.timePrimary}>
                                {hour.toString().padStart(2, '0')}:00 - {(hour + 1).toString().padStart(2, '0')}:00
                            </span>
                        </div>
                    ))}

                    {/* Room rows */}
                    {visibleRooms.map((room) => {
                        const roomSchedules = schedulesByRoom.get(room.id) || [];
                        const layoutMap = overlapLayoutMap.get(room.id) || new Map();
                        const roomExternal = dayExternalBookings.filter((b) => b.roomIds.includes(room.id));

                        return (
                            <div key={room.id} className={styles.roomRow}>
                                {/* Room label */}
                                <div className={styles.roomLabel}>
                                    <span className={styles.roomName}>{room.isVirtual ? room.name : getRoomDisplayName(room)}</span>
                                    <span className={styles.roomCapacity}>{room.isVirtual ? 'Virtual' : `Capacity: ${room.capacity}`}</span>
                                </div>

                                {/* Hourly cells for grid lining & drop zones (spanning 2 columns each) */}
                                {hourCols.map((hour, hourIdx) => {
                                    // Positions are minutes from the realm's day_start.
                                    const cellStartMin = hourIdx * 60;
                                    const cellEndMin = cellStartMin + 60;

                                    const cellEvents = roomSchedules.length === 0 ? [] : roomSchedules.filter((s) => {
                                        const startMin = minutesFromDayStart(s.startTime, config);
                                        // Return true if it STARTS in this hour block (so we only render it once)
                                        return startMin >= cellStartMin && startMin < cellEndMin;
                                    });

                                    const isCellEmpty = roomSchedules.length === 0 || !roomSchedules.some((s) => {
                                        const startMin = minutesFromDayStart(s.startTime, config);
                                        const endMin = minutesFromDayStart(s.endTime, config);
                                        return startMin < cellEndMin && endMin > cellStartMin;
                                    });

                                    // Another realm's booking, clamped to this grid's window and
                                    // drawn once, in the hour where its visible part starts.
                                    const cellExternal = roomExternal.map((b) => ({
                                        booking: b,
                                        startMin: Math.max(0, minutesFromDayStart(b.startTime, config)),
                                        endMin: Math.min(hourCols.length * 60, minutesFromDayStart(b.endTime, config)),
                                    })).filter((e) => e.endMin > e.startMin && e.startMin >= cellStartMin && e.startMin < cellEndMin);

                                    return (
                                        <div
                                            key={`${room.id}-${hour}`}
                                            className={`${styles.cell} ${dragOverCell === `${room.id}-${hour}` ? styles.cellDragOver : ''}`}
                                            style={{ gridColumn: 'span 2' }}
                                            onClick={() => handleCellClick(room.id, hour)}
                                            onDragOver={handleCellDragOver}
                                            onDragEnter={() => handleCellDragEnter(room.id, hour)}
                                            onDragLeave={handleCellDragLeave}
                                            onDrop={(e) => handleDrop(room.id, hour, e)}
                                        >
                                            {isCellEmpty && !readOnly && !room.isVirtual && <span className={styles.cellHint} data-tour="grid-add">+ Add</span>}
                                            {!readOnly && !room.isVirtual && (
                                                <button
                                                    className={styles.quickAddBtn}
                                                    onClick={(e) => {
                                                        e.stopPropagation();
                                                        handleCellClick(room.id, hour);
                                                    }}
                                                    title="Add course here"
                                                >
                                                    +
                                                </button>
                                            )}

                                            {/* Blocked slot overlays */}
                                            {(blockedSlotsByHour[hour] || []).map(({ slot, si, leftPct, widthPct }) => (
                                                <div
                                                    key={`blocked-${slot.id}-${si}`}
                                                    data-tour="grid-blocked"
                                                    style={{
                                                        position: 'absolute',
                                                        top: 0,
                                                        left: `${leftPct}%`,
                                                        width: `${widthPct}%`,
                                                        height: '100%',
                                                        background: 'repeating-linear-gradient(45deg, rgba(239,68,68,0.10), rgba(239,68,68,0.10) 4px, rgba(239,68,68,0.05) 4px, rgba(239,68,68,0.05) 8px)',
                                                        borderTop: '2px solid rgba(239,68,68,0.35)',
                                                        borderBottom: '2px solid rgba(239,68,68,0.35)',
                                                        zIndex: 1,
                                                        pointerEvents: 'none',
                                                        display: 'flex',
                                                        alignItems: 'center',
                                                        justifyContent: 'center',
                                                    }}
                                                    title={`Blocked: ${slot.name}`}
                                                >
                                                    <span style={{ fontSize: '0.6rem', color: 'rgba(239,68,68,0.7)', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.5px' }}>
                                                        {slot.name}
                                                    </span>
                                                </div>
                                            ))}

                                            {/* Rooms held by another realm: read-only */}
                                            {cellExternal.map(({ booking, startMin, endMin }) => (
                                                <div
                                                    key={booking.id}
                                                    data-tour="grid-external"
                                                    className={styles.externalBooking}
                                                    style={{
                                                        left: `${((startMin - cellStartMin) / 60) * 100}%`,
                                                        width: `calc(${((endMin - startMin) / 60) * 100}% - 4px)`,
                                                    }}
                                                >
                                                    <span className={styles.externalLabel}>{booking.realmName} · {booking.courseCode}</span>
                                                    <span className={styles.eventRoom}>{booking.startTime}–{booking.endTime}</span>
                                                </div>
                                            ))}

                                            {/* Schedule blocks that START in this hour block */}
                                            {cellEvents.map((s) => {
                                                const startMin = minutesFromDayStart(s.startTime, config);
                                                const endMin = minutesFromDayStart(s.endTime, config);
                                                const color = courseColorMap[s.courseId] || COLORS[0];

                                                const hasConflict = conflictMap.has(s.id);
                                                const itemConflicts = conflictMap.get(s.id) || [];
                                                const hasError = itemConflicts.some((c) => c.severity === 'error');

                                                const layout = layoutMap.get(s.id) || { offset: 0, total: 1 };
                                                const rowHeight = 100 / layout.total;
                                                const topOffset = layout.offset * rowHeight;

                                                // Inside this 1-hour cell, 60 minutes = 100% of its width.
                                                const leftPct = ((startMin - cellStartMin) / 60) * 100;
                                                const widthPct = ((endMin - startMin) / 60) * 100;

                                                const isFlashing = flashScheduleId === s.id;
                                                return (
                                                    <div
                                                        key={s.id}
                                                        ref={(el) => {
                                                            // One block per venue: a session in several rooms has several.
                                                            if (!el) return;
                                                            const nodes = eventNodeRefs.current.get(s.id) || new Set();
                                                            nodes.add(el);
                                                            eventNodeRefs.current.set(s.id, nodes);
                                                            return () => {
                                                                nodes.delete(el);
                                                                if (nodes.size === 0 && eventNodeRefs.current.get(s.id) === nodes) {
                                                                    eventNodeRefs.current.delete(s.id);
                                                                }
                                                            };
                                                        }}
                                                        data-room-id={room.id}
                                                        data-room-name={room.name}
                                                        className={`${styles.event} ${hasError ? styles.eventConflict : ''} ${dragItem?.id === s.id ? styles.eventDragging : ''} ${searchNeedle ? (searchMatchIds.has(s.id) ? styles.eventSearchMatch : styles.eventSearchDim) : ''} ${activeVenueNav?.itemId === s.id && String(room.id) === currentVenueId ? styles.eventVenueCurrent : ''}`}
                                                        data-tour={hasError ? 'grid-event-conflict' : 'grid-event'}
                                                        style={{
                                                            top: `calc(${topOffset}% + 4px)`,
                                                            height: `calc(${rowHeight}% - 8px)`,
                                                            left: `${leftPct}%`,
                                                            width: `calc(${widthPct}% - 4px)`,
                                                            background: hasError ? 'rgba(239, 68, 68, 0.15)' : color.bg,
                                                            borderLeftColor: hasError ? '#ef4444' : color.border,
                                                            outline: isFlashing ? '3px solid #f59e0b' : undefined,
                                                            boxShadow: isFlashing ? '0 0 0 4px rgba(245, 158, 11, 0.35)' : undefined,
                                                            transition: 'outline 0.2s, box-shadow 0.2s',
                                                            zIndex: isFlashing ? 5 : undefined,
                                                        }}
                                                        draggable={!readOnly && isOwnItem(s) && !room.isVirtual}
                                                        onDragStart={(e) => handleDragStart(s, e)}
                                                        onDragEnd={handleDragEnd}
                                                        onClick={(e) => handleEventClick(s, e)}
                                                        title={hasConflict ? (itemConflicts.length <= 5 ? itemConflicts.map((c) => c.message).join('\n') : itemConflicts.slice(0, 5).map((c) => c.message).join('\n') + `\n...and ${itemConflicts.length - 5} more conflict(s)`) : `${s.courseCode} - ${s.roomNames || (s.is_online || s.isOnline ? 'Online' : '')}${!isOwnItem(s) ? ' (read-only — owned by another faculty)' : ''}`}
                                                    >
                                                        <span className={styles.eventCode} style={{ color: hasError ? 'var(--color-danger)' : color.text }}>
                                                            {hasError && '⚠ '}{s.courseCode}
                                                        </span>
                                                        <span className={styles.eventRoom}>{s.startTime}–{s.endTime}</span>
                                                    </div>
                                                );
                                            })}
                                        </div>
                                    );
                                })}
                            </div>
                        );
                    })}
                </div>
            </div>

            {/* Schedule Modal */}
            {showModal && (
                <div className="modal-overlay" onClick={() => setShowModal(false)}>
                    <div className="modal" onClick={(e) => e.stopPropagation()}>
                        <div className="modal-header">
                            <h3>{editing ? 'Edit Schedule' : 'Schedule Course'}</h3>
                            <button className="modal-close" onClick={() => setShowModal(false)}>✕</button>
                        </div>
                        <div className="modal-body">
                            {modalConflicts.length > 0 && (
                                <div className={styles.conflictAlerts}>
                                    {modalConflicts.map((c, i) => (
                                        <div key={i} className={`${styles.conflictAlert} ${styles[`alert_${c.severity}`]}`}>
                                            <span className={styles.alertIcon}>
                                                {c.severity === 'error' ? '✕' : '⚠'}
                                            </span>
                                            <span className={styles.alertText}>{c.message}</span>
                                        </div>
                                    ))}
                                </div>
                            )}

                            <div className="form-group">
                                <label className="form-label">Course</label>
                                <SearchableSelect
                                    options={modalCourses.map(c => ({ value: c.id, label: `${c.code} - ${c.title}` }))}
                                    value={modalForm.courseId}
                                    onChange={(val) => updateForm({ courseId: val })}
                                    placeholder="Select a course..."
                                />
                            </div>

                            <div className="form-group" style={{ display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '16px' }}>
                                <label className={styles.switch}>
                                    <input
                                        type="checkbox"
                                        checked={modalForm.isOnline}
                                        onChange={(e) => {
                                            updateForm({ isOnline: e.target.checked, roomIds: e.target.checked ? [] : [''] });
                                        }}
                                    />
                                    <span className={`${styles.slider} ${styles.round}`}></span>
                                </label>
                                <label style={{ margin: 0, fontWeight: 'bold' }}>🌐 Fully Online Class</label>
                            </div>

                            {!modalForm.isOnline && (
                                <div className="form-group">
                                    <label className="form-label">Room{modalForm.roomIds.length > 1 ? 's' : ''}</label>
                                <div className={styles.locationList}>
                                    {modalForm.roomIds.map((rid, idx) => (
                                        <div key={idx} className={styles.locationRow}>
                                            <SearchableSelect
                                                options={getAvailableRooms(idx).map(r => ({ value: r.id, label: `${getRoomDisplayName(r)} (Cap: ${r.capacity})` }))}
                                                value={rid}
                                                onChange={(val) => updateRoom(idx, val)}
                                                placeholder="Select a room..."
                                            />
                                            {modalForm.roomIds.length > 1 && (
                                                <button
                                                    type="button"
                                                    className={styles.removeLocationBtn}
                                                    onClick={() => removeRoom(idx)}
                                                    title="Remove this room"
                                                >
                                                    ✕
                                                </button>
                                            )}
                                        </div>
                                    ))}
                                    <button
                                        type="button"
                                        className={styles.addLocationBtn}
                                        onClick={addRoom}
                                    >
                                        + Add Another Location
                                    </button>
                                </div>
                            </div>
                            )}

                            {mode === 'exam' ? (
                                <div className="form-group">
                                    <label className="form-label">Exam Date</label>
                                    <input
                                        type="date"
                                        className="form-input"
                                        value={modalForm.examDate}
                                        onChange={(e) => updateForm({ examDate: e.target.value })}
                                    />
                                </div>
                            ) : (
                                <div className="form-group">
                                    <label className="form-label">Day</label>
                                    <select
                                        className="form-select form-input"
                                        value={modalForm.day}
                                        onChange={(e) => updateForm({ day: e.target.value })}
                                    >
                                        {activeDays.map((d) => <option key={d} value={d}>{d}</option>)}
                                    </select>
                                </div>
                            )}

                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '16px' }}>
                                <div className="form-group">
                                    <label className="form-label">Start Time</label>
                                    <select
                                        className="form-select form-input"
                                        value={modalForm.startTime}
                                        onChange={(e) => updateForm({ startTime: e.target.value })}
                                    >
                                        {timeOptions.map((t) => <option key={t} value={t}>{t}</option>)}
                                    </select>
                                </div>
                                <div className="form-group">
                                    <label className="form-label">End Time</label>
                                    <select
                                        className="form-select form-input"
                                        value={modalForm.endTime}
                                        onChange={(e) => updateForm({ endTime: e.target.value })}
                                    >
                                        {timeOptions.map((t) => <option key={t} value={t}>{t}</option>)}
                                    </select>
                                </div>
                            </div>
                        </div>
                        <div className="modal-footer">
                            {editing && (
                                <button
                                    className="btn btn-danger"
                                    style={{ marginRight: 'auto' }}
                                    onClick={() => { setShowModal(false); setDeleteTarget(editing); }}
                                    disabled={isSaving}
                                >
                                    Delete
                                </button>
                            )}
                            <button className="btn btn-secondary" onClick={() => setShowModal(false)} disabled={isSaving}>Cancel</button>
                            <button
                                className="btn btn-primary"
                                onClick={handleSave}
                                disabled={!modalForm.courseId || (!modalForm.isOnline && !modalForm.roomIds.some((r) => r)) || isSaving || hasExternalClash}
                                title={hasExternalClash ? 'This room is held by another programme at that time' : undefined}
                            >
                                {isSaving ? 'Saving...' : (editing ? 'Save Changes' : 'Add to Timetable')}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* Delete Confirmation */}
            {deleteTarget && (
                <div className="modal-overlay" onClick={() => setDeleteTarget(null)}>
                    <div className="modal" onClick={(e) => e.stopPropagation()}>
                        <div className="modal-header">
                            <h3>Remove Schedule</h3>
                            <button className="modal-close" onClick={() => setDeleteTarget(null)}>✕</button>
                        </div>
                        <div className="modal-body">
                            <p style={{ color: 'var(--color-text-secondary)', lineHeight: 1.6 }}>
                                Remove <strong style={{ color: 'var(--color-text)' }}>{deleteTarget.courseCode}</strong> from{' '}
                                <strong style={{ color: 'var(--color-text)' }}>{deleteTarget.day} {deleteTarget.startTime}–{deleteTarget.endTime}</strong>?
                            </p>
                        </div>
                        <div className="modal-footer">
                            <button className="btn btn-secondary" onClick={() => setDeleteTarget(null)}>Cancel</button>
                            <button className="btn btn-danger" onClick={handleDelete}>Remove</button>
                        </div>
                    </div>
                </div>
            )}

            {activeVenueNav && (
                <div className={styles.venueNav} role="group" aria-label={`Venues for ${activeVenueNav.code}`}>
                    <span className={styles.venueNavText}>
                        <strong>{activeVenueNav.code}</strong>
                        {' · '}Venue {activeVenueNav.index + 1} of {activeVenueNav.rooms.length}
                        {': '}<span className={styles.venueNavRoom}>{activeVenueNav.rooms[activeVenueNav.index].name}</span>
                    </span>
                    <button type="button" className={styles.venueNavBtn} onClick={() => stepVenue(-1)} title="Previous venue">‹ Prev</button>
                    <button type="button" className={styles.venueNavBtn} onClick={() => stepVenue(1)} title="Next venue">Next ›</button>
                    <button type="button" className={styles.venueNavClose} onClick={() => setVenueNav(null)} aria-label="Close" title="Close">×</button>
                </div>
            )}

            {showConflictManager && (
                <ConflictManager
                    mode={mode}
                    conflictMap={conflictMap}
                    schedules={allModeSchedules}
                    departments={departments}
                    dismissals={dismissals}
                    onClose={() => setShowConflictManager(false)}
                    onChanged={refreshDismissals}
                />
            )}
        </div>
    );
}
