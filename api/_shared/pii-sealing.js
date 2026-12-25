/* eslint-env node */
/**
 * Sealing a client's sensitive details, and reading them back for a legal demand.
 *
 * Sealing collects the sensitive columns of a row into one JSON object, encrypts it (AES-256-GCM)
 * into pii_encrypted_data and empties the columns. Names stay readable, so the record can still be
 * found. It is a restricted archive, not a deletion: openClientDetails returns the original values.
 *
 * Stored value: k1:<key id>:<iv>:<ciphertext>:<auth tag> (base64). The key id is derived from the
 * key itself, so a value always says which key opens it. STUDENT_PII_ENCRYPTION_KEY seals;
 * STUDENT_PII_ENCRYPTION_KEY_OLD (comma-separated) holds replaced keys and only opens. A value
 * sealed before key ids existed has three parts, and each configured key is tried on it.
 */
import crypto from 'node:crypto';
import { normalizeString, withOrgScope } from './org-bff.js';
import { selectInChunks } from './query-chunks.js';

/** The columns sealed in each table. seal_client_pii (database/setup-sql.js) empties the same ones. */
export const SEALED_FIELDS = Object.freeze({
  students: Object.freeze(['notes_internal', 'medical_provider', 'metadata']),
  client_profiles: Object.freeze(['identity_number', 'phone', 'email', 'date_of_birth', 'metadata']),
  guardians: Object.freeze(['phone', 'email', 'metadata']),
});

const JSON_FIELDS = new Set(['metadata']);
const FORMAT = 'k1';
// Values sealed earlier for a row that was filled in again after sealing: the older ciphertext is
// kept inside the new one, so sealing twice loses nothing.
const EARLIER = '_earlier';

export const PII_ERRORS = Object.freeze({
  KEY_NOT_CONFIGURED: 'pii_key_not_configured',
  KEY_MISSING: 'pii_key_missing',
  UNREADABLE: 'pii_data_unreadable',
});

export class PiiSealingError extends Error {
  constructor(code, { keyId = null } = {}) {
    super(code);
    this.code = code;
    this.keyId = keyId;
  }
}

function parseKey(value) {
  if (!/^[0-9a-f]{64}$/i.test(value)) throw new PiiSealingError(PII_ERRORS.KEY_NOT_CONFIGURED);
  const key = Buffer.from(value, 'hex');
  return { id: crypto.createHash('sha256').update(key).digest('hex').slice(0, 16), key };
}

/** { current, all }: the sealing key and every key that can open. A malformed key throws. */
export function readPiiKeys(env) {
  const currentValue = normalizeString(env?.STUDENT_PII_ENCRYPTION_KEY);
  const oldValues = normalizeString(env?.STUDENT_PII_ENCRYPTION_KEY_OLD).split(',').map((value) => value.trim()).filter(Boolean);
  if (!currentValue) throw new PiiSealingError(PII_ERRORS.KEY_NOT_CONFIGURED);
  const current = parseKey(currentValue);
  return { current, all: [current, ...oldValues.map(parseKey)] };
}

function encrypt({ id, key }, plaintext) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return [FORMAT, id, ...[iv, body, cipher.getAuthTag()].map((part) => part.toString('base64'))].join(':');
}

