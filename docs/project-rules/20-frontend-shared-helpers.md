# 20 Frontend Shared Helpers

## When to read
- New page, dialog, hook, or frontend API call.
- Any task that needs shared fetch, formatting, date, currency, name, availability, or error helpers.

## Start here
These files are an entry point, not a boundary: follow imports, callers (grep the symbol), dependencies, cross-domain effects and tests as far as the change needs.
- [`../../src/lib/api-client.js`](../../src/lib/api-client.js)
- [`../../src/hooks/useOrgData.js`](../../src/hooks/useOrgData.js)
- [`../../src/api/`](../../src/api/)
- [`../../src/api/me.js`](../../src/api/me.js)
- [`../../src/features/settings/api/settings.js`](../../src/features/settings/api/settings.js)
- [`../../src/features/settings/api/storage.js`](../../src/features/settings/api/storage.js)
- [`../../src/lib/currency.js`](../../src/lib/currency.js)
- [`../../src/lib/local-time.js`](../../src/lib/local-time.js)
- [`../../src/lib/day-of-week.js`](../../src/lib/day-of-week.js)
- [`../../src/lib/format-name.js`](../../src/lib/format-name.js)
- [`../../src/lib/instructor-availability.js`](../../src/lib/instructor-availability.js)
- [`../../src/lib/time-grid.js`](../../src/lib/time-grid.js)
- [`../../src/lib/utils.js`](../../src/lib/utils.js)
- [`../../src/lib/error-utils.js`](../../src/lib/error-utils.js)
- [`../../src/lib/invite-tokens.js`](../../src/lib/invite-tokens.js)

## Shared helpers to reuse
- `cn` (classname merger via `clsx` + `tailwind-merge`) in [`../../src/lib/utils.js`](../../src/lib/utils.js) — use this for all conditional className composition
- `asError`, `SupabaseHttpError`, `MissingRuntimeConfigError` in [`../../src/lib/error-utils.js`](../../src/lib/error-utils.js)
- `authenticatedFetch`, `authenticatedFetchBlob`, `authenticatedFetchText`
- `useStudents`, `useInstructors`, `useServices`, `useClientProfiles`
- API wrappers in [`../../src/api/`](../../src/api/) and [`../../src/features/settings/api/`](../../src/features/settings/api/)
- `fetchMyAccount`, `updateMyAccount`, `deactivateMyAccount`, `reactivateMyAccount` in [`../../src/api/me.js`](../../src/api/me.js)
- `useAccount` in [`../../src/account/AccountContext.jsx`](../../src/account/AccountContext.jsx) — use this as the canonical frontend source for signed-in user profile/setup/disabled state
- Password reset requests should use [`../../src/api/password-reset.js`](../../src/api/password-reset.js) instead of calling `supabase.auth.resetPasswordForEmail(...)` directly from UI/auth context
- `toAgorot`, `toShekel`, `coerceAgorot`, `formatCurrency`
- `downloadExcel` in [`../../src/lib/excel-download.js`](../../src/lib/excel-download.js) for every Excel file the browser creates
- `readCsvFile` in [`../../src/lib/csv-decode.js`](../../src/lib/csv-decode.js) for the text of every CSV the user uploads, and `csvCell` in [`../../src/lib/csv-cell.js`](../../src/lib/csv-cell.js) for a CSV the browser writes. **Why:** a Hebrew Excel saves CSV as windows-1255, and free text that starts with `=` runs as a formula.
- [`../../src/lib/guardian-relationship.js`](../../src/lib/guardian-relationship.js): the options and the label of what a guardian is to a client. **Why:** a screen with its own list showed a code instead of a word.
- `parseDateStrict`, `toISODateString`, `isValidRange`, `isFullMonthRange`
- Dates and time zones: `todayKey`, `localDateKey`, `localTime`, `dateKeyFromCalendarDate`, `addDays`, `firstDayOfMonth`, `formatInstant` and the rest of [`../../src/lib/local-time.js`](../../src/lib/local-time.js) (re-export of the API module; rules in `00-core-rules.md` "Dates and time zones")
- `normalizeDayToken`, `dayLabel`, `daySortValue`
- `formatStudentName`, `formatInstructorName`, `formatName`
- `formatUserAccountName`
- `normalizeAvailabilityWindows`, `getAvailabilitySummary`, `buildAvailabilityTimeSlots`
- `ceilClockTimeToGrid`, `normalizePreferredTimeRangeToGrid` for 15-minute calendar/waiting-list time normalization
- `extractRegistrationTokens`, `extractInvitationToken`, `buildInvitationSearch`
- `findWithLayoutFix`, `fetchWithLayoutFix` in [`../../src/lib/keyboard-layout.js`](../../src/lib/keyboard-layout.js): every search box uses one of them. A search that finds nothing runs again with the Hebrew letters on the same keys ("bugv" finds "נועה").
- WhatsApp message text helpers in [`../../src/lib/whatsapp-message-templates.js`](../../src/lib/whatsapp-message-templates.js) for organization signatures and shared form / waiting-list / reminder wording.

