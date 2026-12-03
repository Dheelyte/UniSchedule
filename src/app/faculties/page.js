'use client';

import { useState, useEffect, Fragment } from 'react';
import { useApp, ACTION_TYPES } from '@/context/AppContext';
import { apiClient } from '@/lib/apiClient';
import { useToast } from '@/components/Toast/Toast';
import { useAuth } from '@/context/AuthContext';
import { FacultiesSkeleton } from '@/components/Skeleton/Skeleton';
import { isViewerRole, isGsAdmin } from '@/lib/roles';
import styles from './faculties.module.css';

export default function FacultiesPage() {
    const { state, dispatch, getDepartmentsWithFaculty } = useApp();
    const { faculties } = state;
    const { addToast } = useToast();
    const { user } = useAuth();
    const role = user?.role;

    // Modal state
    const [showFacultyModal, setShowFacultyModal] = useState(false);
    const [showDeptModal, setShowDeptModal] = useState(false);
    const [editingFaculty, setEditingFaculty] = useState(null);
    const [editingDept, setEditingDept] = useState(null);

    // Form state
    const [facultyName, setFacultyName] = useState('');
    const [facultySpecial, setFacultySpecial] = useState(false);
    const [loading, setLoading] = useState(true);

    useEffect(() => {
        let mounted = true;
        async function loadFaculties() {
            try {
                const [faculties, departments] = await Promise.all([
                    apiClient.get('/timetable/faculties').catch(() => []),
                    apiClient.get('/timetable/departments').catch(() => [])
                ]);
                if (mounted) {
                    dispatch({
                        type: ACTION_TYPES.INIT_STATE,
                        payload: {
                            faculties: faculties || [],
                            departments: (departments || []).map(d => ({ ...d, facultyId: d.faculty_id }))
                        }
                    });
                    setLoading(false);
                }
            } catch (e) {
                console.error('Failed to JIT load faculties', e);
            }
        }
        loadFaculties();
        return () => { mounted = false; };
    }, [dispatch]);
    const [deptName, setDeptName] = useState('');
    const [deptFacultyId, setDeptFacultyId] = useState('');
    const [isFacultyContext, setIsFacultyContext] = useState(false);

    // Delete confirmation
    const [deleteConfirm, setDeleteConfirm] = useState(null);

    // Expanded faculties set (to show departments inline)
    const [expandedFaculties, setExpandedFaculties] = useState(new Set());

    const toggleFacultyExpand = (id) => {
        setExpandedFaculties((prev) => {
            const isOpen = prev.has(id);
            if (isOpen) return new Set(); // close all
            return new Set([id]); // open only this one (accordion behavior)
        });
    };

    // ---- Faculty CRUD ----
    const openAddFaculty = () => {
        setEditingFaculty(null);
        setFacultyName('');
        setFacultySpecial(false);
        setShowFacultyModal(true);
    };

    const openEditFaculty = (fac) => {
        setEditingFaculty(fac);
        setFacultyName(fac.name);
        setFacultySpecial(!!(fac.is_special ?? fac.isSpecial));
        setShowFacultyModal(true);
    };

    const handleSaveFaculty = async () => {
        if (!facultyName.trim()) return;
        try {
            if (editingFaculty) {
                await apiClient.put(`/timetable/faculties/${editingFaculty.id}`, { name: facultyName.trim(), is_special: facultySpecial });
                dispatch({ type: ACTION_TYPES.UPDATE_FACULTY, payload: { id: editingFaculty.id, name: facultyName.trim(), is_special: facultySpecial } });
            } else {
                const words = facultyName.trim().split(/\s+/).filter(w => w.toLowerCase() !== 'of');
                const acronym = words.map(w => w[0]).join('').toUpperCase() || 'FAC';
                const uniqueId = `${acronym}-${Math.floor(Math.random() * 10000)}`;
                const req = { id: uniqueId, name: facultyName.trim(), is_special: facultySpecial };
                const res = await apiClient.post('/timetable/faculties', req);
                dispatch({ type: ACTION_TYPES.ADD_FACULTY, payload: res });
            }
        } catch (e) { console.error(e); }
        setShowFacultyModal(false);
    };

    const handleDeleteFaculty = async (id) => {
        try {
            await apiClient.delete(`/timetable/faculties/${id}`);
            dispatch({ type: ACTION_TYPES.DELETE_FACULTY, payload: id });
            setDeleteConfirm(null);
            addToast({ type: 'success', title: 'Faculty Deleted', message: 'The faculty was successfully deleted.' });
        } catch (e) {
            console.error(e);
            addToast({ type: 'error', title: 'Deletion Failed', message: e.message || 'An error occurred while deleting the faculty.' });
        }
    };

    // ---- Department CRUD ----
    const openAddDept = (facId = null) => {
        setEditingDept(null);
        setDeptName('');
        const validFacId = typeof facId === 'string' ? facId : null;
        if (validFacId) {
            setDeptFacultyId(validFacId);
            setIsFacultyContext(true);
        } else {
            setDeptFacultyId(faculties[0]?.id || '');
            setIsFacultyContext(false);
        }
        setShowDeptModal(true);
    };

    const openEditDept = (dept) => {
        setEditingDept(dept);
        setDeptName(dept.name);
        setDeptFacultyId(dept.facultyId);
        setIsFacultyContext(true);
        setShowDeptModal(true);
    };

    const handleSaveDept = async () => {
        if (!deptName.trim() || !deptFacultyId) return;
        try {
            if (editingDept) {
                await apiClient.put(`/timetable/departments/${editingDept.id}`, { name: deptName.trim(), faculty_id: deptFacultyId });
                dispatch({ type: ACTION_TYPES.UPDATE_DEPARTMENT, payload: { id: editingDept.id, name: deptName.trim(), facultyId: deptFacultyId } });
            } else {
                const res = await apiClient.post('/timetable/departments', { name: deptName.trim(), faculty_id: deptFacultyId });
                dispatch({ type: ACTION_TYPES.ADD_DEPARTMENT, payload: { id: res.id, name: res.name, facultyId: res.faculty_id } });
            }
        } catch (e) { console.error('Failed to create department', e); }
        setShowDeptModal(false);
    };

    const handleDeleteDept = async (id) => {
        try {
            await apiClient.delete(`/timetable/departments/${id}`);
            dispatch({ type: ACTION_TYPES.DELETE_DEPARTMENT, payload: id });
            setDeleteConfirm(null);
            addToast({ type: 'success', title: 'Department Deleted', message: 'The department was successfully deleted.' });
        } catch (e) {
            console.error(e);
            addToast({ type: 'error', title: 'Deletion Failed', message: e.message || 'An error occurred while deleting the department.' });
        }
    };

    // Count departments per faculty
    const deptCount = (facId) => state.departments.filter((d) => d.facultyId === facId).length;

    const isSpecialFac = (f) => !!(f.is_special ?? f.isSpecial);
    const specialCount = faculties.filter(isSpecialFac).length;
    const regularCount = faculties.length - specialCount;

    if (loading) return <FacultiesSkeleton />;

    return (
        <div className={styles.page}>
            {/* Header */}
            <div className={styles.pageHeader}>
                <div />
                <div className={styles.headerActions}>
                    {!isViewerRole(role) && !isGsAdmin(role) && (
                        <button className="btn btn-secondary" onClick={() => openAddDept()} data-tour="fac-add-dept">
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" /></svg>
                            Add Department
                        </button>
                    )}
                    {role === 'SUPER_ADMIN' && (
                        <button className="btn btn-primary" onClick={openAddFaculty} data-tour="fac-add-faculty">
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" /></svg>
                            Add Faculty
                        </button>
                    )}
                </div>
            </div>

            {/* Stats Bar - SUPER_ADMIN only */}
            {role === 'SUPER_ADMIN' && (
                <div className={styles.statsBar} data-tour="fac-stats">
                    <div className={styles.stat}>
                        <span className={styles.statValue}>{regularCount}</span>
                        <span className={styles.statLabel}>Faculties</span>
                    </div>
                    <div className={styles.stat}>
                        <span className={styles.statValue}>{specialCount}</span>
                        <span className={styles.statLabel}>Special Groupings</span>
                    </div>
                    <div className={styles.stat}>
                        <span className={styles.statValue}>{getDepartmentsWithFaculty.length}</span>
                        <span className={styles.statLabel}>Departments</span>
                    </div>
                </div>
            )}

            {/* Faculties Table (click faculty to expand departments) */}
            <div className={styles.section}>
                <h3 className={styles.sectionTitle}>Faculties</h3>
                <div className="table-container" data-tour="fac-table">
                    <table className="data-table">
                        <thead>
                            <tr>
                                <th>Faculty Name</th>
                                <th>Departments</th>
                                <th style={{ width: 140 }}>Actions</th>
                            </tr>
                        </thead>
                        <tbody>
                            {faculties.map((fac) => (
                                <Fragment key={fac.id}>
                                    <tr key={fac.id}>
                                        <td
                                            onClick={() => toggleFacultyExpand(fac.id)}
                                            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleFacultyExpand(fac.id); } }}
                                            tabIndex={0}
                                            role="button"
                                            aria-expanded={expandedFaculties.has(fac.id)}
                                            aria-controls={`depts-${fac.id}`}
                                            style={{ fontWeight: 500, color: 'var(--color-text)', display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}
                                        >
                                            <button data-tour="fac-expand" className={styles.expandBtn} onClick={(e) => { e.stopPropagation(); toggleFacultyExpand(fac.id); }} aria-expanded={expandedFaculties.has(fac.id)} title="Toggle departments" style={{ background: 'transparent', border: 'none', padding: 4 }}>
                                                {expandedFaculties.has(fac.id) ? (
                                                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="6 9 12 15 18 9" /></svg>
                                                ) : (
                                                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="6 15 12 9 18 15" /></svg>
                                                )}
                                            </button>
                                            <span>{fac.name}</span>
                                            {isSpecialFac(fac) && (
                                                <span className={styles.specialTag} title="Exempt from timetable conflict detection" data-tour="fac-special">Special</span>
                                            )}
                                        </td>
                                        <td>
                                            <span className="badge badge-primary">{deptCount(fac.id)} dept{deptCount(fac.id) !== 1 ? 's' : ''}</span>
                                        </td>
                                        <td>
                                            {role === 'SUPER_ADMIN' ? (
                                                <div className={styles.actions} data-tour="fac-row-actions">
                                                    <button className={styles.actionBtn} onClick={() => openEditFaculty(fac)} title="Edit">
                                                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" /><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" /></svg>
                                                    </button>
                                                    <button className={`${styles.actionBtn} ${styles.deleteBtn}`} onClick={() => setDeleteConfirm({ type: 'faculty', id: fac.id, name: fac.name })} title="Delete">
                                                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="3 6 5 6 21 6" /><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" /></svg>
                                                    </button>
                                                </div>
                                            ) : (
                                                <span style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)' }}>Read Only</span>
                                            )}
                                        </td>
                                    </tr>

                                    {expandedFaculties.has(fac.id) && (
                                        <tr key={`${fac.id}-depts`} id={`depts-${fac.id}`} className={styles.deptRow}>
                                            <td colSpan={3} style={{ padding: 0 }}>
                                                <div className={styles.deptList}>
                                                    <div className={styles.deptHeader}>
                                                        <strong>Departments</strong>
                                                        {!isViewerRole(role) && !isGsAdmin(role) && (
                                                            <button className="btn btn-secondary" onClick={() => openAddDept(fac.id)} style={{ marginLeft: 'auto' }}>Add Department</button>
                                                        )}
                                                    </div>
                                                    <div className={styles.deptItems}>
                                                        {state.departments.filter(d => d.facultyId === fac.id).map((dept) => (
                                                            <div key={dept.id} className={styles.deptItem}>
                                                                <div className={styles.deptName}>{dept.name}</div>
                                                                <div className={styles.actions}>
                                                                    {!isViewerRole(role) && !isGsAdmin(role) ? (
                                                                        <>
                                                                            <button className={styles.actionBtn} onClick={() => openEditDept(dept)} title="Edit">
                                                                                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" /><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" /></svg>
                                                                            </button>
                                                                            <button className={`${styles.actionBtn} ${styles.deleteBtn}`} onClick={() => setDeleteConfirm({ type: 'dept', id: dept.id, name: dept.name })} title="Delete">
                                                                                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="3 6 5 6 21 6" /><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" /></svg>
                                                                            </button>
                                                                        </>
                                                                    ) : (
                                                                        <span style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)' }}>Read Only</span>
                                                                    )}
                                                                </div>
                                                            </div>
                                                        ))}
                                                        {state.departments.filter(d => d.facultyId === fac.id).length === 0 && (
                                                            <div className={styles.emptyDept}>No departments.</div>
                                                        )}
                                                    </div>
                                                </div>
                                            </td>
                                        </tr>
                                    )}
                                </Fragment>
                            ))}
                            {faculties.length === 0 && (
                                <tr><td colSpan={3} className={styles.empty}>No faculties added yet.</td></tr>
                            )}
                        </tbody>
                    </table>
                </div>
            </div>

            {/* Departments are shown inline under each faculty when expanded */}

            {/* Faculty Modal */}
            {showFacultyModal && (
                <div className="modal-overlay" onClick={() => setShowFacultyModal(false)}>
                    <div className="modal" onClick={(e) => e.stopPropagation()}>
                        <div className="modal-header">
                            <h3>{editingFaculty ? 'Edit Faculty' : 'Add Faculty'}</h3>
                            <button className="modal-close" onClick={() => setShowFacultyModal(false)}>✕</button>
                        </div>
                        <div className="modal-body">
                            <div className="form-group">
                                <label className="form-label">Faculty Name</label>
                                <input className="form-input" value={facultyName} onChange={(e) => setFacultyName(e.target.value)} placeholder="e.g. Faculty of Science" autoFocus />
                            </div>
                            <div className="form-group">
                                <label className={styles.toggleRow}>
                                    <span className={styles.toggleText}>
                                        <span className="form-label" style={{ marginBottom: 2 }}>Special grouping</span>
                                        <span className={styles.toggleHint}>Courses in this faculty are exempt from timetable conflict detection</span>
                                    </span>
                                    <input
                                        type="checkbox"
                                        className={styles.toggleInput}
                                        checked={facultySpecial}
                                        onChange={(e) => setFacultySpecial(e.target.checked)}
                                    />
                                    <span className={styles.toggleSwitch} aria-hidden="true" />
                                </label>
                            </div>
                        </div>
                        <div className="modal-footer">
                            <button className="btn btn-secondary" onClick={() => setShowFacultyModal(false)}>Cancel</button>
                            <button className="btn btn-primary" onClick={handleSaveFaculty} disabled={!facultyName.trim()}>
                                {editingFaculty ? 'Save Changes' : 'Add Faculty'}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* Department Modal */}
            {showDeptModal && (
                <div className="modal-overlay" onClick={() => setShowDeptModal(false)}>
                    <div className="modal" onClick={(e) => e.stopPropagation()}>
                        <div className="modal-header">
                            <h3>{editingDept ? 'Edit Department' : 'Add Department'}</h3>
                            <button className="modal-close" onClick={() => setShowDeptModal(false)}>✕</button>
                        </div>
                        <div className="modal-body">
                            <div className="form-group">
                                <label className="form-label">Department Name</label>
                                <input className="form-input" value={deptName} onChange={(e) => setDeptName(e.target.value)} placeholder="e.g. Computer Science" autoFocus />
                            </div>
                            {isFacultyContext ? (
                                <div className="form-group">
                                    <label className="form-label">Faculty</label>
                                    <input
                                        className="form-input"
                                        value={faculties.find((f) => f.id === deptFacultyId)?.name || ''}
                                        disabled
                                        style={{ background: 'var(--color-bg-secondary)', opacity: 0.85, cursor: 'not-allowed' }}
                                    />
                                </div>
                            ) : (
                                <div className="form-group">
                                    <label className="form-label">Parent Faculty</label>
                                    <select className="form-select form-input" value={deptFacultyId} onChange={(e) => setDeptFacultyId(e.target.value)}>
                                        {faculties.map((f) => (
                                            <option key={f.id} value={f.id}>{f.name}</option>
                                        ))}
                                    </select>
                                </div>
                            )}
                        </div>
                        <div className="modal-footer">
                            <button className="btn btn-secondary" onClick={() => setShowDeptModal(false)}>Cancel</button>
                            <button className="btn btn-primary" onClick={handleSaveDept} disabled={!deptName.trim() || !deptFacultyId}>
                                {editingDept ? 'Save Changes' : 'Add Department'}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* Delete Confirmation */}
            {deleteConfirm && (
                <div className="modal-overlay" onClick={() => setDeleteConfirm(null)}>
                    <div className="modal" onClick={(e) => e.stopPropagation()}>
                        <div className="modal-header">
                            <h3>Confirm Delete</h3>
                            <button className="modal-close" onClick={() => setDeleteConfirm(null)}>✕</button>
                        </div>
                        <div className="modal-body">
                            <p style={{ color: 'var(--color-text-secondary)', lineHeight: 1.6 }}>
                                Are you sure you want to delete <strong style={{ color: 'var(--color-text)' }}>{deleteConfirm.name}</strong>?
                                {deleteConfirm.type === 'faculty' && (
                                    <><br /><span style={{ color: 'var(--color-danger)', fontSize: '0.85rem' }}>⚠ This will also remove all departments, courses, and schedules under this faculty.</span></>
                                )}
                                {deleteConfirm.type === 'dept' && (
                                    <><br /><span style={{ color: 'var(--color-danger)', fontSize: '0.85rem' }}>⚠ This will also remove all courses and schedules in this department.</span></>
                                )}
                            </p>
                        </div>
                        <div className="modal-footer">
                            <button className="btn btn-secondary" onClick={() => setDeleteConfirm(null)}>Cancel</button>
                            <button className="btn btn-danger" onClick={() => deleteConfirm.type === 'faculty' ? handleDeleteFaculty(deleteConfirm.id) : handleDeleteDept(deleteConfirm.id)}>
                                Delete
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}
