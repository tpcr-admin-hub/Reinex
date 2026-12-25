/* eslint-env node */
/**
 * Every setting the product reads from its environment: the one list. /api/health/ready checks it, and
 * env-contract.test.js fails when code reads a setting that is not here or the local example misses one.
 *
 * need: 'required'     a deployment is not ready without it
 *       'recommended'  the feature named in `for` does not work without it
 *       'optional'     has a default, or is needed only for a while
 *       'local'        never in a deployment
 *       'platform'     set by Azure
 *       'build'        read by the frontend build, not by the API
 * aliases: older names that are still read, in this order after the name itself. New settings get none.
 * format: 'url' (https, or http on this machine), 'hex64' (32 bytes), 'min32' (32 characters or more).
 */
const setting = (name, need, purpose, extra = {}) => Object.freeze({ name, need, for: purpose, aliases: [], ...extra });

export const ENV_CONTRACT = Object.freeze([
  setting('SUPABASE_URL', 'required', 'the database', {
    format: 'url', aliases: ['APP_CONTROL_DB_URL', 'APP_SUPABASE_URL', 'VITE_APP_SUPABASE_URL', 'VITE_SUPABASE_URL'],
  }),
  setting('SUPABASE_SERVICE_ROLE_KEY', 'required', 'the database, from the API', {
    aliases: ['APP_CONTROL_DB_SERVICE_ROLE_KEY', 'APP_SUPABASE_SERVICE_ROLE'],
  }),
  setting('SUPABASE_ANON_KEY', 'required', 'sign-in, from the browser', {
    aliases: ['APP_CONTROL_DB_ANON_KEY', 'APP_SUPABASE_ANON_KEY', 'VITE_APP_SUPABASE_ANON_KEY', 'VITE_SUPABASE_ANON_KEY'],
  }),
  setting('APP_PUBLIC_APP_URL', 'required', 'the address in the links the product sends', {
    format: 'url', aliases: ['PUBLIC_APP_URL', 'VITE_PUBLIC_APP_URL', 'VITE_APP_BASE_URL', 'VITE_SITE_URL', 'SITE_URL', 'FRONTEND_URL'],
  }),
  setting('APP_ALLOWED_PUBLIC_ORIGINS', 'required', 'the addresses the product is served from', {
    aliases: ['ALLOWED_PUBLIC_ORIGINS', 'PUBLIC_APP_ALLOWED_ORIGINS'],
  }),

  setting('BACKUP_SERVICE_KEY', 'required', 'starting the backup (the same value is a GitHub secret)', { format: 'min32' }),
  setting('BACKUP_ENCRYPTION_KEY', 'required', 'encrypting and opening backups', { format: 'hex64' }),
  setting('SYSTEM_R2_ENDPOINT', 'required', 'file and backup storage', { format: 'url' }),
  setting('SYSTEM_R2_ACCESS_KEY', 'required', 'file and backup storage'),
  setting('SYSTEM_R2_SECRET_KEY', 'required', 'file and backup storage'),
  setting('SYSTEM_R2_BUCKET_NAME', 'required', 'file and backup storage'),

  setting('SECURITY_ENCRYPTION_SECRET', 'required', 'form access links and the credentials of an org\'s own storage'),
  setting('SECURITY_ENCRYPTION_SECRET_OLD', 'optional', 'reading what the previous secret encrypted, while it is replaced'),
  setting('STUDENT_PII_ENCRYPTION_KEY', 'required', 'sealing a client\'s details', { format: 'hex64' }),
  setting('STUDENT_PII_ENCRYPTION_KEY_OLD', 'optional', 'opening details sealed with replaced keys (comma separated)'),
  setting('ORG_PURGE_CHALLENGE_SECRET', 'recommended', 'the org purge screen', { format: 'min32' }),

  setting('BREVO_API_KEY', 'required', 'sending email', { aliases: ['APP_BREVO_API_KEY'] }),
  setting('BREVO_SENDER_EMAIL', 'required', 'sending email', { aliases: ['APP_BREVO_SENDER_EMAIL'] }),
  setting('BREVO_SENDER_NAME', 'optional', 'the sender name', { aliases: ['APP_BREVO_SENDER_NAME'] }),
  setting('BREVO_BASE_URL', 'optional', 'another Brevo address, for local tests', { format: 'url', aliases: ['APP_BREVO_BASE_URL'] }),
  setting('CONTACT_NOTIFICATION_EMAIL', 'optional', 'who gets the contact requests (default: the sender)', {
    aliases: ['APP_CONTACT_NOTIFICATION_EMAIL'],
  }),

  setting('VITE_POSTHOG_KEY', 'optional', 'usage analytics', { aliases: ['APP_POSTHOG_KEY', 'POSTHOG_KEY', 'POSTHOG_API_KEY'] }),
  setting('VITE_POSTHOG_HOST', 'optional', 'usage analytics', { format: 'url', aliases: ['APP_POSTHOG_HOST', 'POSTHOG_HOST'] }),

  setting('SYSTEM_ADMIN_ALLOW_WITHOUT_MFA', 'local', 'the system admin console without MFA'),

  setting('AZURE_FUNCTIONS_ENVIRONMENT', 'platform', 'telling a deployment from a local host'),
  setting('FUNCTIONS_EXTENSION_VERSION', 'platform', 'the system admin health screen'),
  setting('WEBSITE_HOSTNAME', 'platform', 'the system admin health screen'),
  setting('WEBSITE_INSTANCE_ID', 'platform', 'the system admin health screen'),
  setting('WEBSITE_SITE_NAME', 'platform', 'the system admin health screen'),
  setting('NODE_ENV', 'platform', 'library behaviour'),

  setting('VITE_FULLCALENDAR_SCHEDULER_LICENSE_KEY', 'build', 'the calendar licence'),
]);

const FORMATS = {
  hex64: (value) => /^[0-9a-f]{64}$/i.test(value),
  min32: (value) => value.length >= 32,
  url: (value) => {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname));
    } catch {
      return false;
    }
  },
};

export function readSetting(env, { name, aliases }) {
  for (const key of [name, ...aliases]) {
    const value = typeof env?.[key] === 'string' ? env[key].trim() : '';
    if (value) return value;
  }
  return '';
}

/**
 * The names (never the values) of the settings of one need that are missing or have the wrong format.
 */
export function findSettingProblems(env, need = 'required') {
  const problems = { missing: [], invalid: [] };
  for (const item of ENV_CONTRACT) {
    if (item.need !== need) continue;
    const value = readSetting(env, item);
    if (!value) problems.missing.push(item.name);
    else if (item.format && !FORMATS[item.format](value)) problems.invalid.push(item.name);
  }
  return problems;
}
