/* eslint-env node */
/**
 * The account form of an invited employee, against a real database (local Supabase stack): GET me
 * suggests the name and phone of the employee file of a pending invitation, saves nothing, and suggests
 * nothing to another address, after the invitation ended, or when the account is already complete.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, describe, it } from 'node:test';

import me from '../../api/me/index.js';
import { admin, call, cleanup, insertRows, seedMember, seedOrg } from './students-fixture.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';

let org;
let invited;
let invitation;
const load = async (user) => {
  const answer = await call(me, user, 'GET');
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  return answer.body.setup_suggestions ?? null;
};
const setInvitation = async (change) => {
  const { error } = await admin.from('org_invitations').update(change).eq('id', invitation.id);
  assert.equal(error, null);
};

before(async () => {
  org = await seedOrg('setup-suggestions');
  invited = await seedMember(org, 'member', 'setup-suggestions-invited');
  const { data: user } = await admin.auth.admin.getUserById(invited.userId);
  await admin.from('org_memberships').delete().eq('org_id', org.orgId).eq('user_id', invited.userId);
  const { data, error } = await admin.from('org_invitations').insert({
    org_id: org.orgId, email: user.user.email, role: 'member', invited_by: org.userId,
    token: randomBytes(16).toString('hex'), expires_at: new Date(Date.now() + 3600_000).toISOString(),
  }).select().single();
  assert.equal(error, null, error?.message);
  invitation = data;
  await insertRows('Employees', [{
    org_id: org.orgId, employee_id: '1', first_name: 'נועה', last_name: 'שדה', phone: '0521234567',
    metadata: { invitation_pending: { invitation_id: invitation.id } },
  }]);
});
after(() => cleanupTestOrgs(cleanup));

describe('setup suggestions', () => {
  it('are the name and phone that the farm wrote, and are not saved', async () => {
    assert.deepEqual(await load(invited), { first_name: 'נועה', last_name: 'שדה', phone: '0521234567' });
    const { data } = await admin.from('profiles').select('first_name, phone').eq('id', invited.userId).single();
    assert.ok(!data.first_name && !data.phone);
  });

  it('go only to the invited address, while the invitation is open', async () => {
    assert.equal(await load(await seedMember(org, 'member', 'setup-suggestions-other')), null);
    await setInvitation({ expires_at: new Date(Date.now() - 1000).toISOString() });
    assert.equal(await load(invited), null);
    await setInvitation({ expires_at: new Date(Date.now() + 3600_000).toISOString(), status: 'revoked' });
    assert.equal(await load(invited), null);
  });
});
