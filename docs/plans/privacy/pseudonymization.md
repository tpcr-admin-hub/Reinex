# Pseudonymization (Right to be Forgotten) — Architecture Blueprint

**Status:** Specification locked — implementation approved (Encrypted Bucket model, revised 2026-05-04c).  
**Scope:** Backend endpoint, data model changes, read-layer contract, guardian edge case, UI sketch.

---

## 1. Goals & Compliance Context

The rules in force are in [`95-system-admin-console.md`](../../project-rules/95-system-admin-console.md) "Sealing, recovery and legal hold"; this document explains the model. Israeli law in force has no general right to erasure: a person may ask to correct or delete data that is incorrect, incomplete, unclear or out of date, and the controller checks yearly that it holds no excess data ([research](../../research/israel-privacy-and-retention.md)). Sealing is a restricted archive, not a deletion and not anonymisation.

We cannot delete historical financial and attendance records (legal retention requirement). The solution is **Searchable Encrypted-Bucket Pseudonymization**: collect all sensitive fields into a single JSON object, AES-256-GCM-encrypt the serialized string, and store the ciphertext in a single `pii_encrypted_data text` column. The original sensitive columns are NULLed. `first_name` and `last_name` remain plaintext on all tables, so students stay visible and searchable in rosters, lesson reports, and financial logs. The encrypted bucket preserves re-identification capability for court orders or regulatory access.

---

## 2. Affected Data

### 2.1 Primary PII tables

**Encrypted Bucket strategy:** All sensitive fields per table are collected into a single JSON object, serialized, and encrypted as one AES-256-GCM ciphertext stored in `pii_encrypted_data text`. Original sensitive columns are NULLed. Existing column types are never changed.

| Table | Plaintext (retained, untouched) | Bucketed into `pii_encrypted_data` |
|---|---|---|
| `students` | `medical_flags`, `special_rate`, `created_at`, `updated_at` | `notes_internal`, `medical_provider`, `metadata` |
| `client_profiles` | `first_name`, `middle_name`, `last_name`, `default_notification_method`, `tags`, `onboarding_status`, `is_active`, `created_at`, `updated_at` | `identity_number`, `phone`, `email`, `date_of_birth`, `metadata` |
| `guardians` | `first_name`, `middle_name`, `last_name`, `created_at` | `phone`, `email`, `metadata` |

> **Searchability:** Names stay plaintext on all three tables. Records remain findable by name in rosters, lesson reports, and financial audit logs after anonymization.

> **Schema verified 2026-05-04c** — exact column names confirmed from `CREATE TABLE` definitions in `setup-sql.js`:
> - `students`: `notes_internal text`, `medical_provider text`, `metadata jsonb`. No name columns.
> - `client_profiles`: `identity_number text`, `phone text`, `email text`, `date_of_birth date`, `metadata jsonb`. **No `address_line1`** — column does not exist, never did.
> - `guardians`: `phone text`, `email text`, `metadata jsonb`.
> - `date_of_birth` stays `date`. `metadata` stays `jsonb`. Neither column type is changed.
> - `client_profiles.tags` — org-controlled taxonomy, not PII, excluded.
> - `client_profiles.onboarding_status` / `is_active` — operational state, excluded.

### 2.2 Junction / link tables (NOT encrypted, NOT deleted)

| Table | Action |
|---|---|
| `client_guardians` | Preserved; links `client_profile_id ↔ guardian_id`. Guardian anonymization is governed by section 5. |
| `lesson_participants` | Not touched — student_id FK intact for audit/billing. |
| `ledger_transactions` | Not touched — financial retention obligation. |
| `calendar_lesson_instances` | Not touched. |
| `form_submissions` | Out of scope MVP (see section 11). |
| `documents` | Out of scope MVP (see section 11). |

### 2.3 New schema columns

Migrations applied in `src/lib/setup-sql.js` (patches 2026-05-04 and 2026-05-04b):

