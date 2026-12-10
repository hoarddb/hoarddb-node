// SPDX-License-Identifier: Apache-2.0
//
// K3a: the parts of the retry rule that need no network. Which keyed requests may be sent again until
// the caller's deadline and which once; which refusals pass by themselves; how long to wait; which
// admin commands repeat; and how the words of write_outcome fold across the attempts of one request id.
// Ported from the Go driver's tests of the same rules (repeat_test.go, repeat_admin_test.go and the
// pure half of outcome_retry_test.go), and held to the wire's own tables so a class, an operator or a
// command added to the wire without a decision here fails.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { HoardDBError } from '../../src/errors.js';
import { UPDATE_OPERATOR, VERB, WORDS, WRITE_CLASS } from '../../src/ring/constants.js';
import { ringErrorOf, type RingError } from '../../src/ring/errors.js';
import type { RingKeyedRequest, RingWrite } from '../../src/ring/keyed.js';
import {
  RETRY_BACKOFF_BASE_MS,
  RETRY_BACKOFF_MAX_MS,
  adminRepeats,
  adminWrites,
  backoffDelayMs,
  keyedRepeatKind,
  passesByItself,
  passingRefusal,
  writeRepeatKind,
  type RepeatKind,
} from '../../src/ring/repeat.js';
import {
  OutcomeTrail,
  UnknownOutcomeError,
  declaredUnknownOutcome,
  foldTrail,
  outcomeRank,
  settleWriteUnavailable,
  writeOutcomeOf,
} from '../../src/ring/outcome.js';

const target = { bucketId: 1, declVersion: 1, schemaSeen: 1, encodedId: new Uint8Array(0) };
const write = (klass: number, fields?: RingWrite['fields']): RingWrite => ({ class: klass, ...target, ...(fields !== undefined ? { fields } : {}) });
const verbs = (...codes: number[]): RingWrite => write(WRITE_CLASS.OpStoreVerb, codes.map((verb) => ({ fieldId: 1, verb })));
const updates = (...codes: number[]): RingWrite => write(WRITE_CLASS.OpUpdate, codes.map((updateOp) => ({ fieldId: 2, updateOp })));
const refusal = (code: number, word?: 'not_applied' | 'applied' | 'unknown'): RingError =>
  ringErrorOf({ message: 'm', ringCode: code, operation: 'insert', ...(word !== undefined ? { writeOutcome: word } : {}) });
const NO_QUORUM = 22;
const LEASE_LAPSED = 24;
const DECL_UNAVAILABLE = 34;
const UNAVAILABLE = 6;
const OWNER_DOWN = 21;
const NOT_OWNER = 19;
const STALE_EPOCH = 20;
const NOT_FOUND = 1;
const INVALID_ARGUMENT = 4;
const SCHEMA_NOT_CURRENT = 32;

