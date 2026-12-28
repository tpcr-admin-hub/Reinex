import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildAuthorizationDraft,
  buildEmptyAuthorizationForm,
  buildFormFromAuthorization,
  isAuthorizationFormEdited,
  restoreAuthorizationDraft,
  splitTracksByProvider,
} from '../src/features/students/utils/hmo-authorization-form.js';

const row = {
  id: 'authorization-1',
  provider_track_id: 'track-1',
  authorized_lessons: 12,
  covered_customer_charge_amount: 5000,
  valid_from: '2026-12-01',
  status: 'active',
  updated_at: '2026-12-01T10:00:00+00:00',
};
const opened = buildFormFromAuthorization(row);

describe('the draft of an HMO authorization form', () => {
  it('a form that was only opened, or typed back to the same value, leaves no draft', () => {
    assert.equal(buildAuthorizationDraft(opened, opened, row.updated_at), null);
    assert.equal(buildAuthorizationDraft({ ...opened, authorizedLessons: '12', coveredCustomerChargeAmount: '50' }, opened, row.updated_at), null);
    assert.equal(buildAuthorizationDraft(buildEmptyAuthorizationForm(), buildEmptyAuthorizationForm(), ''), null);
  });

  it('an edited form comes back with its amounts', () => {
    const edited = { ...opened, authorizedLessons: '20', coveredInsurerClaimAmount: 80.5 };
    const draft = JSON.parse(JSON.stringify(buildAuthorizationDraft(edited, opened, row.updated_at)));
    assert.deepEqual(restoreAuthorizationDraft(draft, opened, row.updated_at), edited);
  });

  it('a draft written on an older version of the authorization is dropped', () => {
    const draft = buildAuthorizationDraft({ ...opened, authorizedLessons: '20' }, opened, row.updated_at);
    const saved = { ...row, authorized_lessons: 15, updated_at: '2026-12-05T10:00:00+00:00' };
    assert.equal(restoreAuthorizationDraft(draft, buildFormFromAuthorization(saved), saved.updated_at), null);
  });

  it('a stored value that is not a draft is dropped', () => {
    assert.equal(restoreAuthorizationDraft(null, opened, row.updated_at), null);
    assert.equal(restoreAuthorizationDraft({ ...opened, notes: 'x' }, opened, row.updated_at), null);
    assert.equal(isAuthorizationFormEdited({ ...opened, notes: 'x' }, opened), true);
  });
});

describe('the tracks offered for a new authorization', () => {
  const tracks = [['a', 'p1', 'כללית'], ['b', 'p2', 'מכבי'], ['c', 'p1', 'כללית']]
    .map(([id, providerId, name]) => ({ id, provider: { id: providerId, name } }));
  const ids = (medicalProvider) => {
    const { own, others } = splitTracksByProvider(tracks, medicalProvider);
    return [own, others].map((list) => list.map((track) => track.id).join(''));
  };

  it('puts the tracks of the provider on the student card apart, by id or by name', () => {
    assert.deepEqual(ids('p1'), ['ac', 'b']);
    assert.deepEqual(ids('מכבי'), ['b', 'ac']);
  });

  it('offers every track when the card has no provider, or one without tracks', () => {
    assert.deepEqual(ids(''), ['', 'abc']);
    assert.deepEqual(ids('p9'), ['', 'abc']);
  });
});
