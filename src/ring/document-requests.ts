// SPDX-License-Identifier: Apache-2.0
//
// The keyed requests of the document methods (insert, upsert, delete, update, get) and the answer of a
// write. Each builder takes the bucket's header, so a header refresh builds the request again from the
// fresh declaration. Nothing here sends: a request the wire refuses is refused before a byte goes out.

import { READ_CLASS, UPDATE_OPERATOR, WRITE_CLASS } from './constants.js';
import type { RingBucketInfo } from './describe.js';
import type { RingDoc, RingUpdate, RingWriteOptions, RingWriteResult } from './docs.js';
import { scalarField } from './fields.js';
import type { RingFieldEntry, RingGuardTerm, RingKeyedRequest, RingWrite } from './keyed.js';
import { encodeStringId } from './primitives.js';
import { refuseRequest } from './refusal.js';
import type { RingReply } from './reply.js';
import { typedValue } from './values.js';

const NO_PROLOGUE = { epoch: 0, stateSeq: 0, deadlineMs: 0 };
const RETURN_MODE = { after: 1, before: 2 } as const;

/** The header every keyed request of one document carries. */
export function targetOf(info: RingBucketInfo, id: string): { bucketId: bigint; declVersion: number | bigint; schemaSeen: number | bigint; encodedId: Uint8Array } {
  return { bucketId: info.id, declVersion: info.declVersion, schemaSeen: info.schemaVersionSeen, encodedId: encodeStringId(id) };
}

const byFieldId = (left: { fieldId: number }, right: { fieldId: number }): number => left.fieldId - right.fieldId;

/** The scalar fields of a document as field entries in id order. */
function documentFields(info: RingBucketInfo, where: string, doc: RingDoc): RingFieldEntry[] {
  const fields = Object.entries(doc).map(([name, value]) => {
    const field = scalarField(info, where, name, 'a document', 'A document holds scalars: write to a store with push or put after the document exists');
    return { fieldId: field.id, value: typedValue(field.type, value, name) };
  });
  return fields.sort(byFieldId);
}

/** An insert or an upsert of a whole document. A guard and a return belong to update and delete, and are refused here. */
export function wholeWriteRequest(info: RingBucketInfo, where: string, klass: number, id: string, doc: RingDoc, options: object | undefined): RingKeyedRequest {
  const given = options as { if?: unknown; return?: unknown } | undefined;
  if (given?.if !== undefined || given?.return !== undefined) {
    throw refuseRequest(klass === WRITE_CLASS.OpInsert
      ? 'an insert returns its id and takes no if or return. Insert already refuses a duplicate id; use update with if to change a document only while it holds the values you expect'
      : 'an upsert has no document to guard and takes no if or return. Use insert, which refuses a duplicate id, or update with if on a document that exists');
  }
  const write: RingWrite = { class: klass, ...targetOf(info, id), idValue: typedValue('string', id, '_id_'), fields: documentFields(info, where, doc) };
  return { prologue: NO_PROLOGUE, write };
}

/** The guard and the return mode of an update or a delete, set on `write`. */
function guardOf(info: RingBucketInfo, where: string, write: RingWrite, options: RingWriteOptions | undefined): void {
  const mode = options?.return;
  if (mode !== undefined) {
    if (mode !== 'after' && mode !== 'before') throw refuseRequest(`return is "after" or "before", not ${JSON.stringify(mode)}`);
    if (mode === 'after' && write.class === WRITE_CLASS.OpDelete) {
      throw refuseRequest(`a delete of ${where} has no after; use return: 'before' to get the document back`);
    }
    write.returnMode = RETURN_MODE[mode];
  }
  if (options?.if === undefined) return;
  const terms: RingGuardTerm[] = Object.entries(options.if).map(([name, value]) => {
    const field = scalarField(info, where, name, 'a guard', 'A guard compares scalar fields; to act on a store, claim or ack its elements');
    return { fieldId: field.id, value: typedValue(field.type, value, name) };
  });
  write.guard = terms.sort(byFieldId);
}

/** A delete of document `id`; with `if` only while the guard holds, with `return: 'before'` it sends the document back. */
export function deleteRequest(info: RingBucketInfo, where: string, id: string, options: RingWriteOptions | undefined): RingKeyedRequest {
  const write: RingWrite = { class: WRITE_CLASS.OpDelete, ...targetOf(info, id) };
  guardOf(info, where, write, options);
  return { prologue: NO_PROLOGUE, write };
}

