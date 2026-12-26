import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import contactRequest from './index.js';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

/** Sends the form, with a database that already holds `lastHour` requests. Returns the status and what was called. */
async function submit(body, { lastHour = 1 } = {}) {
  const calls = { saved: 0, mails: 0 };
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input?.url || input);
    const method = String(init.method || input?.method || 'GET').toUpperCase();
    if (!url.startsWith('http://db.test')) {
      calls.mails += 1;
      return new Response(JSON.stringify({ messageId: 'm' }), { status: 201, headers: { 'content-type': 'application/json' } });
    }
    if (method === 'HEAD') return new Response(null, { status: 200, headers: { 'content-range': `*/${lastHour}` } });
    if (method === 'POST' && url.includes('/contact_requests')) calls.saved += 1;
    return new Response(method === 'GET' ? '[]' : '', { status: method === 'GET' ? 200 : 201, headers: { 'content-type': 'application/json' } });
  };
  const context = {
    env: { SUPABASE_URL: 'http://db.test', SUPABASE_SERVICE_ROLE_KEY: 'service', BREVO_API_KEY: 'mail', BREVO_SENDER_EMAIL: 'from@example.com' },
    log: Object.assign(() => {}, { error() {}, warn() {}, info() {} }),
    res: null,
  };
  await contactRequest(context, { method: 'POST', headers: {}, body });
  return { status: context.res.status, ...calls };
}
const form = { name: 'דנה', org_name: 'חווה', email: 'dana@example.com', message: 'שלום' };

test('a request is saved and one mail tells about it', async () => {
  assert.deepEqual(await submit(form), { status: 200, saved: 1, mails: 1 });
});

test('in a flood of requests they are still saved, and send no more mails', async () => {
  assert.deepEqual(await submit(form, { lastHour: 21 }), { status: 200, saved: 1, mails: 0 });
});

test('a body that is too large is refused also without a length header', async () => {
  assert.deepEqual(await submit({ ...form, message: 'א'.repeat(9000) }), { status: 413, saved: 0, mails: 0 });
});
