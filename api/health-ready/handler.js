/* eslint-env node */
/**
 * GET /api/health/ready — for an external uptime monitor. 200 when this deployment can serve, 503 when
 * not. Anyone may call it, so the answer is one generic code; which setting, migration or how many
 * orgs is in the support record (error_events). GET /api/health is the light check: it reads nothing.
 *
 * The result is kept for a minute and simultaneous calls share one check, so many calls cost the
 * database no more than one and write no more than one support record a minute.
 */
import { respondWithTracking } from '../_shared/error-events.js';
import { readEnv, respond } from '../_shared/org-bff.js';
import { getSupabaseAdminClient } from '../_shared/supabase-admin.js';
import { evaluateReadiness } from './readiness.js';

const RESULT_TTL_MS = 60 * 1000;
const HEADERS = { 'Cache-Control': 'no-store' };

export function createHandler({ evaluate = evaluateReadiness, clock = Date.now } = {}) {
  let current = null;

  return async function healthReady(context, req) {
    const env = readEnv(context);
    const client = getSupabaseAdminClient(env);
    const first = !current || clock() - current.startedAt >= RESULT_TTL_MS;
    if (first) current = { startedAt: clock(), result: evaluate({ env, client }), savedCode: null };
    const check = current;
    const result = await check.result;
    if (result.ready) return respond(context, 200, { message: 'ready' }, HEADERS);

    if (first) {
      const answer = respondWithTracking(context, req, client, 503, { message: result.code }, { error: result.detail, headers: HEADERS });
      check.savedCode = answer.then(() => JSON.parse(context.res.body).error_id ?? null, () => null);
      return answer;
    }
    return respondWithTracking(context, req, null, 503, { message: result.code }, {
      error: result.detail, headers: HEADERS, savedCode: await check.savedCode,
    });
  };
}
