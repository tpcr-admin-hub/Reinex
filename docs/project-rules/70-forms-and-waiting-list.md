# 70 Forms And Waiting List

## When to read
- A form name is used once in an org: `api/forms` answers `409 form_name_taken` on create and rename (`api/_shared/name-taken.js`; spaces and letter case do not count). An active service has its own name in the same way (`409 service_name_taken`, `api/services`). A script that creates forms or services needs a unique name per run.
- Forms list/builder/rendering work.
- Shared block work.
- Form submission or waiting-list intake/suggestions work.

## Start here
These files are an entry point, not a boundary: follow imports, callers (grep the symbol), dependencies, cross-domain effects and tests as far as the change needs.
- [`../../src/features/forms/pages/FormsListPage.jsx`](../../src/features/forms/pages/FormsListPage.jsx)
- [`../../src/features/forms/pages/FormBuilderPage.jsx`](../../src/features/forms/pages/FormBuilderPage.jsx)
- [`../../src/features/forms/pages/FormBlocksPage.jsx`](../../src/features/forms/pages/FormBlocksPage.jsx)
- [`../../src/features/forms/components/SectionedFormRenderer.jsx`](../../src/features/forms/components/SectionedFormRenderer.jsx)
- [`../../src/features/forms/lib/form-schema.js`](../../src/features/forms/lib/form-schema.js)
- [`../../src/features/waiting-list/pages/WaitingListPage.jsx`](../../src/features/waiting-list/pages/WaitingListPage.jsx)
- [`../../api/forms/index.js`](../../api/forms/index.js)
- [`../../api/form-blocks/index.js`](../../api/form-blocks/index.js)
- [`../../api/form-submissions/index.js`](../../api/form-submissions/index.js)
- [`../../api/waiting-list-intake/index.js`](../../api/waiting-list-intake/index.js)
- [`../../api/waiting-list/index.js`](../../api/waiting-list/index.js)
- [`../../api/waiting-list-suggestions/index.js`](../../api/waiting-list-suggestions/index.js)
- [`../../api/_shared/forms-runtime.js`](../../api/_shared/forms-runtime.js)
- [`../../api/_shared/client-profiles.js`](../../api/_shared/client-profiles.js)
- [`../../api/_shared/brevo.js`](../../api/_shared/brevo.js)

## Shared helpers to reuse
- Builder-side schema helpers in [`../../src/features/forms/lib/form-schema.js`](../../src/features/forms/lib/form-schema.js)
- Runtime schema helpers in [`../../api/_shared/forms-runtime.js`](../../api/_shared/forms-runtime.js)
- `resolvePublicFormState`, `prepareAnswersForStorage`, `evaluateAlertFlags`, `materializeSchemaForSnapshot`
- Delivery contact helpers: frontend `resolveSubjectFormDeliveryContact` / `normalizeFormDeliveryPhone` in [`../../src/features/forms/lib/delivery-contact.js`](../../src/features/forms/lib/delivery-contact.js), backend `resolveClientProfileDeliveryDestination` in [`../../api/_shared/form-delivery-destination.js`](../../api/_shared/form-delivery-destination.js). Use these instead of hand-reading `student.phone` or `clientProfile.phone`; form sends must fall back through client profile and primary guardian consistently.
- WhatsApp message wording for form access, required-form invites, and waiting-list invites lives in [`../../src/lib/whatsapp-message-templates.js`](../../src/lib/whatsapp-message-templates.js). Reuse it for send/resend flows so organization signatures and waiting-list text do not drift.
- Shared block helpers: `buildSharedBlockMap`, `collectSharedBlockIds`, `resolveSchemaWithSharedBlocks`
- Waiting-list/client-profile helpers in [`../../api/_shared/client-profiles.js`](../../api/_shared/client-profiles.js)
- `sendBrevoEmail`

