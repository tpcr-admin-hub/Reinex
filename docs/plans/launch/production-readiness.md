# Production readiness for the first farm

## Resume here
- **Stage:** 2, going live. The code is on `feat/production-readiness` (from `feat/stage7-student-billing` at `68900d7`), pushed on 2026-12-27; no pull request yet.
- **Next:** the owner reviews the decisions in [`autonomous-work-log.md`](autonomous-work-log.md). For going live: the owner follows [`../../runbooks/go-live.md`](../../runbooks/go-live.md) (full dump, migration 0030, settings), then a draft pull request into the stage 7 branch.
- **Blocked on:** imported lessons (#61) wait for the owner on 2026-12-27/28.

## Goal
The first farm works in Reinex every day: up to 500 students and 30 employees, with the calendar, attendance, students, billing, HMO, payroll and session reports. Order of importance: security, reliability, synchronisation, ease of use, looks.

## Packages
- [x] Server PDF export and unused packages removed; storage connection test and grace period audit fixed (`b3e840c`).
- [x] Shared guards for overlapping requests and unsaved typing (`ed355e4`).
- [x] Backup and restore, proven by a full round trip.
- [x] Calendar generation and weekly templates.
- [x] Creating lessons and marking attendance, with the instructor question on a waiver (#60).
- [x] Billing, HMO and payroll, with a one-year load measurement.
- [x] Students and clients in one transaction (#63), lists at full size, return from a suspension.
- [x] Privacy: sealing that can be recovered, legal hold, retention options.
- [x] App shell: crash screens, smaller first load, sessions, keyboard and phone use.
- [x] Calendar screens. Student and session report screens. Finance, staff and form screens.
- [x] Operations: migration runner, tests before a deploy, readiness check, runbooks.
- [x] Security review by a reviewer who wrote none of the code, and its follow-up.
- [x] Correctness review of money and calendar, and its follow-up: the price typed for one lesson belongs to that lesson (migration 0034).
- [x] Audit log holds no personal values, in every writer.
- [x] Design review of the main screens at desktop and phone width.
- [x] Roles as the owner decided: instructor, office, admin ([rules](../../product/roles-and-permissions.md), migration 0036).
- [x] Final check: unit, integration, tester scenarios, a phone-width pass, a clean upgrade from an old schema.

## Decisions taken with the owner (2026-12-24)
- "ביטול גבייה" asks "האם המדריך כבר נכח?": yes pays the instructor, no does not (#60).
- After a suspension the regular place is kept, lessons are created only from the return date, removed lessons do not come back by themselves, and a conflict requires finding another time.
- Removing or encrypting data must never prevent handing it over under a legal demand.
- Imported lessons (#61): options first, in [`../../research/imported-lessons-cutover.md`](../../research/imported-lessons-cutover.md). Nothing is built before the choice.
- Export to PDF will be done in the browser (#94); the server path is removed.

## Decisions taken with the owner (2026-12-25)
- Roles: [`../../product/roles-and-permissions.md`](../../product/roles-and-permissions.md).
- Week view with four or more instructors: the design stays, and sideways scrolling has to be reliable.
- Privacy: option B (active, sealed archive, deletion at the end of the period) with the periods of the table in [`../../product/privacy-retention-options.md`](../../product/privacy-retention-options.md); when a farm leaves, option D.
- Imported lessons (#61): postponed to 2026-12-27/28.

## Approved by the owner
- [x] Clients are deleted automatically when the approved period ends, except under a legal hold. Sealing an inactive client stays a system admin's action.
- [x] Sealing covers forms, documents, change history and the email log, and can be recovered.
- [x] A farm that leaves: an export is delivered before deletion, and the farm signs that keeping the data is now its responsibility and releases Reinex from liability for a leak. The backup is kept 45 days.
- [x] A request to recover sealed details, by the farm's owner, with a request document.
- [x] The calendar scrolls sideways reliably, with no change of design (it replaces the week view mockup).
- [x] Every main screen fits a phone.
- [x] A birth date is required for a new student and can be entered for every client.

## Decisions taken without the owner, to confirm
- The price typed for a one-time customer's lesson is stored on that lesson and moves with it.
- A signed-out or disabled account: five wrong form codes pause for 15 minutes, twenty lock the link; disabling an employee closes the account, except for an admin or owner.
- Office may delete student documents. Only admin, owner and office set the price of a lesson.
- A restore over existing data asks twice and keeps a copy first.
- A template has one lesson a week; a completed or expired authorization has an end date that is not in the future.
- A support session is logged under the user it opened, and its own row says who opened it.

## Open questions
- Imported lessons and the switch date: see the research document above.
- The details chosen while building the roles ("Needs confirmation" in the roles document).
- The legal wording of the privacy documents: a lawyer checks it before it is used.

## Progress log
- 2026-12-25: branch opened; five read-only reviews done (screens, usability, money and reliability, operations, privacy law); implementation split into packages with separate files.
- 2026-12-25 morning: the packages are done and every tester scenario that runs locally passed; the final reviews and the full validation follow.
- 2026-12-25 noon: final validation passed (unit, integration, migrations, 24 tester scenarios, linters, build). `backup-lifecycle` needs file storage and did not run locally; backup and restore are covered by `tests/integration/backup-restore.test.js`.
- 2026-12-25 afternoon: the owner answered the open questions; the roles are built and tested (unit, integration, migrations from older databases, the `roles` tester scenario).