/** The operators that take a value of the field's declared type, in the order they are written. */
const TYPED_OPERATORS = [['set', UPDATE_OPERATOR.UpdateSet], ['inc', UPDATE_OPERATOR.UpdateInc], ['mul', UPDATE_OPERATOR.UpdateMul], ['min', UPDATE_OPERATOR.UpdateMin], ['max', UPDATE_OPERATOR.UpdateMax]] as const;
/** The operators whose operand is one element of an array field. */
const ELEMENT_OPERATORS = [['push', UPDATE_OPERATOR.UpdatePush], ['addToSet', UPDATE_OPERATOR.UpdateAddToSet]] as const;

/** A push or addToSet operand that is an object with a member named with a leading $ carries a modifier, which is not built. */
function refuseModifier(operator: string, name: string, where: string, operand: unknown): void {
  if (typeof operand !== 'object' || operand === null || Array.isArray(operand) || operand instanceof Date || operand instanceof Uint8Array) return;
  const modifier = Object.keys(operand).find((key) => key.startsWith('$'));
  if (modifier !== undefined) {
    throw refuseRequest(`${operator} of "${name}" in ${where} does not take ${modifier}: only one plain value is appended. Send the value itself, or one update for each value`);
  }
}

/** The field entries of an update in field-id order, each field named by one operation. */
function updateFields(info: RingBucketInfo, where: string, change: RingUpdate): RingFieldEntry[] {
  const fields: RingFieldEntry[] = [];
  const add = (name: string, updateOp: number, advice: string, operand?: (type: string) => Uint8Array): void => {
    const field = scalarField(info, where, name, 'an update', advice);
    if (fields.some((existing) => existing.fieldId === field.id)) {
      throw refuseRequest(`field "${name}" of bucket ${where} is named by two operations. Send one operation for each field`);
    }
    const value = operand?.(field.type);
    fields.push(value === undefined ? { fieldId: field.id, updateOp } : { fieldId: field.id, updateOp, value });
  };
  const storeAdvice = 'An update changes scalar fields. Change a store with push, put, pop or take';
  for (const [member, updateOp] of TYPED_OPERATORS) {
    for (const [name, operand] of Object.entries(change[member] ?? {})) add(name, updateOp, storeAdvice, (type) => typedValue(type, operand, name));
  }
  for (const [member, updateOp] of ELEMENT_OPERATORS) {
    for (const [name, operand] of Object.entries(change[member] ?? {})) {
      refuseModifier(member, name, where, operand);
      add(name, updateOp, storeAdvice, () => typedValue('any', operand, name));
    }
  }
  for (const name of change.unset ?? []) add(name, UPDATE_OPERATOR.UpdateUnset, storeAdvice);
  for (const [name, target] of Object.entries(change.rename ?? {})) {
    if (typeof target !== 'string') {
      throw refuseRequest(`rename of "${name}" in ${where} needs the target field's name as a string, got ${typeof target}. Send { ${name}: "<declared field>" }`);
    }
    const to = info.fields.find((field) => field.name === target);
    if (to === undefined) {
      throw refuseRequest(`rename of "${name}" in ${where}: "${target}" is not a declared field, and a field cannot get a name the bucket does not declare. Declare it first with alter bucket`);
    }
    add(name, UPDATE_OPERATOR.UpdateRenameTo, storeAdvice, () => Uint8Array.of(to.id >> 8, to.id & 0xff));
  }
  return fields.sort(byFieldId);
}

/** An update of document `id`: the operators of `change`, in one write. */
export function updateRequest(info: RingBucketInfo, where: string, id: string, change: RingUpdate, options: RingWriteOptions | undefined): RingKeyedRequest {
  const write: RingWrite = { class: WRITE_CLASS.OpUpdate, ...targetOf(info, id), fields: updateFields(info, where, change) };
  guardOf(info, where, write, options);
  return { prologue: NO_PROLOGUE, write };
}

/** A get of document `id`. */
export function getRequest(info: RingBucketInfo, id: string): RingKeyedRequest {
  return { prologue: NO_PROLOGUE, read: { class: READ_CLASS.RingClassGet, ...targetOf(info, id) } };
}

/** What a write answered, as the caller reads it. Members the reply did not carry are absent. */
export function writeResultOf(reply: RingReply): RingWriteResult {
  const result: RingWriteResult = { deduped: reply.deduped ?? false, notApplied: reply.writeOutcome === 'not_applied', documentTruncated: reply.documentTruncated ?? false };
  if (reply.writeOutcome !== undefined) result.outcome = reply.writeOutcome;
  if (reply.copiesConfirmed !== undefined) result.copies = Number(reply.copiesConfirmed);
  if (reply.position !== undefined) result.position = `${reply.position.epoch}:${reply.position.seq}`;
  if (reply.reason !== undefined) result.reason = reply.reason;
  if (reply.guardField !== undefined) result.guardField = reply.guardField;
  if (reply.document !== undefined && reply.document.length > 0) result.document = reply.document;
  return result;
}
