# Production readiness for the first farm

## Resume here
- **Stage:** 2, going live. The code is on `feat/production-readiness` (from `feat/stage7-student-billing` at `68900d7`), local only.
- **Next:** the owner follows [`../../runbooks/go-live.md`](../../runbooks/go-live.md) (full dump, migration 0030, settings), then the branch is pushed as a draft pull request into the stage 7 branch.
- **Blocked on:** the owner's decisions listed under "Open questions".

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
- [x] Final check: unit, integration, tester scenarios, a phone-width pass, a clean upgrade from an old schema.

## Decisions taken with the owner (2026-12-24)
- "ביטול גבייה" asks "האם המדריך כבר נכח?": yes pays the instructor, no does not (#60).
- After a suspension the regular place is kept, lessons are created only from the return date, removed lessons do not come back by themselves, and a conflict requires finding another time.
- Removing or encrypting data must never prevent handing it over under a legal demand.
- Imported lessons (#61): options first, in [`../../research/imported-lessons-cutover.md`](../../research/imported-lessons-cutover.md). Nothing is built before the choice.
- Export to PDF will be done in the browser (#94); the server path is removed.

## Decisions taken without the owner, to confirm
- The price typed for a one-time customer's lesson is stored on that lesson and moves with it.
- A signed-out or disabled account: five wrong form codes pause for 15 minutes, twenty lock the link; disabling an employee closes the account, except for an admin or owner.
- Office may delete student documents. Only admin, owner and office set the price of a lesson.
- A restore over existing data asks twice and keeps a copy first.
- A template has one lesson a week; a completed or expired authorization has an end date that is not in the future.
- A support session is logged under the user it opened, and its own row says who opened it.

## Open questions
- May an instructor waive a charge and answer the presence question for their own lesson (today: yes)?
- May an instructor add any student of the farm to their own lesson (today: yes)?
- Should office see every employee, or only their own card (today: own card)?
- Imported lessons and the switch date: see the research document above.
- Week view with four or more instructors shows lessons too narrow to read: a minimum column width with sideways scroll, or one instructor at a time.
- Retention periods and answers to deletion requests: see [`../../product/privacy-retention-options.md`](../../product/privacy-retention-options.md).

## Progress log
- 2026-12-25: branch opened; five read-only reviews done (screens, usability, money and reliability, operations, privacy law); implementation split into packages with separate files.
- 2026-12-25 morning: the packages are done and every tester scenario that runs locally passed; the final reviews and the full validation follow.
- 2026-12-25 noon: final validation passed (unit, integration, migrations, 24 tester scenarios, linters, build). `backup-lifecycle` needs file storage and did not run locally; backup and restore are covered by `tests/integration/backup-restore.test.js`.