test('every write class, store verb and update operator has a repeat kind, and a class this driver does not know is never assumed safe', () => {
  const rows: [string, RingWrite, RepeatKind][] = [
    ['insert', write(WRITE_CLASS.OpInsert), 'untilDeadline'],
    ['upsert', write(WRITE_CLASS.OpUpsert), 'untilDeadline'],
    ['delete', write(WRITE_CLASS.OpDelete), 'untilDeadline'],
    ['ack', write(WRITE_CLASS.OpAck), 'untilDeadline'],
    ['release', write(WRITE_CLASS.OpRelease), 'untilDeadline'],
    ['extend', write(WRITE_CLASS.OpExtend), 'untilDeadline'],
    ['claim', write(WRITE_CLASS.OpClaim), 'once'],
    ['store put', verbs(VERB.VerbPut), 'untilDeadline'],
    ['store push', verbs(VERB.VerbPush), 'once'],
    ['store pop', verbs(VERB.VerbPop), 'once'],
    ['store take', verbs(VERB.VerbTake), 'once'],
    ['store inc', verbs(VERB.VerbInc), 'once'],
    ['store push many', verbs(VERB.VerbPushMany), 'once'],
    ['store put many', verbs(VERB.VerbPutMany), 'once'],
    ['two store puts in one request', verbs(VERB.VerbPut, VERB.VerbPut), 'once'],
    ['a store verb with no field', write(WRITE_CLASS.OpStoreVerb, []), 'once'],
    ['update set', updates(UPDATE_OPERATOR.UpdateSet), 'untilDeadline'],
    ['update unset', updates(UPDATE_OPERATOR.UpdateUnset), 'untilDeadline'],
    ['update rename', updates(UPDATE_OPERATOR.UpdateRenameTo), 'untilDeadline'],
    ['update set, unset and rename together', updates(UPDATE_OPERATOR.UpdateSet, UPDATE_OPERATOR.UpdateUnset, UPDATE_OPERATOR.UpdateRenameTo), 'untilDeadline'],
    ['update inc', updates(UPDATE_OPERATOR.UpdateInc), 'once'],
    ['update mul', updates(UPDATE_OPERATOR.UpdateMul), 'once'],
    ['update push', updates(UPDATE_OPERATOR.UpdatePush), 'once'],
    ['update add to set', updates(UPDATE_OPERATOR.UpdateAddToSet), 'once'],
    ['update min', updates(UPDATE_OPERATOR.UpdateMin), 'once'],
    ['update max', updates(UPDATE_OPERATOR.UpdateMax), 'once'],
    ['update set beside an inc', updates(UPDATE_OPERATOR.UpdateSet, UPDATE_OPERATOR.UpdateInc), 'once'],
    ['a class this driver does not know', write(0x7f), 'once'],
  ];
  for (const [name, operation, want] of rows) {
    assert.equal(writeRepeatKind(operation), want, name);
    assert.equal(keyedRepeatKind({ prologue: { epoch: 0, stateSeq: 0, deadlineMs: 0 }, write: operation }), want, `${name} as a keyed request`);
  }
  const named = new Set(rows.map(([, operation]) => operation.class));
  for (const klass of Object.values(WRITE_CLASS)) assert.ok(named.has(klass), `class 0x${klass.toString(16)} is named in the table above`);
  const verbsNamed = new Set(rows.flatMap(([, operation]) => (operation.class === WRITE_CLASS.OpStoreVerb ? (operation.fields ?? []).map((field) => field.verb) : [])));
  for (const verb of Object.values(VERB)) assert.ok(verbsNamed.has(verb), `store verb ${verb} is named`);
  const operatorsNamed = new Set(rows.flatMap(([, operation]) => (operation.class === WRITE_CLASS.OpUpdate ? (operation.fields ?? []).map((field) => field.updateOp) : [])));
  for (const operator of Object.values(UPDATE_OPERATOR)) assert.ok(operatorsNamed.has(operator), `update operator ${operator} is named`);
});

test('a read repeats until the deadline, whatever the request\'s write half holds', () => {
  const request: RingKeyedRequest = { prologue: { epoch: 0, stateSeq: 0, deadlineMs: 0 }, read: { class: 0x81, ...target }, write: write(WRITE_CLASS.OpClaim) };
  assert.equal(keyedRepeatKind(request), 'untilDeadline');
});

test('only NO_QUORUM, LEASE_LAPSED, DECL_UNAVAILABLE and UNAVAILABLE pass by themselves, wrapped or not', () => {
  for (const code of [NO_QUORUM, LEASE_LAPSED, DECL_UNAVAILABLE, UNAVAILABLE]) {
    assert.ok(passesByItself(refusal(code)), `code ${code}`);
    assert.ok(passesByItself(new Error('insert into app.users', { cause: refusal(code) })), `a wrapped code ${code}`);
  }
  for (const code of [OWNER_DOWN, NOT_OWNER, STALE_EPOCH, NOT_FOUND, INVALID_ARGUMENT, SCHEMA_NOT_CURRENT]) {
    assert.equal(passesByItself(refusal(code)), false, `code ${code} goes back to the caller at once`);
  }
  assert.equal(passesByItself(new Error('the connection ended')), false);
  assert.equal(passesByItself(undefined), false);
  assert.equal(passesByItself('not an error'), false);
});

test('UNAVAILABLE passes for a write that repeats to the same effect, and for any write only when the server says nothing was written', () => {
  assert.ok(passingRefusal(refusal(UNAVAILABLE), 'untilDeadline'), 'a write the owner dedupes');
  assert.equal(passingRefusal(refusal(UNAVAILABLE), 'once'), undefined, 'no word: the interim rule');
  assert.equal(passingRefusal(refusal(UNAVAILABLE, 'unknown'), 'once'), undefined, 'unknown');
  assert.equal(passingRefusal(refusal(UNAVAILABLE, 'applied'), 'once'), undefined, 'applied');
  assert.ok(passingRefusal(refusal(UNAVAILABLE, 'not_applied'), 'once'), 'not_applied: nothing was written, so any write is sent again');
  for (const code of [NO_QUORUM, LEASE_LAPSED, DECL_UNAVAILABLE]) assert.ok(passingRefusal(refusal(code), 'once'), `code ${code} is decided at admission, before the request takes effect`);
  assert.equal(passingRefusal(new UnknownOutcomeError(refusal(NO_QUORUM), new Uint8Array(16)), 'untilDeadline'), undefined, 'a write already declared unknown is never sent again');
});