## Known patterns / do not reinvent
- **The product speaks Hebrew.** Every text the product writes and shows or reads out to a user is in Hebrew. This covers admin screens, public forms, error and confirmation messages, loading and empty states, placeholders, tooltips, and accessibility labels such as `aria-label`. **Why:** the users work in Hebrew, and a mixed or English message is a message they cannot act on.
  - **Gender-neutral wording.** Write the Hebrew without gendered verb and adjective forms: a neutral noun or construction ("היעדרות", "ביטול ע"י הלקוח") rather than "לא הגיעה" or "התלמידה משלמת". **Why:** the owner's decision (2026-12-13): the text should fit every user and every student.
  - **Kept as they are:** what the user typed, trade names, and technical identifiers meant to be passed on by the user, such as a support code.
  - **English is allowed** only for technical diagnostics meant explicitly for developers. The rest of the UI stays in Hebrew in developer mode too.
  - **API codes stay stable English** (`snake_case`). How a failed call is shown is the next rule.
  - This is a product rule. It does not set the language of conversations with agents or of development documentation.
- **Showing an error.** One shared behaviour, in [`../../src/lib/error-support.js`](../../src/lib/error-support.js). **Why:** the user should read a useful Hebrew message, and support needs the same few facts every time, without anything internal.
  - **A known error** shows its dedicated Hebrew explanation.
  - **An unmapped error** shows a general Hebrew message, or the wording of the failed action, followed in parentheses by the public error code when one was received, or `(HTTP <status>)` when there is only a status.
  - **A request with no server response** shows the Hebrew connection message.
  - **Never invent a code or a status.**
  - **A saved support code** (`error_id`) is shown only when the server returned one, which means the event was saved. It is an extra field: the public code stays in the title next to it. A public error code is not a support code.
  - **Which server text may be shown is decided by an explicit marker, not by the status, the field or the characters:**
    - a code in `API_ERROR_MESSAGES`;
    - the `message` of a 4xx response whose body carries `message_kind: 'user'`, which the server sets with `withUserMessage(body)` (`api/_shared/user-message.js`) for deliberate Hebrew business copy. Dedicated readers of a refusal (for example `readMissingLessonRate`) use the same check (`serverPublicMessage`);
    - an error the app itself threw.
    - **Never shown, even when it contains Hebrew:** any other server text. That includes an unmarked 4xx `message`, which may be a forwarded exception; any 5xx text; and `details`, `description` or `title`. The user gets the general message with the public code or `(HTTP <status>)` instead.
  - **The public error code** is a `snake_case` value of the response's `message`, `error` or `code` (`publicErrorCode`). Free text, `details`, DB or provider messages are never shown or copied.
  - **"פירוט השגיאה" and "העתקה לשליחה לתמיכה"** come with every error the user may report.
    - Both come from the same fields (`describeError`, `errorDetailRows`, `formatErrorDetailsForCopy`): the failed action, the time, the HTTP status, the public error code and the saved support code, each only when available.
    - Copying works without a support code, and confirms in Hebrew.
    - Never copy or show the error object, the request or response body, user data, tokens, stack traces or DB/provider text.
  - **Keep the error object until the display.**
    - Do not turn it into a string early; that loses the status and the codes.
    - Use `ErrorDetails` (`src/components/ui/ErrorDetails.jsx`) under an `Alert`, or `toast.apiError(error, { action, fallback })`. That toast stays open until the user closes it, so it cannot vanish while being read or copied. One without a support code (the server refused the input) also closes at the next `toast.success`: the user corrected it.
    - A message can be pressed also while a dialog is open, and the press does not close the dialog (`src/components/ui/sonner.jsx`). **Why:** a modal dialog takes the pointer from the rest of the page, and most errors are shown over the dialog that failed.
    - What is wrong with one field is written under that field (`TextField error`), before saving when the screen can know it, and the field gets the focus. A message over the screen is for an error that belongs to no field. Example: `employee-number-errors.js`.
    - At the `catch`, attach the screen's wording with `withErrorContext(error, { action, fallback })`, and store the object. `ErrorMessageText error={error} showDetails` then shows it with the details, and the copied "הודעה" equals the text on screen.
    - Where a screen builds its own text, pass that text as `message` to `ErrorDetails`.
    - `resolveUserErrorMessage(error, '<Hebrew fallback>')` gives the same message as one string.
  - **Branch on the code, not on the text.** The original code stays on the error (`error.code`, `error.apiCode`, `error.publicCode`, `resolveApiErrorMessage(error)`) for consumers that branch on it.
    - For compatibility, an unmapped `snake_case` 4xx code still appears as `error.message`, so do not show `error.message` directly.
    - Add new codes to `API_ERROR_MESSAGES`.
- **Quoting UI names in Hebrew text.** When UI text or UI-writing guidance quotes the name of a button, field or status, use straight double quotes, for example: לחצו על "בטל שיעור". Do not use „…” or “…”. **Why:** one consistent quote character keeps names easy to search and avoids mixed marks in RTL text.
- Default to [`../../src/lib/api-client.js`](../../src/lib/api-client.js) for authenticated requests.
- Public auth-email initiation flows (for example password reset) should still use shared frontend API wrappers rather than direct Supabase email-sending methods, so delivery stays centralized on backend Brevo helpers.
- Personal-account screens should use `AccountContext` + `src/api/me.js`; do not read/write `profiles` directly from page components.
- First-join completion is handled as a blocking account flow, not a loose optional profile form. Reuse [`../../src/features/account/components/AccountProfileForm.jsx`](../../src/features/account/components/AccountProfileForm.jsx) for setup/edit screens before inventing another user-details form.
- `authenticatedFetch` adds the org of this tab as `x-org-id` and a valid token: an expired session is refreshed before the request. Do not build these headers in feature code. A `FormData` body is sent as it is (file upload).
- Prefer [`../../src/hooks/useOrgData.js`](../../src/hooks/useOrgData.js) for org-scoped lists before writing a new fetch hook.
- [`../../src/hooks/useDocuments.js`](../../src/hooks/useDocuments.js) is the hook for document lists, uploads and downloads.
- Money is carried as agorot integers across API/DB boundaries.
- The app font is Assistant (Hebrew and Latin), bundled with the app from the `@fontsource/assistant` package (weights 400, 500, 600 and 700 imported in [`../../src/main.jsx`](../../src/main.jsx); no request to an outside font server, owner decision 2026-12-22). The accessibility "readable font" mode uses Arimo (the open, same-width twin of Arial, which dyslexia style guides and readability research favour; it has Hebrew), bundled the same way from `@fontsource/arimo`; the browser downloads it only while the mode is on. No font comes from an outside server, so the CSP in [`../../public/staticwebapp.config.json`](../../public/staticwebapp.config.json) allows fonts and styles from the app only and set as `sans` and `heading` in [`../../tailwind.config.js`](../../tailwind.config.js) (owner decision 2026-12-22). Keep text weights at `font-bold` (700) or lighter: 800/900 are not loaded, `font-extrabold` / `font-black` make Chrome fake the weight, and the text looks smeared. The pay printouts use installed fonts on purpose ([`../../src/features/finance/components/pay-print-styles.js`](../../src/features/finance/components/pay-print-styles.js)): a web font comes out of "Save as PDF" as drawings, not text.
- `DialogContent` (in [`../../src/components/ui/dialog.jsx`](../../src/components/ui/dialog.jsx)) wraps children in its own scroll container by default. Pass `bare` only when the dialog owns a fixed header / scrolling body / footer layout (see `LessonInstanceDialog`), and give it `hideDefaultClose` when it renders its own close button.
- Sticky dialog actions go in `DialogContent`'s `footer` prop, not inside the scrolling body.
- A `Select` or `Popover` inside a `Dialog`: the shared `PopoverContent` (`src/components/ui/popover.jsx`) already sets `data-scroll-lock-ignore`; a list you render yourself also needs `overflow-y-auto` to scroll. Never wrap an editable `<Input>` in a `PopoverTrigger`; it breaks typing. Trigger with the chevron or a button.
- **Mobile: closing a `Select` can close its `Dialog`.** On real touch devices the `Select` closes before the dialog's `onInteractOutside` runs. Use the delayed-decrement guard (an open-select counter plus an `isClosingSelectRef` flag cleared after 100 ms, checked in `onInteractOutside`), as in [`../../src/features/admin/components/EditStudentModal.jsx`](../../src/features/admin/components/EditStudentModal.jsx). Desktop emulation does not reproduce it; test on a device.
- Do not hand-build repeated WhatsApp wording in page components. Reuse the shared WhatsApp message helpers so organization signatures and invite wording stay consistent across send/resend flows.
- Treat account names as derived values. Use `formatUserAccountName` or the `displayName` returned by `useAccount()` / `fetchMyAccount()`; do not assume `profiles.full_name` exists on the frontend data model.
- `createDataClient` is deprecated/removed in the single-DB model; do not reintroduce tenant client creation on the frontend.

## A failed load is not an empty one
- **Three states.** A block that loads data shows that it is loading, what it loaded, or that the load failed. A failed load never reads as an empty list, "0" or "₪0". Use `useKeyedLoad` ([`../../src/hooks/useKeyedLoad.js`](../../src/hooks/useKeyedLoad.js)): it keeps the answer, the failure and the key they belong to together, and drops the answer of a key that is no longer on screen. Show the failure with [`LoadFailedNotice`](../../src/components/ui/LoadFailedNotice.jsx): one short line and "ניסיון חוזר". **Why:** the office decides on money by what the screen says.

## Saving an edit
- **Send what changed.** An edit form sends only its changed fields (`changedFields` in [`../../src/lib/changed-fields.js`](../../src/lib/changed-fields.js)) with `expected`, their values as loaded. On 409 `record_changed` the typing stays, `rebaseForm` takes the newer values into the fields that were not touched, and the form says which fields changed (`WaitingListPage`, `ServicesPage`). The server side is in [`30`](30-backend-shared-helpers.md) "Known patterns". Students have their own check ([`40`](40-students-and-clients.md)). **Why:** two people edit the same record.
- **A refused form shows where.** `focusFirstInvalidField` ([`../../src/features/forms/lib/focus-invalid.js`](../../src/features/forms/lib/focus-invalid.js)) moves to the first field marked `aria-invalid` or `data-invalid`. **Why:** on a phone the message may be off screen.

## Overlapping requests and unsaved typing
- **Screen width in code.** Use CSS breakpoints; when a component must know the width, `useMediaQuery` ([`../../src/hooks/use-media-query.js`](../../src/hooks/use-media-query.js)).
- **A list with details beside it** takes turns on a narrow screen: the list, or the chosen item with `BackToListButton`. Use `useListDetail(param, query)` ([`../../src/hooks/useListDetail.js`](../../src/hooks/useListDetail.js)): the open item is in the address, so the back gesture returns to the list and a reload stays on the item. Do not put the details under the list and scroll to them.
- **Side space on a phone** comes from the outer `PageLayout` only; a card takes its padding and title size from `--card-space` and `--card-title` (`src/index.css`), so set those variables rather than a responsive `p-*` on a shared card.
- **Only the newest answer counts.** A load that can run again before the first one ends (search, month, filter, another record) uses `useLatestRequest` ([`../../src/hooks/useLatestRequest.js`](../../src/hooks/useLatestRequest.js)): `const isCurrent = latest.begin()` before the load, `if (!isCurrent()) return` after each await. **Why:** a late answer would show one record or month under the title of another.
- **Closing a form with unsaved typing asks first.** Dialogs with a form use `useDiscardGuard` ([`../../src/hooks/useDiscardGuard.jsx`](../../src/hooks/useDiscardGuard.jsx)): X, Esc, a click outside and "ביטול" all call `requestClose`. It also registers the form in [`../../src/lib/unsaved-changes.js`](../../src/lib/unsaved-changes.js), which the menu links, the browser leave prompt and an ended session read. A page with a form of its own registers with `setUnsavedChanges(key, isDirty)`. **Why:** one stray tap must not delete a written report.
- **The back button asks too** ([`../../src/lib/back-guard.js`](../../src/lib/back-guard.js)), for every form that is registered. It is installed in `main.jsx` before the router, which would otherwise leave the page first.
- **A page that was left is released** ([`../../src/lib/release-page.js`](../../src/lib/release-page.js)). An open dialog or menu blocks clicks on the rest of the page with a style on the body; leaving the page while one is still closing can keep that style. `AppShell` clears it after every navigation, when nothing is open.
- **The user guide follows the screens** ([`../../src/features/guide/content.js`](../../src/features/guide/content.js), address `/guide`). It quotes the words of the screens and shows pictures of them. A change of a button, a label or a flow that the guide describes changes the topic too, and its picture is taken again ([`../../tests/automatic-tester/guide/README.md`](../../tests/automatic-tester/guide/README.md)). The header button opens it on the topics of the current screen (`screen` of a topic).
- **An action that leaves the page** (a header button, sign-out) goes through `confirmLeave` of [`../../src/hooks/useLeaveGuard.jsx`](../../src/hooks/useLeaveGuard.jsx); a menu link uses `guardedLinkClick` ([`../../src/components/layout/guarded-link.js`](../../src/components/layout/guarded-link.js)).
- **A choice inside a page that replaces what is being edited** (another tab, another row, closing the settings window) goes through the same `confirmLeave`, and the form registers with `setUnsavedChanges`. Choosing what is already open does nothing. **Why:** a list that was emptied without being read again is saved as an empty list.

## Pages, crashes and the menu
- **A page is loaded when it is opened.** A new route in [`../../src/main.jsx`](../../src/main.jsx) uses `lazyPage(() => import('...'))` ([`../../src/lib/lazy-page.jsx`](../../src/lib/lazy-page.jsx)). A page file that is missing after a deploy reloads the tab once ([`../../src/lib/chunk-reload.js`](../../src/lib/chunk-reload.js)), never with unsaved typing. **Why:** otherwise a phone downloads the whole product before the first screen.
- **A crash shows a message, not a blank page.** [`../../src/components/AppErrorBoundary.jsx`](../../src/components/AppErrorBoundary.jsx) wraps the app, the page inside `AppShell` (the menu stays) and the page inside the admin console. It reports the `ui_crash` analytics event with the error type, code position and route, never the error's text. **Why:** the text can hold a person's details.
- **The menu is one list** for the side menu and the phone: [`../../src/components/layout/nav-items.js`](../../src/components/layout/nav-items.js). An item names who the server lets use the page.
- **Dialogs return focus** to the control that opened them; `Dialog`, `AlertDialog` and `Sheet` do it by themselves ([`../../src/components/ui/helpers/useFocusReturn.js`](../../src/components/ui/helpers/useFocusReturn.js)). A text input with a list under it takes its keyboard use from [`../../src/components/ui/helpers/useListKeyboard.js`](../../src/components/ui/helpers/useListKeyboard.js).
