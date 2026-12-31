# 40 Students And Clients

## When to read
- Student roster or student detail work.
- Client profiles, one-time customers, guardians, tags, filters, or student search work.

## Start here
These files are an entry point, not a boundary: follow imports, callers (grep the symbol), dependencies, cross-domain effects and tests as far as the change needs.
- [`../../src/features/students/pages/StudentsPage.jsx`](../../src/features/students/pages/StudentsPage.jsx)
- [`../../src/features/students/pages/StudentDetailPage.jsx`](../../src/features/students/pages/StudentDetailPage.jsx)
- [`../../src/features/students/components/`](../../src/features/students/components/)
- [`../../src/features/clients/pages/OneTimeCustomersPage.jsx`](../../src/features/clients/pages/OneTimeCustomersPage.jsx)
- [`../../api/students-list/index.js`](../../api/students-list/index.js)
- [`../../api/client-profiles/index.js`](../../api/client-profiles/index.js)
- [`../../api/guardians/index.js`](../../api/guardians/index.js)
- [`../../api/_shared/client-profiles.js`](../../api/_shared/client-profiles.js)
- [`../../api/_shared/student-validation.js`](../../api/_shared/student-validation.js)
- [`../../api/_shared/student-search.js`](../../api/_shared/student-search.js)
- [`../../api/_shared/instructor-student-scope.js`](../../api/_shared/instructor-student-scope.js)
- [`../../api/_shared/students-roster.js`](../../api/_shared/students-roster.js)
- [`../../src/features/students/utils/`](../../src/features/students/utils/)

