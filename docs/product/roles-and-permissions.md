# Roles: who sees and does what

Owner decisions of 2026-12-25. The server enforces each rule; the screens show only what it allows. A member with no other role is treated as an instructor. Someone who both teaches and works in the office has the office role.

The rules follow the work of the first farm: a head secretary handles the clients, assigns them to instructors and collects payments; instructors report attendance and document lessons; the manager reports attendance, issues the pay and checks the collection. Permissions by type of farm come later ([issue 79](https://github.com/yosefshaked/Reinex/issues/79)).

## Rules

| ID | Rule | Why | Status | Tests |
|---|---|---|---|---|
| ROLE-1 | **An instructor sees** the students assigned to them (an active template) and the students they have a single lesson with, and no one else's. A single lesson is a one-time lesson, or a colleague's lesson they were given. It opens the student from the moment it is scheduled until 60 days after it (owner, 2026-12-27). | The instructor prepares and then documents the lesson, sometimes late; after that the student is not theirs. | built | [`roles`](../../tests/integration/roles.test.js), [`instructor-student-scope`](../../tests/instructor-student-scope.test.js) |
| ROLE-2 | **An instructor marks** who came and who did not, in their own lessons, undoes their own mark, and documents the lesson. | They were there. | built | [`attendance-lesson-status`](../../tests/integration/attendance-lesson-status.test.js), [`instructor-marks`](../../api/_shared/instructor-marks.test.js) |
| ROLE-3 | Cancelling a participant, waiving a charge, deciding whether the lesson is paid, and reminders to the family are the office's. A mark that already carries such a decision is changed only by the office. | Each of these decides a charge or pay, or speaks to the family. | built | same |
| ROLE-3a | **"לא הגיע" that an instructor marks is handled by the office.** The instructor may add a note, cannot cancel, and keeps seeing the student. The office sees the absence in "דורש תשומת לב" in the calendar until it changes the mark or approves it. "בדיקה ואישור" shows what is charged and paid before the approval. Once the office marked or approved, the instructor can no longer change the mark; if the office returns it to unmarked, they can. | Owner decision, 2026-12-27, and owner test, 2026-12-28: what an absence costs is the office's to decide, and an approval must hold. | built | [`roles`](../../tests/integration/roles.test.js) |
| ROLE-8a | **Disabling an employee closes their account, an admin's too.** Only an owner disables or enables an admin. An owner's own access stays open. | Owner decision, 2026-12-27: whoever left keeps no access. The owner stays so that an org always has someone who manages it. | built | [`api-access`](../../tests/integration/api-access.test.js) |
| ROLE-4 | **An instructor does not schedule**: no new lesson, no added participant, no move, cancellation, template or break. | The office runs the schedule. | built | [`roles`](../../tests/integration/roles.test.js) |
| ROLE-5 | **An instructor does not see or touch money**: no prices, charges, fund approvals or pay, their own pay included. No answer of the server to an instructor carries these fields. | Owner decision. | built | [`roles`](../../tests/integration/roles.test.js) |
| ROLE-2a | **Who wrote a session report corrects it; the office also voids it**, with a reason. A voided report stays in the student's file. | Owner decision, 2026-12-26: a mistake must be fixable, and what was written must not disappear. | built | [`session-reports`](../../tests/integration/session-reports.test.js) |
| ROLE-6a | **What is important to know in a lesson** (an allergy, a device) is one short text the office writes on the client's card. Whoever gives that lesson and the office see it under the client's name in the lesson window. It is not in the calendar, a reminder or a message. Answers marked as a red flag are offered to the office beside the field and are never copied by themselves. | Owner decision, 2026-12-26. An answer such as "yes" does not say what to do. | built | [`roles`](../../tests/integration/roles.test.js), [`calendar-phone`](../../tests/automatic-tester/scripts/calendar-phone.json) |
| ROLE-6 | **An instructor does not change details** of a student. They read and add documents of their students, and do not edit or delete them. | Owner decision. | built | [`roles`](../../tests/integration/roles.test.js), [`api-access`](../../tests/integration/api-access.test.js) |
| ROLE-7 | **The office manages** the schedule, the finances, the forms and the employees, and sees every student and employee. | Owner decision. | built | [`roles`](../../tests/integration/roles.test.js) |
| ROLE-7a | **The office adds and invites instructors. Only an admin or owner adds office staff**, turns an employee into office staff, or invites them. The office also does not invite someone whose access was closed, and cancels only the invitation of an instructor. | Owner decision, 2026-12-28: the office builds the team of instructors, and access to clients and money is given by management. | built | [`org-access`](../../tests/integration/org-access.test.js) |
| ROLE-8 | **An admin or owner only:** whatever opens or closes an account (linking a user, inviting anyone but an instructor, the role in the org, enabling and disabling an employee), the services catalogue and prices, the organisation settings, imports and the audit log. | These decide who has access, or change the rules for the whole farm. | built | [`roles`](../../tests/integration/roles.test.js) |
| ROLE-9 | **An instructor sees the names of colleagues**, not their email, phone or the open invitations. | The contact details of the team are needed to manage it, not to teach. | built | [`roles`](../../tests/integration/roles.test.js) |
| ROLE-10 | **An invited employee gets the role of their employee type:** office staff the office role, an instructor the instructor's. An admin can change it afterwards. | Without it the office cannot do its work. | built | [`org-access`](../../tests/integration/org-access.test.js) |

## Needs confirmation

Details chosen while building ROLE-1 to ROLE-9 that the owner has not stated:

- that an instructor does not see their own pay (ROLE-5);
- that an instructor may add a document (ROLE-6);
- the list in ROLE-8;
- the contact details in ROLE-9.
