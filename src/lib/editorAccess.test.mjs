import { test } from "node:test";
import assert from "node:assert/strict";
import {
	FACULTY_INVITABLE_ROLES,
	NO_EDITOR_ACCESS,
	canInviteStaff,
	canOpenStaffPage,
	canReceiveEditorAccess,
	grantConfirmation,
	hasEditorAccessControls,
	holderReturnsTo,
	isFacultyOnboarder,
	retractConfirmation,
	reverseConfirmation,
} from "./editorAccess.js";

const handover = {
	id: 1,
	faculty_name: "Faculty of Engineering",
	granted_by: { email: "a@x" },
	holder: { email: "b@x" },
	holder_returns_to: "FTO",
};
const handedOver = { ...NO_EDITOR_ACCESS, granted: handover };
const holding = { ...NO_EDITOR_ACCESS, received: handover };
// A handover made to a Faculty Viewer before only FTOs could receive one.
const oldHandover = { ...handover, holder_returns_to: "FACULTY_VIEWER" };

test("only a Faculty Timetable Officer can receive editor access", () => {
	assert.equal(canReceiveEditorAccess("FTO"), true);
	assert.equal(canReceiveEditorAccess("FACULTY_VIEWER"), false);
	assert.equal(canReceiveEditorAccess("HOD"), false);
	assert.equal(canReceiveEditorAccess("FACULTY_EDITOR"), false);
	assert.equal(canReceiveEditorAccess("DEO"), false);
});

test("an HOD or an FTO without editor access has no editor access controls and can't open the staff page", () => {
	for (const role of ["HOD", "FTO"]) {
		assert.equal(hasEditorAccessControls({ role }), false, role);
		assert.equal(canOpenStaffPage(role, handedOver), false, role);
	}
});

test("faculty editors and viewers are asked about editor access, others are not", () => {
	assert.equal(hasEditorAccessControls({ role: "FACULTY_EDITOR" }), true);
	assert.equal(hasEditorAccessControls({ role: "FACULTY_VIEWER" }), true);
	assert.equal(hasEditorAccessControls({ role: "DEO" }), false);
	assert.equal(hasEditorAccessControls({ role: "SUPER_ADMIN" }), false);
	assert.equal(hasEditorAccessControls(null), false);
	// A super admin acting as an editor has no handover of their own.
	assert.equal(hasEditorAccessControls({ role: "FACULTY_EDITOR", impersonating: true }), false);
});

test("the staff page stays open to an editor who handed their access over", () => {
	assert.equal(canOpenStaffPage("SUPER_ADMIN", NO_EDITOR_ACCESS), true);
	assert.equal(canOpenStaffPage("FACULTY_EDITOR", NO_EDITOR_ACCESS), true);
	assert.equal(canOpenStaffPage("FACULTY_VIEWER", handedOver), true);
	assert.equal(canOpenStaffPage("FACULTY_VIEWER", NO_EDITOR_ACCESS), false);
	assert.equal(canOpenStaffPage("FACULTY_VIEWER", null), false);
	assert.equal(canOpenStaffPage("DEO", handedOver), false);
});

test("inviting staff stays with the original editor, even while their access is handed over", () => {
	// The original editor, before and during the handover.
	assert.equal(isFacultyOnboarder("FACULTY_EDITOR", NO_EDITOR_ACCESS), true);
	assert.equal(isFacultyOnboarder("FACULTY_VIEWER", handedOver), true);
	assert.equal(canInviteStaff("FACULTY_VIEWER", handedOver), true);
	// The FTO holding the access can't invite anyone.
	assert.equal(isFacultyOnboarder("FACULTY_EDITOR", holding), false);
	assert.equal(canInviteStaff("FACULTY_EDITOR", holding), false);
	// Viewers, HODs, FTOs and DEOs never invite; a super admin always does, but not as a faculty's editor.
	for (const role of ["FACULTY_VIEWER", "HOD", "FTO", "DEO"]) {
		assert.equal(canInviteStaff(role, NO_EDITOR_ACCESS), false, role);
	}
	assert.equal(canInviteStaff("SUPER_ADMIN", NO_EDITOR_ACCESS), true);
	assert.equal(isFacultyOnboarder("SUPER_ADMIN", NO_EDITOR_ACCESS), false);
	assert.deepEqual(FACULTY_INVITABLE_ROLES, ["DEO", "FTO"]);
});

test("the grant warning asks the agreed question, names the person and says you lose your rights", () => {
	const dialog = grantConfirmation("b@unilag.edu.ng", "Faculty of Engineering");
	assert.equal(dialog.message, "Are you sure you want to grant this person the access of faculty editor?");
	assert.match(dialog.title, /b@unilag\.edu\.ng/);
	assert.match(dialog.details[0], /b@unilag\.edu\.ng will become a Faculty Editor for Faculty of Engineering/);
	assert.match(dialog.details[0], /except invite staff/);
	assert.match(dialog.details.join(" "), /takes away your own editing rights.*until you retract it/);
	assert.match(dialog.details.join(" "), /another Faculty Timetable Officer \(FTO\)/);
	assert.equal(dialog.tone, "danger");
});

test("retracting names the people involved and the role the holder goes back to", () => {
	assert.match(
		retractConfirmation(handover).message,
		/b@x goes back to Faculty Timetable Officer \(FTO\) and you become Faculty Editor again/,
	);
	const redirect = retractConfirmation(handover, "c@x");
	assert.match(redirect.title, /c@x/);
	assert.match(redirect.message, /b@x goes back to Faculty Timetable Officer \(FTO\) and c@x becomes Faculty Editor/);
	assert.match(retractConfirmation(oldHandover).message, /b@x goes back to Faculty Viewer and/);
});

test("reversing names the faculty, both people and the role the holder goes back to", () => {
	assert.match(
		reverseConfirmation(handover).message,
		/a@x becomes Faculty Editor of Faculty of Engineering again and b@x goes back to Faculty Timetable Officer \(FTO\)/,
	);
	assert.match(reverseConfirmation(oldHandover).message, /b@x goes back to Faculty Viewer\./);
});

test("the holder goes back to FTO unless the handover says otherwise", () => {
	assert.equal(holderReturnsTo(handover), "Faculty Timetable Officer (FTO)");
	assert.equal(holderReturnsTo(oldHandover), "Faculty Viewer");
	assert.equal(holderReturnsTo({}), "Faculty Timetable Officer (FTO)");
});
