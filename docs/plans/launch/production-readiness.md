# Production readiness for the first farm

## Resume here
- **Stage:** 1, fixes by area, on the branch `feat/production-readiness` (from `feat/stage7-student-billing` at `68900d7`).
- **Next:** finish the open packages below, then run the full validation.
- **Blocked on:** the owner's decisions listed under "Open questions".

## Goal
The first farm works in Reinex every day: up to 500 students and 30 employees, with the calendar, attendance, students, billing, HMO, payroll and session reports. Order of importance: security, reliability, synchronisation, ease of use, looks.

## Packages
- [x] Server PDF export and unused packages removed; storage connection test and grace period audit fixed (`b3e840c`).
- [x] Shared guards for overlapping requests and unsaved typing (`ed355e4`).
- [ ] Backup and restore, proven by a full round trip.
- [ ] Calendar generation and weekly templates.
- [ ] Creating lessons and marking attendance, with the instructor question on a waiver (#60).
- [ ] Billing, HMO and payroll, with a one-year load measurement.
- [ ] Students and clients in one transaction (#63), lists at full size, return from a suspension.
- [ ] Privacy: sealing that can be recovered, legal hold, retention options.
- [ ] App shell: crash screens, smaller first load, sessions, keyboard and phone use.
- [ ] Calendar screens. Student and session report screens. Finance, staff and form screens.
- [ ] Operations: migration runner, tests before a deploy, readiness check, runbooks.
- [ ] Security review follow-up.
- [ ] Final check: unit, integration, tester scenarios, a phone-width pass, a clean upgrade from an old schema.

## Decisions taken with the owner (2026-12-24)
- "ביטול גבייה" asks "האם המדריך כבר נכח?": yes pays the instructor, no does not (#60).
- After a suspension the regular place is kept, lessons are created only from the return date, removed lessons do not come back by themselves, and a conflict requires finding another time.
- Removing or encrypting data must never prevent handing it over under a legal demand.
- Imported lessons (#61): options first, in [`../../research/imported-lessons-cutover.md`](../../research/imported-lessons-cutover.md). Nothing is built before the choice.
- Export to PDF will be done in the browser (#94); the server path is removed.

## Open questions
- Imported lessons and the switch date: see the research document above.
- Retention periods and answers to deletion requests: see the privacy options document once it is added.

## Progress log
- 2026-12-25: branch opened; five read-only reviews done (screens, usability, money and reliability, operations, privacy law); implementation split into packages with separate files.