## Shared helpers to reuse
- `useStudents`, `useClientProfiles`, `useGuardians`
- `createOrReuseClientProfile`, `upsertClientGuardianLink`, `ensureStudentForClientProfile`, `fetchPrimaryGuardiansByClientProfileIds` (a list) and `fetchPrimaryGuardianForClientProfile` (one)
- Student validators/search helpers in [`../../api/_shared/student-validation.js`](../../api/_shared/student-validation.js) and [`../../api/_shared/student-search.js`](../../api/_shared/student-search.js)
- `normalizeTagIdsForWrite`, `normalizeTagCatalog`, `buildTagDisplayList`
- `updateStudentFromForm`, `changeStudentStatus`, `fetchStudentById` in [`../../src/features/students/api/students.js`](../../src/features/students/api/students.js) for student detail/status updates; keep edit modals on the shared PUT form path and header/suspend status actions on `changeStudentStatus`. Header status actions must verify with a fresh student read before showing success.
- **A student edit sends only what changed.** The edit dialog opens on a fresh read of the student; `buildStudentUpdateBody` ([`../../src/features/students/utils/student-update.js`](../../src/features/students/utils/student-update.js)) compares the form with that read and adds `expected_updated_at`. A stale edit is refused with 409 `version_conflict` and the dialog says the details changed elsewhere (`studentSaveErrorMessage`). The create form sends one `idempotency_key` for each opened form. **Why:** a full-form save wrote old values over a colleague's change, and could end a suspension when only the phone was edited.
- **Birth date.** A new student needs a birth date or the explicit "התאריך עדיין לא ידוע" (`BirthDateField`, `birthDateError`); the API takes a missing one, because imports and old records have none. A profile without a date shows "חסר". The rules (not in the future, not before 1900, the age on a day) are in [`../../api/_shared/birth-date.js`](../../api/_shared/birth-date.js), and the API reads the value with `coerceBirthDate`. **Why:** the date decides how long the record of a minor is kept, and a field that blocks the form makes people type an invented date.
- **"חשוב לדעת בשיעור"** is `client_profiles.safety_note` (up to 200 characters), written with `SafetyNoteField` in every form that edits a client. It is medical: it is sealed with the other details, masked for a sealed client, and returned only by the client's card and by `GET /api/calendar/instances` for the lesson window. The rule: ROLE-6a in [`../product/roles-and-permissions.md`](../product/roles-and-permissions.md).
- **After a return from suspension** the screen shows `status_change.conflicts` and `missing_template_dates` in `ReturnFollowUpDialog` (texts from `describeReturnFollowUp`), with links to the calendar. Every screen that reactivates a student shows it.
- **The provider on the card** (`students.medical_provider`: the provider's id, or an older name) only decides which tracks a new HMO authorization offers first (`splitTracksByProvider`); it covers nothing by itself.
- The history tab asks `GET /api/audit-log` with `changes_only=true`: record views (`logRecordAccess`) appear only in the settings log.
- The client status, API side: [`../../api/_shared/client-status.js`](../../api/_shared/client-status.js) (`withStatusToday`, `withEmbeddedStatusToday`, `applyStatusToday`, `setClientProfileStatus`, `clientStatusOnDate`, `loadClientStatusRows`). Screen side: `describeStudentStatus` and `splitTemplateParticipants` in [`../../src/features/students/utils/student-status.js`](../../src/features/students/utils/student-status.js).
- `saveFilterState`, `loadFilterState`
- `describeSchedule`, `formatDefaultTime`, `formatStudentName`

## Known patterns / do not reinvent
- **Contact rule.** A student needs their own phone unless a guardian is linked: `api/students-list` refuses with `phone_required_without_guardian`, and `api/students-bulk-create` reports the same code per row. Email is always optional. A guardian needs a first name, a valid Israeli phone (`invalid_phone` otherwise, `api/guardians`) and a relationship (`missing_guardian_phone` in the bulk import). With a guardian linked, the guardian's phone is the primary contact.
- Student responses are composed from `students` + `client_profiles` + optional guardian data; keep the merged shape consistent.
- **The roster list (`GET /api/students-list`) is filtered, sorted and paged in Postgres** by `public.list_students_roster` (`database/setup-sql.js`, "Students roster"), called through [`../../api/_shared/students-roster.js`](../../api/_shared/students-roster.js). The API then loads the full rows of that page only, each id list through `selectInChunks`. Add a new filter or sort order to the function, not as a JavaScript pass over every student.
  - **Why:** the old list sent every matching id in the request URL; from about 200 students Kong refused it (414) and the page returned 500.
  - **Rules it keeps:**
    - only students with a client profile;
    - status (`active` by default, `inactive`, `all`);
    - the first tag only;
    - search: the first term in a name, ID number, phone or email, and with several terms every term in the joined text; an anonymized profile's ID, phone and email never match;
    - the instructor's direct and group templates;
    - the primary schedule (the earliest day from Sunday, then time);
    - sort `schedule` (day, time, name; no template last) or `name`, with the Hebrew ICU collation; equal names by `created_at`, then id;
    - `limit` at most 100;
    - no `pagination` flag returns every row.
  - **Privileges:** the function is `SECURITY INVOKER`, granted to `service_role` only (`database/function-privileges.js`). The API authorises first (membership, role, the instructor scope) and passes `p_org_id`.
- **A student is written by one database function per action**, in one transaction: `create_student`, `create_students` (the bulk import, a result per row) and `update_student` (the edit form, the maintenance file). They cover the profile, the student, the status, the price and the primary guardian; a refused part leaves nothing behind. The API validates the input and calls them with the actor's client. Do not write these tables one after the other from JavaScript.
  - **Why:** a failure between separate writes leaves a profile without a student, or a student without the guardian the office chose.
  - **Double submit:** `idempotency_key` (a uuid made once per opened form) is kept in `students.create_request_id`. The same key returns the student already created, with 200 and `already_created: true`.
  - **A change is partial.** Only the fields present in the body are written; status, price and guardian are untouched when their field is absent.
  - **Two editors:** the client sends `expected_updated_at`, the `updated_at` of the student it loaded, unchanged. When something was saved since, the answer is 409 `version_conflict` and nothing is written. That `updated_at` is the latest of the student, the profile, the status, the price and the guardian link.
- **A client becomes a student** through `ensureStudentForClientProfile` (`public.ensure_student_for_client_profile`): it returns the student of the profile, or creates it in the profile's organisation and links the client's existing records to it. Linking also completes for a student who already exists.
- **`GET /api/client-profiles` is filtered, searched and paged in Postgres** by `public.list_client_profiles`. The search text is a parameter, never part of a filter string. **Why:** in an `.or()` string, a comma or a bracket typed by the user is read as filter syntax.
- **Student tags change one at a time, by id**, through `public.change_student_tags` (`api/settings-student-tags`: POST adds, PUT renames, DELETE removes the tag from the catalog and from every client). **Why:** saving a whole list from the browser drops a tag another user has just added.
- **Guardians** (`api/guardians`) are read and written by `admin`, `owner` and `office` only.
- **The client status is dated.** It lives in `client_settings_history` (key `status`, value "active" or "inactive" from an effective date; no row means active), not in a `client_profiles` column (migration 0008 removed `is_active`).
  - **Reading it:** API rows keep the `is_active` field the screens read, plus the next scheduled change (`status_next`, `status_next_on`). Annotate rows with `withStatusToday` or, for an embedded profile, `withEmbeddedStatusToday`; both read the `client_status_today` view (today in Asia/Jerusalem). A date other than today: `clientStatusOnDate` over `loadClientStatusRows` (all status rows of the org, paged; no id list).
  - **Changing it:** only through `public.set_client_profile_status` (`setClientProfileStatus`, or `applyStatusToday` for a change from today, such as imports and waiting-list matches; the student functions above call it themselves). Never write the status rows directly.
  - **What a suspension does,** in one transaction: inactive from the date, and with a return date an "active" row on that date. Inside the range, every scheduled participant of the student that is not documented (no form submission) and was not sent to a fund (no `insurance_submissions` row, also a cancelled one) is removed; a marked lesson, a waived absence included, always stays, and a lesson left with no participants is deleted. A suspension or a leaving from today keeps a lesson that already started, returns it in `kept_started_participant_ids`, and the message asks to mark it (**why:** the client may be in it now, and only a mark says whether it is paid). The student stays in their templates.
  - **What a return does:** "active from a date" is from that date onward, so it also removes a suspension scheduled ahead. The student is added back to the scheduled lessons of their templates from that date (participant rows and the legacy `lesson_templates.student_id`). Only dates the change made active are looked at.
    - A lesson they cannot join (`group_full`, `student_overlap`) is returned in `conflicts`, and the student is not put back into it.
    - A date in a week already generated with no lesson of their regular place is returned in `missing_template_dates` (`not_generated`, `instructor_busy`, `student_busy`). The function does not create the lesson: `ReturnFollowUpDialog` lets the office choose the `not_generated` dates and creates them with `retry_items` of `POST /api/calendar/generate`, which creates those lessons only (no breaks).
    - **Why:** the regular place is kept during a suspension, but the hour may have been given to someone else. The office must see it and find another time.
  - **A leaving is a suspension with no return, and more.** `public.leave_client_from_date` (`leaveClientFromDate`; PATCH `leaving: true` on a student, `leave_from` on any client) also ends the client's places in the templates the day before (`lesson_template_participants.valid_until`), ends a template nobody has a place in any more, and closes their waiting list entries. It works for a client who is not a student.
    - A return whose date is not after the leaving's first day takes everything back, from what the leaving kept in `lesson_templates.metadata.ended_by_leaving` and `waiting_list_entries.metadata.closed_by_leaving`. A place that is gone comes back in `lost_places` (`left`, `taken`).
    - **Whoever reads `lesson_template_participants` leaves out places that ended:** `valid_until` is null or not before the day asked about.
    - **Why:** a suspension keeps the regular place, so the place of a student who left looked taken in the templates and to the waiting list.
  - **Lesson generation** skips a student on the dates their client is inactive, legacy templates included, and reports them in `skipped_inactive_students`. A slot whose participants are all inactive is not created.
  - **Why:** a suspension needs a return date, and a past or future change must not rewrite lessons outside its range.
  - Suspending from the header or by saving the edit form as inactive goes through `SuspendStudentDialog`, one PATCH with the dates. Do not add an "inactive only" path that skips the lesson changes.
  - **Sealing** a client's details (`system-admin-pseudonymize`) needs a student inactive today with no scheduled return; the rules are in [`95-system-admin-console.md`](95-system-admin-console.md) "Sealing, recovery and legal hold".
- **The personal price is dated** as well: `client_settings_history` key `price` (rule and helpers in [`80-finance-billing-payroll.md`](80-finance-billing-payroll.md) "Prices are dated too"); `students.special_rate` no longer exists. It is written only by `create_student`, `create_students` and `update_student`, which add a version only when the price on that date changes.
- One-time customers stay in `client_profiles` and may remain non-students.
- A client is created to be reached: `POST /api/client-profiles` (the one create path, used by the one dialog `CreateClientProfileDialog.jsx`, from the one-time customers page and from the calendar) requires a phone or an email (`missing_contact`), and `PATCH` refuses an edit that removes the last of them.
- Instructors are scoped to their own students (ROLE-1 in the [roles](../product/roles-and-permissions.md)): the students of their active templates and of their single lessons, in [`../../api/_shared/instructor-student-scope.js`](../../api/_shared/instructor-student-scope.js). The roster and the search pass the ids to `list_students_roster` (`p_only_student_ids`).
  - **For the signed-in user, use `fetchStudentIdsForSignedInInstructor`** (or, when only the employee id is needed, `resolveActorInstructorId` in `api/_shared/calendar-editing.js`). The templates name the employee (`"Employees".id`), which is not the auth user id. `fetchStudentIdsByInstructor` takes an employee id.
  - **Why:** until 2026-12-01, `students-list`, `students-search` and `form-submissions` passed the user id, so an instructor saw no students and got 403 on their own student.
  - A user with no employee row in the organisation sees no students.
  - **Who sees every student:** `admin`, `owner` and `office` (`isAdminOrOffice`); everyone else is scoped as an instructor.
  - **No money for an instructor.** An answer to an instructor that holds a student, a lesson, a template or a service goes through [`../../api/_shared/member-view.js`](../../api/_shared/member-view.js), which names the money fields. A new money column on one of these is added there.
  - **`students-search`** uses `list_students_roster` too (sorted by name, 25 candidates), then returns the first 8 in that order.
    - **Inactive students:** the same rule as the roster list. Managers find every student. An instructor finds an inactive student of their own only when the organisation setting `instructors_can_view_inactive_students` is `true` (`readInstructorsCanViewInactiveStudents`, `resolveSearchRosterStatus` in `api/_shared/students-roster.js`). When it is off or missing, they do not find one even by exact name.
    - **Anonymized profiles:** identity number, phone and email never match, even when an old value is still stored; the response is masked with `maskIfAnonymized`, at the top level and in `client_profile`.
  - **A student's form submissions** (`GET /api/form-submissions?student_id=`): an instructor's client profile is always the authorised student's own profile (`resolveStudentSubmissionsSubject`, [`../../api/_shared/submission-subject.js`](../../api/_shared/submission-subject.js)). Another `client_profile_id` is refused before anything is read.
- Roster pages persist filter state and reuse shared role helpers in [`../../src/features/students/utils/endpoints.js`](../../src/features/students/utils/endpoints.js).
- Roster rows may display `finance_payment_source` from `students-list`: active HMO authorization shows the provider as a small finance tag; no active HMO authorization is displayed as regular billing and is not an error state.
- Student detail lesson-balance displays must reuse backend-provided lesson-count buckets (`consumed_lessons`, `reserved_lessons`, `available_lessons_to_book`) rather than recomputing "lessons left" inside React components.
- Student detail and one-time-customer detail should share the same tabs-shell layout source where possible; differ by tab set/capabilities, not by inventing a separate page framework for each profile type.
- Student detail and one-time-customer detail headers should reuse the shared master-strip UI in [`../../src/components/ui/ProfileMasterStrip.jsx`](../../src/components/ui/ProfileMasterStrip.jsx); keep identity, KPI, and action layout aligned across both profile types, and only vary the data/actions passed into the strip.
- One-time customers use `client_profiles` as their canonical subject record and should reuse form-submission flows by `client_profile_id` rather than inventing a second forms-delivery path.
- When `session_reports_enabled` is on, student detail exposes the "דוחות מפגשים" tab through [`../../src/features/students/components/StudentReportsTab.jsx`](../../src/features/students/components/StudentReportsTab.jsx). Its data must come from the org-scoped `session-reports` API and remain limited to internal lesson-anchored submissions; do not query all `form_submissions` as though every form were a session report. A report opens from there for reading, correcting and voiding ([`60`](60-calendar-and-sessions.md) "A saved report is corrected and voided").
