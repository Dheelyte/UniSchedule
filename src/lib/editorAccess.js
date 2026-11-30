// A Faculty Editor handing their editor access to a Faculty Timetable Officer
// (FTO) of their faculty, and taking it back. The rules live in the backend
// (backend/modules/editor_access); these helpers decide what to show.
import { ROLE_LABELS } from './roles.js';

// The answer GET /editor-access gives someone with nothing to do here.
export const NO_EDITOR_ACCESS = { can_grant: false, granted: null, received: null, candidates: [] };

// Roles that can take part in a handover, so are worth asking about it: a
// Faculty Editor (original or holding the access) and an editor who handed it
// over (a Faculty Viewer meanwhile).
export const hasEditorAccessControls = (user) =>
	!!user && !user.impersonating && (user.role === 'FACULTY_EDITOR' || user.role === 'FACULTY_VIEWER');

// Only an FTO may be given editor access (or have it redirected to them).
// Faculty Viewers and Heads of Department (HOD) never receive it; the backend
// refuses them too.
export const canReceiveEditorAccess = (role) => role === 'FTO';

// Super admins and Faculty Editors manage staff. An editor who handed their
// access over is a Faculty Viewer meanwhile, but still opens the page to
// retract or redirect it, and to invite staff.
export const canOpenStaffPage = (role, editorAccess) =>
	role === 'SUPER_ADMIN' || role === 'FACULTY_EDITOR' || (role === 'FACULTY_VIEWER' && !!editorAccess?.granted);

// Inviting a faculty's staff (DEOs and FTOs) stays with its original editor,
// even while their access is handed over. Whoever holds access given to them
// by someone else can't invite anyone.
export const isFacultyOnboarder = (role, editorAccess) =>
	(role === 'FACULTY_EDITOR' && !editorAccess?.received) || (role === 'FACULTY_VIEWER' && !!editorAccess?.granted);

export const canInviteStaff = (role, editorAccess) => role === 'SUPER_ADMIN' || isFacultyOnboarder(role, editorAccess);

// The roles a faculty's original editor may invite, always to their own faculty.
export const FACULTY_INVITABLE_ROLES = ['DEO', 'FTO'];

// The role a holder goes back to when the access leaves them: FTO, or Faculty
// Viewer for a handover made before only FTOs could receive one.
export const holderReturnsTo = (handover) => ROLE_LABELS[handover?.holder_returns_to] || ROLE_LABELS.FTO;

// The warning shown before an editor gives their access away.
export const grantConfirmation = (email, facultyName) => ({
	title: `Grant Faculty Editor access to ${email}?`,
	message: 'Are you sure you want to grant this person the access of faculty editor?',
	details: [
		`${email} will become a Faculty Editor${facultyName ? ` for ${facultyName}` : ''} and can do everything a Faculty Editor can, except invite staff: that stays with you.`,
		'This takes away your own editing rights: you become a Faculty Viewer until you retract it.',
		'You can retract it at any time from the Staff page or your profile menu, either back to yourself or to another Faculty Timetable Officer (FTO).',
	],
	confirmLabel: 'Yes, grant access',
	cancelLabel: 'Cancel',
	tone: 'danger',
});

// Taking the access back: to yourself (toEmail null) or to another FTO.
export const retractConfirmation = (handover, toEmail = null) => {
	const holderEmail = handover.holder.email;
	const backTo = holderReturnsTo(handover);
	return toEmail
		? {
				title: `Give your editor access to ${toEmail}?`,
				message: `${holderEmail} goes back to ${backTo} and ${toEmail} becomes Faculty Editor. You stay a Faculty Viewer and can still retract it later.`,
				confirmLabel: `Give it to ${toEmail}`,
				tone: 'primary',
			}
		: {
				title: 'Take back your editor access?',
				message: `${holderEmail} goes back to ${backTo} and you become Faculty Editor again.`,
				confirmLabel: 'Take it back',
				tone: 'primary',
			};
};

// A super admin undoing someone's handover.
export const reverseConfirmation = (handover) => ({
	title: 'Reverse this handover?',
	message: `${handover.granted_by.email} becomes Faculty Editor of ${handover.faculty_name} again and ${handover.holder.email} goes back to ${holderReturnsTo(handover)}. Both are told by email.`,
	confirmLabel: 'Reverse handover',
	tone: 'danger',
});