test('the backoff is a random wait below a limit that starts at 100 ms, doubles per refusal and stops at 5 s', () => {
  assert.equal(RETRY_BACKOFF_BASE_MS, 100);
  assert.equal(RETRY_BACKOFF_MAX_MS, 5000);
  for (let failures = 1; failures <= 10; failures += 1) {
    const limit = Math.min(RETRY_BACKOFF_BASE_MS * 2 ** (failures - 1), RETRY_BACKOFF_MAX_MS);
    assert.equal(backoffDelayMs(failures, () => 0), 0, `after ${failures} refusals the shortest wait is none`);
    const longest = backoffDelayMs(failures, () => 1 - Number.EPSILON);
    assert.ok(longest < limit && longest > limit * 0.99, `after ${failures} refusals the longest wait ${longest} is just below ${limit}`);
    for (let sample = 0; sample < 200; sample += 1) {
      const wait = backoffDelayMs(failures);
      assert.ok(wait >= 0 && wait < limit, `after ${failures} refusals a wait of ${wait}, want one below ${limit}`);
    }
  }
  assert.ok(backoffDelayMs(1, () => 0.5) === 50, 'the default source can be replaced, so a test needs no timer');
});

test('every admin command has a repeat decision and a write-or-read decision, and an unknown one is never assumed safe', () => {
  const repeats = ['create_database', 'create_bucket', 'describe_bucket', 'show_buckets', 'show_databases', 'describe_database', 'describe_node', 'seeding_status', 'upgrade_status', 'show_users', 'describe_user', 'sync_database'];
  const once = ['alter_bucket', 'alter_database', 'drop_bucket', 'join', 'promote', 'leave', 'remove_node', 'replace_node', 'seeding_retry', 'seeding_forget', 'create_user', 'alter_user', 'drop_user', 'grant_role', 'revoke_role', 'finalize'];
  const writes = ['create_database', 'create_bucket', 'alter_bucket', 'alter_database', 'drop_bucket', 'join', 'promote', 'leave', 'remove_node', 'replace_node', 'seeding_retry', 'seeding_forget', 'create_user', 'alter_user', 'drop_user', 'grant_role', 'revoke_role', 'finalize'];
  const commands = Object.values(WORDS.admin_command);
  for (const command of commands) {
    assert.notEqual(repeats.includes(command), once.includes(command), `${command} has no repeat decision here (or two): add it to repeats or once`);
    assert.equal(adminRepeats(command), repeats.includes(command), `adminRepeats(${command})`);
    assert.equal(adminWrites(command), writes.includes(command), `adminWrites(${command}): an answered UNAVAILABLE that ends a write must be unknown`);
  }
  assert.equal(repeats.length + once.length, commands.length, 'the decisions name every command of the wire');
  assert.equal(adminRepeats('a_verb_added_later'), false);
  assert.equal(adminWrites('a_verb_added_later'), false);
});

// ---- the words of write_outcome across the attempts of one request id ------------------------------

const id = Uint8Array.from({ length: 16 }, (_, index) => index + 1);
const idHex = '0102030405060708090a0b0c0d0e0f10';

test('the words rank by how little they claim: not_applied, applied, then unknown, and no word or an unknown word is unknown', () => {
  assert.ok(outcomeRank('not_applied') < outcomeRank('applied'));
  assert.ok(outcomeRank('applied') < outcomeRank('unknown'));
  assert.equal(outcomeRank(undefined), outcomeRank('unknown'));
  assert.equal(outcomeRank('maybe'), outcomeRank('unknown'));
});

test('a trail keeps the least certain word of all its attempts, and only an answered UNAVAILABLE adds one', () => {
  const trail = new OutcomeTrail();
  assert.equal(trail.word, undefined);
  trail.note('not_applied');
  trail.note('applied');
  trail.note('not_applied');
  assert.equal(trail.word, 'applied', 'applied outranks a later not_applied');
  trail.note('unknown');
  trail.note('applied');
  assert.equal(trail.word, 'unknown');
  const silent = new OutcomeTrail();
  silent.noteAnswered(refusal(UNAVAILABLE));
  assert.equal(silent.word, 'unknown', 'an UNAVAILABLE with no member is an older node: unknown');
  const moved = new OutcomeTrail();
  moved.noteAnswered(refusal(NOT_OWNER, 'applied'));
  moved.noteAnswered(new Error('connection ended'));
  assert.equal(moved.word, undefined, 'a moved frame and a lost connection add no word');
});