## Known patterns / do not reinvent
- Form schemas are normalized both in the builder and in the backend runtime; reuse the existing helper pair instead of inventing a new schema shape.
- Shared blocks are linked explicitly and missing block IDs are treated as real errors.
- Draft and published schemas are separate states inside the form record flow; do not add a parallel publish model.
- Sending flows (`form-submissions` and `waiting-list-intake/send`) must require canonical publish metadata (`metadata.published_form_schema`); legacy `published_at`+draft-schema rows are treated as `form_requires_publish_migration` and are not silently accepted.
- **An identity number in the public intake form that belongs to another client** (student or not) stays with that client: the form is saved without it, the entry's `metadata.identity_number_conflict_client_profile_id` names the other client, and the waiting-list screen shows it to the office. The answer to the family says nothing. **Why:** a family cannot fix it, and must not learn who is registered.
- Use `PUT /api/forms/{formId}` with `action: migrate_publish_structure` to migrate legacy-published forms into canonical publish metadata before allowing delivery/invite sends.
- Completed form submissions retain `metadata.schema_snapshot`, `metadata.visibility_rules_snapshot`, and `metadata.alert_rules_snapshot`; submission metadata also stores explicit form/published version stamps (`published_version_at_initiation`, `published_version_at_submission`, etc.) so legacy-version submissions can be filtered without diffing snapshots.
- Internal session reports follow the same published-content rule: resolve `metadata.published_form_schema` plus active shared blocks, materialize the resolved schema into `form_submissions.metadata.form_schema_snapshot`, and snapshot visibility/alert rules. Never fill a report from the editable draft `forms.form_schema` or silently fall back to it.
- A form answered through the general send (`service_id` null) answers the same form as a required form of every service (`api/student-required-forms`). A `session_report` form is never offered for sending to a client. **Why:** one answer is enough, and a session report is written by the staff.
- The built-in answers of a required form (`rf_*`) update the client's card and guardian through [`../../api/_shared/required-form-answers.js`](../../api/_shared/required-form-answers.js), by either link. A value that is not valid, or an identity number of another client, stays in the answers only; the submission's metadata keeps `identity_number_conflict_client_profile_id` and the forms tab shows it. **Why:** one answer that cannot be saved must not lose the others.
- **Answers of a public form before it is sent** are kept only in the open tab, through [`../../src/features/forms/lib/answers-draft.js`](../../src/features/forms/lib/answers-draft.js): session storage, up to 12 hours, read only after the form was opened again with its link or code, removed when it is sent, and never a signature. Do not store them anywhere else in the browser. **Why:** they are medical and the phone may be shared, but a phone reloads a tab that was behind another app.
- A public form is saved first and its follow-up comes after. When the follow-up is the purpose of the form (the waiting list entry of an intake), its failure opens the form again; when it is only clean-up (the link, the code), the failure is tracked (`trackErrorEvent`) and the answer is still "submitted". **Why:** a submitted form does not open again, so an error answer would leave the family with no way to send it.
- The link of a sent form is built by `buildFormSubmissionLink` (`src/lib/whatsapp-message-templates.js`) for WhatsApp and `buildSubmissionLink` (`api/form-submissions`) for e-mail: it names the submission and holds its code, and nothing about the client. A used link answers 409 `submission_already_finalized`. **Why:** a message is forwarded and kept, and a parent who opens the link again must see that the form arrived.
- Deactivated forms (`is_active=false`) are unavailable for new submission initiation, resend, public verify, and final submit. Historical completed submissions remain readable through their stored snapshots.
- Do not enforce a single waiting-list intake form per org. Multiple active `waiting_list_intake` forms are intentional: orgs may personalize intake by audience, service, campaign, referral source, promotion, language, or priority segment. Safety should come from clear naming, selection UX, published-version snapshots, and inactive-state handling, not from uniqueness constraints.
- `api/waiting-list` checks that `client_profile_id`, `student_id` and `service_id` of the body are rows of the org before it writes (`invalid_client_profile_id`, `invalid_student_id`, `invalid_service_id`). **Why:** the foreign keys check only that a row exists, not whose it is.
- Closing a waiting-list entry and disabling a form ask first (`ConfirmDialog`).
- Waiting-list intake depends on built-in field IDs and writes into routing/client/guardian flows; keep those identifiers stable.
- The code of a sent form is checked only by `claim_form_access` (`database/setup-sql.js`), which counts wrong codes on the link (`active_routing.failed_attempts`) in the same step. Every fifth wrong code locks the link for 15 minutes and the twentieth until it expires; a new sending has its own code and count, and the earlier links stay valid. The code itself is never stored, only its hash in `otp_challenges`. **Why:** requests that arrive together must not get more guesses, and a stranger's guesses must not delete a client's links.
- Anonymous invite and OTP flows rely on `active_routing` as a generic routing table keyed by route `id` with `category`, `routing_info`, and `expires_at`; do not regress it back to a user-only active-org pointer table.
- Visibility rules and alert rules are runtime-evaluated by shared helpers, not by ad hoc component logic.
- Input-local actions on schema-rendered text fields must use `SectionedFormRenderer`'s `renderQuestionInputAction(question)` hook; do not duplicate the shared question renderer to add an icon or picker beside an input.
- Delivery/status/resend UI should reuse the shared forms-submission tab/component for both students and one-time customers; the canonical selector is `client_profile_id`, with `student_id` only when a real student record exists.
- Waiting-list workflow status meanings: `new` means a new intake/manual lead that has not been checked by staff yet; `open` means staff reviewed it and it is actively being handled; `matched` means it was assigned through scheduling; `closed` means the lead is no longer relevant/interested or otherwise closed. Selecting a `new` entry explicitly in the waiting-list UI auto-marks it `open` after a short review delay, and staff must be able to set it back to `new` when needed.
- The waiting-list page's `pending_form` filter is read-only and comes from pending `form_submissions` whose metadata workflow is `waiting_list_intake` **and** whose linked form has `form_usage='waiting_list_intake'`. It includes both student-backed and client-profile-only subjects; it must not treat arbitrary pending forms as waiting-list intake records or expose scheduling/status actions before submission creates a real `waiting_list_entries` row.
- **What an entry asks for.** `seeks_regular_slot` (a regular place: template matches read only these) and `accepts_one_off` (offers of single lessons). At least one is on (400 `waiting_list_request_missing`). **Why:** an entry that asks for neither would wait and never be offered anything. `one_off_days` and `one_off_times` are days and hours of their own for single lessons; NULL means the same as `preferred_days` and `preferred_times`.
- **Offers of a single lesson** are computed on demand by `GET /api/one-off-offers` (office only, at most 14 days) with the pure rules in [`../../api/_shared/one-off-matching.js`](../../api/_shared/one-off-matching.js); do not persist them. A place is free time of an instructor, or an open seat of a planned lesson. The whole lesson must fit the hours the person gave; a day without hours means any hour of it; no days at all is not "any time". Whoever has a lesson that day or is suspended is not offered. "להפסיק להציע" (`stopOffersChange`) ends the offers and keeps the wait for a regular place; an entry that asked only for single lessons closes.
  - What a person answered is a row of `one_off_offer_contacts` (who called and when). `not_now` applies to that instructor and day only and leaves the count. `accepted` is recorded only after the lesson (or the seat) is saved, and only when the saved lesson is of that person. **Why:** an answer with no lesson behind it tells the office that the person is booked.
  - Booking goes through the ordinary routes (`POST /api/calendar/instances`, `add-participant`), which check everything again. It does not change the entry's status: the person may still wait for a regular place.
- Live waiting-list match notices are computed on demand by `GET /api/waiting-list-matches`; do not persist match opportunities. `capacity` mode means filling spare capacity in existing templates, while `clear_space` means finding an empty instructor availability window for a separate template: one suggestion per free stretch, with the first and the last hour a lesson can start in it, and no cap on the list of the templates grid. **Why:** one suggestion per quarter of an hour, cut at a dozen, let one instructor with a free day hide all the others. Actual assignment must still go through `POST /api/lesson-templates` with `waiting_list_entry_id`, where the backend creates/links a student before marking the waiting entry `matched`.
