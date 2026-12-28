/** The pure rules of the "שיעור חדש" form: participants, request key, overlaps, price, messages. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  acknowledgedLessonIds,
  createRequestKeeper,
  hasLessonDraft,
  isMissingLessonPrice,
  listParticipantTokens,
  readLessonOverlapRefusal,
  removeParticipant,
  replaceMainParticipant,
  resolveCreateLessonError,
} from './addLessonModel.js';
import { createSupportAwareApiError } from '../../../lib/error-support.js';

describe('the participants of a new lesson', () => {
  const form = { student_ids: ['s1', 's2'], client_profile_ids: ['c1'], service_id: 'x' };

  it('changing the main client keeps everyone who was added', () => {
    assert.deepEqual(listParticipantTokens(replaceMainParticipant(form, 'student:s3')), ['student:s3', 'student:s2', 'client:c1']);
    const withClient = replaceMainParticipant({ student_ids: ['s1'], client_profile_ids: ['c1'] }, 'student:s2');
    assert.deepEqual(withClient, { student_ids: ['s2'], client_profile_ids: ['c1'] });
  });

  it('a person already added is not in the lesson twice, and clearing removes only the main client', () => {
    assert.deepEqual(replaceMainParticipant(form, 'student:s2').student_ids, ['s2']);
    assert.deepEqual(listParticipantTokens(replaceMainParticipant(form, '')), ['student:s2', 'client:c1']);
    assert.deepEqual(replaceMainParticipant({ student_ids: [], client_profile_ids: [] }, 'client:c9'), { student_ids: [], client_profile_ids: ['c9'] });
  });

  it('removes one participant', () => {
    assert.deepEqual(removeParticipant(form, 'client:c1').client_profile_ids, []);
    assert.equal(removeParticipant(form, ''), form);
  });
});

describe('the request key', () => {
  it('the same content keeps its key; other content gets another', () => {
    let count = 0;
    const keyFor = createRequestKeeper(() => `key-${count += 1}`);
    assert.equal(keyFor({ a: 1 }), 'key-1');
    assert.equal(keyFor({ a: 1 }), 'key-1');
    assert.equal(keyFor({ a: 2 }), 'key-2');
  });
});

describe('refusals of a save', () => {
  const overlap = {
    message: 'השיעור לא נשמר: יש שיעור אחר בזמן הזה.', message_kind: 'user', code: 'lesson_overlap',
    conflicts: [{ type: 'instructor_overlap', instance_id: 'l1', message: 'א' }, { type: 'client_profile_overlap', instance_id: 'l1', message: 'ב' }],
  };

  it('reads the overlaps and acknowledges each shown lesson once', () => {
    assert.equal(readLessonOverlapRefusal({ status: 409, data: overlap }), overlap.conflicts);
    assert.equal(readLessonOverlapRefusal({ status: 409, data: { code: 'version_conflict' } }), null);
    assert.equal(readLessonOverlapRefusal(null), null);
    assert.deepEqual(acknowledgedLessonIds([...overlap.conflicts, { type: 'capacity_exceeded' }]), ['l1']);
    assert.deepEqual(acknowledgedLessonIds(null), []);
  });

  it('shows the text of the server, never a code', () => {
    assert.equal(resolveCreateLessonError(createSupportAwareApiError(overlap, 409)), overlap.message);
    const price = { message: 'לשירות אין מחיר בתאריך הזה. יש להקליד מחיר לשיעור.', message_kind: 'user', code: 'missing_direct_client_charge_amount' };
    assert.equal(isMissingLessonPrice({ data: price }), true);
    assert.equal(resolveCreateLessonError(createSupportAwareApiError(price, 400)), price.message);
    assert.match(resolveCreateLessonError(createSupportAwareApiError({ message: 'outside_instructor_service_availability' }, 409)), /שיבוץ חד-פעמי חריג/);
    assert.match(resolveCreateLessonError(createSupportAwareApiError({ message: 'some_new_code' }, 400)), /^יצירת השיעור נכשלה\./);
  });
});

describe('hasLessonDraft', () => {
  const initial = { student_ids: [], client_profile_ids: [], service_id: 'x' };
  it('asks before closing only when something was chosen', () => {
    assert.equal(hasLessonDraft({ form: initial, initial }), false);
    assert.equal(hasLessonDraft({ form: { ...initial, service_id: '' }, initial }), false);
    assert.equal(hasLessonDraft({ form: { ...initial, service_id: 'y' }, initial }), true);
    assert.equal(hasLessonDraft({ form: { ...initial, client_profile_ids: ['c'] }, initial }), true);
    assert.equal(hasLessonDraft({ form: initial, initial, price: '180' }), true);
    assert.equal(hasLessonDraft({ form: initial, initial, override: true }), true);
  });
});