```sql
-- Patch 2026-05-04:  privacy_status text NOT NULL DEFAULT 'active' on students + client_profiles
--                    INDEX (org_id, privacy_status) on both tables
-- Patch 2026-05-04b: ADD COLUMN pii_encrypted_data text NULL on students, client_profiles, guardians
```

> `privacy_status` is NOT added to `guardians` — their anonymization is a side-effect of the linked student's request (see section 5).
> No existing column types are altered. `date_of_birth` remains `date`. `metadata` remains `jsonb`.

---

## 3. Encryption Scheme

### 3.1 Algorithm

- **Algorithm:** `aes-256-gcm` (Node.js `crypto` built-in)
- **Key:** 32-byte (256-bit) random secret, stored as a 64-character hex string in environment variable `STUDENT_PII_ENCRYPTION_KEY`
- **IV:** 12 random bytes per encryption operation (`crypto.randomBytes(12)`) — **unique per field per call**
- **Auth tag:** 16 bytes, retrieved via `cipher.getAuthTag()` after `cipher.final()`

### 3.2 Stored format

The sensitive fields of a row are one JSON object, encrypted as a **single ciphertext** in `pii_encrypted_data`, and the source columns are NULLed:

```
k1:<key id>:<base64-iv>:<base64-ciphertext>:<base64-authtag>
```

The key id is the first 16 hex characters of the SHA-256 of the key. A value of three parts, without the first two, is also read: each configured key is tried on it. The code is `api/_shared/pii-sealing.js`.

Fields whose value was already `NULL` at time of anonymization are omitted from the bucket object (no point encrypting nulls). `date_of_birth` is serialized as its ISO string (`date.toISOString().split('T')[0]`) before JSON.stringify. `metadata` (jsonb) arrives from Supabase as a parsed object — JSON.stringify before inclusion.

The read layer checks `privacy_status` to decide masking. The ciphertext in `pii_encrypted_data` is **never returned** to API callers.

### 3.3 Decryption

Only `system-admin-client-privacy`, action `recover`: a system admin, a written legal basis, and an audit row written before the details are returned. It changes no row.

### 3.4 Key management

| Stage | Approach |
|---|---|
| MVP | `STUDENT_PII_ENCRYPTION_KEY` env var in `local.settings.json` / Azure Function App Settings |
| Post-MVP | Migrate key to Azure Key Vault. Key is never stored in source control or DB. |

**Key rotation:** the replaced key moves to `STUDENT_PII_ENCRYPTION_KEY_OLD`, which only opens. No re-encryption is needed. Steps: [`lost-key.md`](../../runbooks/lost-key.md).

**Key loss = permanent data loss.** Azure Key Vault backup is mandatory before any rotation or key deletion.

---

## 4. Eligibility Check

Before executing pseudonymization, the system must verify:

| Check | Pass condition | Error code |
|---|---|---|
| Student exists in org | Row found in `students` with `org_id = orgId` | `student_not_found` |
| Readable details are left | At least one row of the client is not fully sealed | `already_anonymized` |
| No legal hold | `client_profiles.legal_hold_at` is null | `legal_hold_active` |
| Zero outstanding balance | `snapshot.summary.balance === 0` (agorot — exact zero) | `outstanding_balance` |
| Student is not active | Either policy allows anonymizing active students, OR `is_active = false` on `client_profiles`. See note below. |  `student_is_active` |

**Active student gate — LOCKED:** Option B is enforced. The `client_profiles.is_active` field must be `false` before pseudonymization is permitted. This prevents accidental erasure of currently-enrolled students and creates an explicit paper trail (deactivate first, then request erasure).

Balance check implementation:

```js
// Uses existing helper from api/_shared/student-billing.js
const snapshot = await fetchBillingSnapshot(tenantClient, { orgId, studentId });
if (snapshot.summary.balance !== 0) {
  throw { code: 'outstanding_balance', balance: snapshot.summary.balance };
}
```

---

## 5. Guardian Edge Case

Guardians can be linked to **multiple students** via the `client_guardians` junction table. Three scenarios:

