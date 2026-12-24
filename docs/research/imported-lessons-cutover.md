# Moving a farm into Reinex: imported lessons and the switch date
Status: current (a proposal; the owner chooses before anything is built, issue #61)
Updated: 2026-12-25

## What happens today to an imported past lesson?
**Conclusion:** it is stored as a regular lesson with every participant `scheduled`, and the real outcome is kept aside in the metadata. A past lesson nobody marked counts as attended, so an imported absence or cancellation is charged to the student, uses an HMO lesson, pays the instructor and enters the leave-pay average. No calculation reads the "deferred" flag the import writes. Lesson history is therefore not imported until one of the options below is chosen.
**Evidence:** `api/import-commit-chunk/index.js` (`commitLesson`, `commitLessonParticipant`), `api/_shared/billing-facts.js`, `api/_shared/pay-calculation.js`, issue #61. The owner's direction of 2026-11-22 in that issue: imported lessons count, by their real status, with an "imported" mark and a switch date per organisation.
**Limits:** read in the code, not run on a real export of the previous system.

## Which data is really needed on the first day?
**Conclusion:** clients, guardians, employees, dated rates and prices, active HMO authorizations with how many lessons were already used, the weekly templates, each client's balance, and each employee's leave balance. Past lessons are needed for only three things: the family's and instructor's view of history, the HMO lessons already used, and the average daily pay behind leave pay.
**Evidence:** the calculations named above; `ledger_transactions` already accepts `opening_balance`, and the leave balance already has the reason "מעבר מהמערכת הקודמת".
**Limits:** the accountant should confirm where the months for the leave-pay average come from in the first year.

## What are the options?

| | A. Clean start | B. History to look at | C. History that counts |
|---|---|---|---|
| **What is imported** | Opening balances only; no past lessons | Opening balances, and past lessons as a read-only record | Past lessons by real status, past prices, past payments, past rates |
| **Before the switch date** | Nothing is shown | Lessons are shown with an "imported" mark, and never charge or pay | Everything is calculated |
| **After it** | Live | Live | Live |
| **For** | Fastest. Least that can go wrong. One number per client to check. | Full picture of every client from day one. Money cannot be changed by an import mistake. Can be done after going live, client by client. | One continuous calculation; balances explain themselves lesson by lesson. |
| **Against** | Old lessons are looked up in the previous system | The HMO lessons used and the leave-pay average are entered as opening numbers | Needs complete, correct prices, waivers, HMO claims and payments for every past month. The payments are in a separate spreadsheet. One wrong old price changes a balance today. Slowest by far. |
| **Size** | Small | Medium | Large, and depends on data quality |

**Recommendation: B, built in two steps.**
1. The switch date and the opening numbers (option A). This is enough to start working.
2. The history as a read-only record, added later without touching money.

Option C stays possible: the imported rows keep their real status, so moving the switch date back for one organisation is what would start counting them. That should be offered only after a month in which both systems gave the same totals.

This differs from the direction of 2026-11-22 in one point: before the switch date, imported lessons are shown and counted in attendance numbers, but do not create charges or pay. The issue itself requires that months before the switch are not shown as "to pay".

## How would the switch date work?
**Conclusion (proposed rules):**
- One date per organisation, the first day of a month, so no pay month or HMO month is split.
- Charges, HMO claims and pay are calculated only from that date. A screen for an earlier month says "לפני המעבר ל-Reinex" and not ₪0.
- An opening balance per client, dated the day before; it can be a debt or a credit.
- An HMO authorization gets "lessons used before the switch", which take slots first.
- An employee gets a leave balance, and an average daily pay for leave until Reinex holds enough months of its own.
- An imported lesson stores the real status, and carries the "imported" mark.
- The date can be changed only while no month has been paid or submitted.

## How is trust built before the switch?
**Conclusion:** run one full past month in both systems and compare: each instructor's pay, each HMO's claim, and the balances of about 20 clients of different kinds (private, HMO, sibling, suspended, one-time). Every difference is explained before the date is set. The earliest sensible date is the first day of the month after that comparison passes and a backup was restored successfully.

## What must the owner decide?
1. Option A, B or C (recommended: B in two steps).
2. Is a read-only history enough, or must old lessons also add up to a balance?
3. Who enters the opening balances, and from which date's spreadsheet?
4. How many years back are useful to see (recommended: the current year and the one before)?

## Changes
- 2026-12-25: first version.