function decryptWith(key, parts) {
  const [iv, body, tag] = parts.map((part) => Buffer.from(part, 'base64'));
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  decipher.setAuthTag(tag);
  return JSON.parse(Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8'));
}

function decrypt(keys, stored) {
  const parts = String(stored).split(':');
  let candidates = keys.all;
  let data = parts;
  if (parts.length === 5 && parts[0] === FORMAT) {
    candidates = keys.all.filter((entry) => entry.id === parts[1]);
    if (candidates.length === 0) throw new PiiSealingError(PII_ERRORS.KEY_MISSING, { keyId: parts[1] });
    data = parts.slice(2);
  } else if (parts.length !== 3) {
    throw new PiiSealingError(PII_ERRORS.UNREADABLE);
  }
  for (const { key } of candidates) {
    try {
      return decryptWith(key, data);
    } catch {
      // The auth tag does not match: another key, or a damaged value.
    }
  }
  throw new PiiSealingError(PII_ERRORS.UNREADABLE);
}

function presentFields(table, row) {
  return SEALED_FIELDS[table].filter((field) => row[field] !== null && row[field] !== undefined);
}

/** True when the row has a sealed value and nothing readable was left or added beside it. */
export function isRowSealed(table, row) {
  return Boolean(row.pii_encrypted_data) && presentFields(table, row).length === 0;
}

/** One entry of seal_client_pii's p_rows. */
export function sealRow(keys, table, row) {
  const values = {};
  for (const field of presentFields(table, row)) {
    values[field] = JSON_FIELDS.has(field) ? JSON.stringify(row[field]) : String(row[field]);
  }
  if (row.pii_encrypted_data) values[EARLIER] = row.pii_encrypted_data;
  const expected = { pii_encrypted_data: row.pii_encrypted_data ?? null };
  for (const field of SEALED_FIELDS[table]) expected[field] = row[field] ?? null;
  return { table, id: row.id, expected, sealed: encrypt(keys.current, JSON.stringify(values)) };
}

/**
 * The readable details of a row: `values` as sealed last, `earlier_values` from sealings before it,
 * and `current_values` still or again in the columns.
 */
export function openRow(keys, table, row) {
  const versions = [];
  let stored = row.pii_encrypted_data;
  while (stored) {
    const { [EARLIER]: earlier, ...sealed } = decrypt(keys, stored);
    versions.push(Object.fromEntries(Object.entries(sealed).map(
      ([field, value]) => [field, JSON_FIELDS.has(field) ? JSON.parse(value) : value],
    )));
    stored = earlier;
  }
  return {
    id: row.id,
    values: versions[0] ?? {},
    earlier_values: versions.slice(1),
    current_values: Object.fromEntries(presentFields(table, row).map((field) => [field, row[field]])),
  };
}

/**
 * A student with their client profile and guardians, sealed values included. Each guardian carries
 * `shared`: linked to another client that is not sealed. Returns null when the student is not in the
 * org; throws a database error.
 */
export async function loadClientForSealing(supabase, orgId, studentId) {
  const { data: student, error } = await withOrgScope(supabase, 'students', orgId)
    .select(`id, client_profile_id, privacy_status, pii_encrypted_data, ${SEALED_FIELDS.students.join(', ')}`)
    .eq('id', studentId)
    .maybeSingle();
  if (error) throw error;
  if (!student) return null;
  if (!student.client_profile_id) return { student, profile: null, guardians: [] };

  const { data: profile, error: profileError } = await withOrgScope(supabase, 'client_profiles', orgId)
    .select(`id, first_name, middle_name, last_name, privacy_status, legal_hold_at, pii_encrypted_data, ${SEALED_FIELDS.client_profiles.join(', ')}`)
    .eq('id', student.client_profile_id)
    .maybeSingle();
  if (profileError) throw profileError;
  if (!profile) return { student, profile: null, guardians: [] };

  const { data: links, error: linksError } = await withOrgScope(supabase, 'client_guardians', orgId)
    .select(`relationship, guardian:guardians(id, first_name, middle_name, last_name, pii_encrypted_data, ${SEALED_FIELDS.guardians.join(', ')})`)
    .eq('client_profile_id', profile.id)
    .order('id');
  if (linksError) throw linksError;

  const linked = (links || []).filter((link) => link.guardian);
  const { data: otherLinks, error: otherLinksError } = await selectInChunks(
    () => withOrgScope(supabase, 'client_guardians', orgId)
      .select('guardian_id, client_profile:client_profiles(privacy_status)')
      .neq('client_profile_id', profile.id),
    'guardian_id',
    linked.map((link) => link.guardian.id),
  );
  if (otherLinksError) throw otherLinksError;
  const shared = new Set(otherLinks
    .filter((link) => link.client_profile?.privacy_status !== 'anonymized')
    .map((link) => link.guardian_id));

  return {
    student,
    profile,
    guardians: linked.map((link) => ({ ...link.guardian, relationship: link.relationship, shared: shared.has(link.guardian.id) })),
  };
}

/** The rows of a client that still hold readable details: all of them, or what a stopped sealing left. */
export function rowsToSeal(keys, { student, profile, guardians }) {
  return [
    ['students', student],
    ['client_profiles', profile],
    ...guardians.filter((guardian) => !guardian.shared).map((guardian) => ['guardians', guardian]),
  ]
    .filter(([table, row]) => !isRowSealed(table, row))
    .map(([table, row]) => sealRow(keys, table, row));
}

/** Everything the client's rows hold, sealed or not, for a legal demand. Throws PiiSealingError. */
export function openClientDetails(keys, { student, profile, guardians }) {
  const withName = (table, row) => ({
    first_name: row.first_name, middle_name: row.middle_name, last_name: row.last_name, ...openRow(keys, table, row),
  });
  return {
    student: openRow(keys, 'students', student),
    client: withName('client_profiles', profile),
    guardians: guardians.map((guardian) => ({ relationship: guardian.relationship, ...withName('guardians', guardian) })),
  };
}

/**
 * True when free text carries an identity number, a phone or an email. The reasons a system admin
 * writes are kept in audit_log for years, so they name the case and not the person.
 */
export function hasPersonalIdentifiers(text) {
  return /\d{9}|\b0\d{1,2}-?\d{7}\b|[^\s@]+@[^\s@]+\.[^\s@]+/.test(String(text || ''));
}