### 5.1 Guardian linked only to this student (sole link)

The guardian has no remaining active links after this student is anonymized.  
**Action:** Encrypt guardian `phone` and `email` only. `first_name`, `middle_name`, `last_name` remain plaintext (same searchability rationale as profiles). Preserve the `client_guardians` junction row (referential integrity).

### 5.2 Guardian linked to multiple students (shared guardian)

The guardian has at least one other `client_profile_id` link that is NOT anonymized.  
**Action:** Do NOT encrypt the guardian row. Document the decision in the audit log. The guardian will be anonymized when the last linked active student is anonymized (cascade policy).

### 5.3 Implementation check

```js
// Pseudocode
const { data: links } = await client
  .from('client_guardians')
  .select('client_profile_id, client_profile:client_profiles(privacy_status)')
  .eq('guardian_id', guardianId)
  .eq('org_id', orgId);

const otherActiveLinks = links.filter(
  (l) => l.client_profile_id !== targetClientProfileId
       && l.client_profile?.privacy_status === 'active'
);

if (otherActiveLinks.length === 0) {
  // encrypt guardian PII
} else {
  // skip — log reason: 'guardian_has_other_active_links'
}
```

---

## 6. Execution Flow

### 6.1 New backend endpoint

**Route:** `POST /api/system-admin-pseudonymize`  
**File:** `api/system-admin-pseudonymize/index.js` + `function.json`  
**Auth:** `ensureSystemAdmin(req, client, authorization, { context })` — AAL2 + `is_system_admin`

### 6.2 Request body

```json
{
  "student_id": "<uuid>",
  "org_id": "<uuid>",
  "reason": "Subject erasure request #2025-04-001",
  "actor_confirmation": "I confirm sealing this client"
}
```

### 6.3 Execution

1. Authorise the system admin, validate the ids, the reason (no identity number, phone or email) and the confirmation phrase.
2. Read the key. Without a valid key nothing is sealed.
3. Load the student, the client profile and the guardians, and run the checks of section 4.
4. Encrypt every row that still has readable details. A guardian with another client that is not sealed is left as is.
5. Write all of them with `seal_client_pii`.
6. Audit `student.pseudonymized` with ids, the reason and the key id.

### 6.4 Atomicity

`seal_client_pii` runs in one transaction. It locks each row, compares it with what the endpoint read, and raises `seal_conflict`, `legal_hold_active` or `client_not_found`: then no row changes. A client whose rows are only partly sealed is completed by the same request.

---

## 7. Read-Layer Contract

All API endpoints that return student or client_profile data MUST check `privacy_status` and mask accordingly. This is the **most critical change** for system correctness.

### 7.1 Masking rules

When `privacy_status = 'anonymized'`, the source columns are already NULL in the database (NULLed by the anonymize endpoint). The read layer additionally ensures `pii_encrypted_data` is never exposed in API responses.

| Column | Value returned to caller | Notes |
|---|---|---|
| `first_name` | **real value** | Plaintext — never touched |
| `middle_name` | **real value** | Plaintext — never touched |
| `last_name` | **real value** | Plaintext — never touched |
| `identity_number` | `null` | Bucketed and NULLed at source |
| `date_of_birth` | `null` | Bucketed and NULLed at source |
| `phone` | `null` | Bucketed and NULLed at source |
| `email` | `null` | Bucketed and NULLed at source |
| `notes_internal` | `null` | Bucketed and NULLed at source |
| `medical_provider` | `null` | Bucketed and NULLed at source |
| `metadata` | `null` | Bucketed and NULLed at source |
| `pii_encrypted_data` | **never selected** | Omit from all SELECT queries in read endpoints |

Names (`first_name`, `last_name`, `middle_name`) pass through unchanged on all tables. `default_notification_method` is operational state — not bucketed, not masked.

### 7.2 Where to apply

At minimum, masking must be applied in:
- `mergeStudentWithClientProfile()` in `api/students-list/index.js`
- Any endpoint that selects directly from `client_profiles` (e.g., `api/client-profiles/`, calendar endpoints that hydrate participant names)
- The guardian serializer in `api/guardians/index.js`