test('a write that ends on an answered UNAVAILABLE comes back by the word of all its attempts', () => {
  const settle = (...words: ('not_applied' | 'applied' | 'unknown' | undefined)[]): unknown => {
    const trail = new OutcomeTrail();
    for (const word of words.slice(0, -1)) trail.note(word ?? 'unknown');
    return settleWriteUnavailable(refusal(UNAVAILABLE, words[words.length - 1]), id, trail);
  };
  const notApplied = settle('not_applied', 'not_applied');
  assert.ok(!declaredUnknownOutcome(notApplied) && writeOutcomeOf(notApplied) === 'not_applied', 'every attempt said nothing was written: the refusal as it came');
  const applied = settle('not_applied', 'applied');
  assert.ok(!declaredUnknownOutcome(applied) && writeOutcomeOf(applied) === 'applied', 'one attempt applied it: the refusal with applied');
  const heldAfterApplied = settle('applied', 'not_applied');
  assert.ok(!declaredUnknownOutcome(heldAfterApplied) && writeOutcomeOf(heldAfterApplied) === 'applied', 'a hold on the resend does not undo the first apply');
  for (const unknown of [settle('not_applied', 'unknown'), settle('unknown'), settle(undefined), settle('applied', 'unknown')]) {
    assert.ok(declaredUnknownOutcome(unknown), 'unknown on any attempt, or no word: declared unknown');
    assert.equal(writeOutcomeOf(unknown), 'unknown');
  }
  const already = new UnknownOutcomeError(refusal(UNAVAILABLE), id);
  assert.equal(settleWriteUnavailable(already, id, new OutcomeTrail()), already, 'a write already declared unknown is returned as it is');
  const notUnavailable = refusal(NO_QUORUM);
  assert.equal(settleWriteUnavailable(notUnavailable, id, new OutcomeTrail()), notUnavailable, 'another refusal is not settled here');
});

test('a final refusal keeps what an earlier send left unknown or applied', () => {
  const trailOf = (...words: ('not_applied' | 'applied' | 'unknown')[]): OutcomeTrail => {
    const trail = new OutcomeTrail();
    for (const word of words) trail.note(word);
    return trail;
  };
  const quorum = refusal(NO_QUORUM);
  assert.equal(foldTrail(quorum, id, new OutcomeTrail()), quorum, 'nothing seen: unchanged');
  assert.equal(foldTrail(quorum, id, trailOf('not_applied')), quorum, 'only not_applied seen: unchanged');
  assert.ok(declaredUnknownOutcome(foldTrail(quorum, id, trailOf('unknown'))), 'an earlier unknown is not dropped because the last attempt was refused');
  const afterApplied = foldTrail(quorum, id, trailOf('applied'));
  assert.ok(!declaredUnknownOutcome(afterApplied) && writeOutcomeOf(afterApplied) === 'applied', 'a refusal after an applied attempt carries applied');
  assert.ok(declaredUnknownOutcome(foldTrail(new Error('the dial failed'), id, trailOf('applied'))), 'an error that is not a refusal after an applied attempt is declared unknown');
  const declared = new UnknownOutcomeError(quorum, id);
  assert.equal(foldTrail(declared, id, trailOf('applied')), declared, 'already unknown');
});

test('a write of unknown outcome names the request id to retry with, wraps the failure, and says unknown', () => {
  const cause = refusal(UNAVAILABLE);
  const unknown = new UnknownOutcomeError(cause, id);
  assert.ok(unknown instanceof HoardDBError);
  assert.equal(unknown.cause, cause);
  assert.equal(unknown.writeOutcome, 'unknown');
  assert.equal(unknown.code, 'UNAVAILABLE');
  assert.equal(unknown.requestId, idHex);
  assert.ok(unknown.message.includes(`request id ${idHex}`) && unknown.message.includes(`requestId: '${idHex}'`), unknown.message);
  assert.ok(declaredUnknownOutcome(new Error('outer', { cause: unknown })), 'found through wrapping');
  assert.equal(declaredUnknownOutcome(cause), false);
  assert.equal(declaredUnknownOutcome(undefined), false);
});

test('what is known about a failed write is the word of the refusal or of the declaration, and no word is never not_applied', () => {
  assert.equal(writeOutcomeOf(refusal(UNAVAILABLE, 'applied')), 'applied');
  assert.equal(writeOutcomeOf(refusal(UNAVAILABLE)), undefined);
  assert.equal(writeOutcomeOf(new UnknownOutcomeError(refusal(NO_QUORUM), id)), 'unknown');
  assert.equal(writeOutcomeOf(new Error('x')), undefined);
  assert.equal(writeOutcomeOf(new Error('outer', { cause: refusal(UNAVAILABLE, 'not_applied') })), 'not_applied', 'through wrapping');
});