A shared helper `maskIfAnonymized(profileRow)` should be created in `api/_shared/client-profiles.js` to centralize this logic.

### 7.3 Search impact

Name searches (`first_name`, `last_name`) continue to work on anonymized records — names are plaintext. Sensitive field searches (`phone`, `email`, `identity_number`) will NOT match anonymized records since those columns contain ciphertext.

Anonymized records:
- MUST appear in roster/list endpoints with **their real name**.
- MUST be filterable by `student_id` for billing/attendance purposes.
- Phone/email autocomplete searches will not surface anonymized records — this is correct behavior.

---

## 8. Environment Variable

Add to `api/local.settings.example.json`:

```json
{
  "STUDENT_PII_ENCRYPTION_KEY": "REPLACE_WITH_64_HEX_CHARS_32_RANDOM_BYTES"
}
```

Generate a key: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`

---

## 9. UI Plan (to be implemented separately)

System admin console → Organizations → the organization → **Privacy**: find a client by name, place or release a legal hold, seal, and recover. Each action asks for a reason; sealing also asks to type the confirmation phrase.

---

## 10. Risks and Mitigations

| Risk | Mitigation |
|---|---|
| Key loss = permanent unrecoverable data | Mandatory Azure Key Vault backup before any key rotation or deletion. Document in runbook. |
| Sealing a row twice | The older ciphertext is kept inside the new one, and recovery returns both. |
| Partial failure | One transaction: all rows or none. |
| Read-layer misses (new endpoints added later) | `maskIfAnonymized` shared helper + CI lint rule checking that any `client_profiles` select includes `privacy_status`. |
| Guardian still searchable after student anonymized | Sole-link check ensures guardian row is encrypted in the same call. |
| Financial records expose name via JOIN | `ledger_transactions` does not store names — only FK IDs. Read-layer masking covers the join at response-build time. |
| Personal data in the audit log | The entry holds ids and field names; the name stays readable in `client_profiles`. |

---

## 11. Out of Scope — MVP

The following are explicitly excluded from the initial implementation and tracked as follow-up:

- **`form_submissions`** — May contain free-text PII in JSON bodies. Requires field-level schema analysis before masking can be applied safely.
- **`documents`** (Supabase Storage) — Binary files (PDFs, images). Full file deletion or re-upload with redacted content is required. Complex; deferred.
- **Standalone guardian erasure requests** — No direct subject access right for a guardian without an associated student request in current data model. Deferred.
- **Bulk / batch anonymization** — Process multiple students in one API call. Deferred.

---

## 12. Resolved Decisions (Locked 2026-05-04)

| # | Question | Decision |
|---|---|---|
| 1 | Active student gate | **Option B approved.** `client_profiles.is_active` must be `false` before pseudonymization. |
| 2 | `notes` vs `notes_internal` on `students` | **Schema confirmed:** only `notes_internal` exists. `notes` is a legacy dead column reference in the API. Only `notes_internal` is encrypted. |
| 3 | `client_profiles.metadata` encryption | **Approved (revised 2026-05-04c).** `metadata` is included in the encrypted bucket as a JSON-serialized string. The `metadata` column type stays `jsonb` — it is NULLed after bucket encryption. No type migration. |
| 6 | Pseudonymization model | **Encrypted Bucket model adopted (2026-05-04c).** All sensitive fields per table are collected into a single JSON object, encrypted as one AES-256-GCM ciphertext, stored in `pii_encrypted_data text`. `first_name`/`last_name`/`middle_name` stay plaintext on all tables. No existing column types are changed. `address_line1` does not exist in schema and is excluded. |
| 4 | The name in the audit log | Ids only: the name stays readable in `client_profiles` (replaces the 2026-05-04 decision to store `original_name`). |
| 5 | Endpoint naming | **`system-admin-pseudonymize`** — consistent with the existing system-admin prefix convention. |
