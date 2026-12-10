// SPDX-License-Identifier: Apache-2.0
//
// The RING_REPLY document: the success answer to every ring request. Every member is optional and an
// absent member means "not part of this answer"; a present zero (copies_confirmed 0, found false,
// count 0) is written and means what it says. It is read by the member table, strictly for the shape
// and leniently for one thing: a top-level member this reader does not know is skipped, so a server
// one version ahead can add one. The meaning of the members that go together (a guard that did not
// hold, keys that run beside elements, a nearest's counts) is checked here and not left to the caller.

import { LIMIT, WORDS } from './constants.js';
import { documentProblem, elementsOf, readCanonical, type TypedBytes } from './canonical.js';
import { decodeRingErrorFrame, type RingErrorFrame } from './error-frame.js';
import { readUvarint } from './primitives.js';
import { refuseBytes } from './refusal.js';

/** The position of an applied record in the log of one slot and database: its epoch and sequence. */
export interface RingPosition {
  epoch: bigint;
  seq: bigint;
}

/** One document of a list page: its slot, its encoded id and its BSON body. */
export interface RingListEntry {
  slot: number;
  encodedId: Uint8Array;
  body: Uint8Array;
}

/** A RING_REPLY. A member the answer does not carry is absent. */
export interface RingReply {
  /** applied, applied_degraded, not_applied or unknown; absent on a read. */
  writeOutcome?: string;
  copiesConfirmed?: number;
  servedBy?: string;
  position?: RingPosition;
  /** The _id_ the insert used, as a type-tagged value. */
  id?: TypedBytes;
  found?: boolean;
  /** The popped, taken, peeked or claimed elements, or the one an get answers with. */
  elements?: Uint8Array[];
  keys?: string[];
  priorities?: (number | bigint)[];
  scores?: number[];
  scanned?: number;
  skipped?: number;
  /** A list page's records, concatenated; read them with decodeRingEntries. */
  entries?: Uint8Array;
  lease?: Uint8Array;
  count?: number | bigint;
  more?: boolean;
  cursor?: Uint8Array;
  deduped?: boolean;
  reason?: string;
  guardField?: string;
  document?: Uint8Array;
  documentTruncated?: boolean;
  epoch?: number | bigint;
  stateSeq?: number | bigint;
  /** The whole batch's outcome (a RING_BATCH reply). */
  outcome?: string;
  /** A RING_BATCH reply's answers, each exactly one of a reply and an error, undecoded: the batch codec reads them. */
  answers?: Record<string, unknown>[];
  expanded?: Uint8Array[];
  expandFiltered?: number;
  /** Which copy answered an expanded read: local or owner. */
  servedFrom?: string;
  aggregate?: Uint8Array;
}

const MAX_NODE_TEXT = LIMIT.MaxNodeText;
const MAX_KEY = LIMIT.MaxVerbKeyBytes;
const MAX_AFTER = LIMIT.MaxAfter;
const MAX_ID = LIMIT.MaxEncodedID;
const SLOTS = LIMIT.Slots;
const LEASE_LEN = 16;
/** The nesting an id value may use; the rest of the reply is flat. */
const DEPTH = 4;
const INT64_MAX = 2n ** 63n - 1n;
const UINT64_MAX = 2n ** 64n - 1n;
const TEXT = new TextEncoder();

const MAX_ANSWERS = LIMIT.MaxBatchOps;
const BATCH_OK = 'ok';
const BATCH_PARTIAL = 'partial';

const OUTCOMES: readonly string[] = Object.values(WORDS.write_outcome);

/** The members the table does not list that mark the document as another kind of body, not a reply. */
const FOREIGN_MEMBERS: readonly (readonly string[])[] = [['cmd'], ['code', 'message']];

/** The camelCase name of each member of the reply document, in the order of the table. */
export const RING_REPLY_MEMBERS: Readonly<Record<string, keyof RingReply>> = {
  write_outcome: 'writeOutcome',
  copies_confirmed: 'copiesConfirmed',
  served_by: 'servedBy',
  position: 'position',
  id: 'id',
  found: 'found',
  elements: 'elements',
  keys: 'keys',
  priorities: 'priorities',
  scores: 'scores',
  scanned: 'scanned',
  skipped: 'skipped',
  entries: 'entries',
  lease: 'lease',
  count: 'count',
  more: 'more',
  cursor: 'cursor',
  deduped: 'deduped',
  reason: 'reason',
  guard_field: 'guardField',
  document: 'document',
  document_truncated: 'documentTruncated',
  epoch: 'epoch',
  state_seq: 'stateSeq',
  outcome: 'outcome',
  answers: 'answers',
  expanded: 'expanded',
  expand_filtered: 'expandFiltered',
  served_from: 'servedFrom',
  aggregate: 'aggregate',
};

function positionOf(text: string): RingPosition {
  const match = /^(0|[1-9][0-9]*):(0|[1-9][0-9]*)$/.exec(text);
  const [epoch, seq] = match === null ? [undefined, undefined] : [BigInt(match[1] as string), BigInt(match[2] as string)];
  if (epoch === undefined || seq === undefined || epoch > UINT64_MAX || seq > UINT64_MAX) {
    throw refuseBytes(`position ${JSON.stringify(text)} is not epoch:seq in plain decimal, for example 41:98213`);
  }
  if (epoch > INT64_MAX) throw refuseBytes(`position ${text} has an epoch above the BSON int64 range`);
  return { epoch, seq };
}

const isNegative = (value: number | bigint | undefined): boolean => value !== undefined && value < 0;

function checkReply(reply: RingReply): void {
  checkBatch(reply);
  if (reply.writeOutcome !== undefined && !OUTCOMES.includes(reply.writeOutcome)) {
    const [applied, degraded, notApplied, unknown] = OUTCOMES;
    throw refuseBytes(`write_outcome ${JSON.stringify(reply.writeOutcome)} is not one of ${applied}, ${degraded}, ${notApplied} or ${unknown}`);
  }
  checkGuard(reply);
  if (reply.copiesConfirmed !== undefined && reply.copiesConfirmed < 0) throw refuseBytes(`copies_confirmed is ${reply.copiesConfirmed} and a count of copies is 0 or more`);
  if (reply.servedBy !== undefined && TEXT.encode(reply.servedBy).length > MAX_NODE_TEXT) throw refuseBytes(`served_by is over ${MAX_NODE_TEXT} bytes and a node id is at most ${MAX_NODE_TEXT}`);
  if (reply.id !== undefined && reply.id.bytes.length === 0) throw refuseBytes(`id has type 0x${reply.id.type.toString(16).padStart(2, '0')} and no value bytes`);
  if (reply.lease !== undefined && reply.lease.length !== 0 && reply.lease.length !== LEASE_LEN) {
    throw refuseBytes(`lease is ${reply.lease.length} bytes and a lease id is ${LEASE_LEN}: [deadline:8][nonce:8]`);
  }
  if (isNegative(reply.count)) throw refuseBytes(`count is ${String(reply.count)} and a count of elements is 0 or more`);
  checkKeys(reply);
  checkNearest(reply);
  if (reply.entries !== undefined && reply.entries.length > 0) {
    try {
      decodeRingEntries(reply.entries);
    } catch (error) {
      throw refuseBytes(`entries are not a list page: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (reply.cursor !== undefined && reply.cursor.length > MAX_AFTER) throw refuseBytes(`cursor is ${reply.cursor.length} bytes and a store list resume point is at most ${MAX_AFTER}`);
  if (isNegative(reply.epoch)) throw refuseBytes(`epoch is ${String(reply.epoch)} and an epoch counts from 0`);
  if (isNegative(reply.stateSeq)) throw refuseBytes(`state_seq is ${String(reply.stateSeq)} and a state sequence counts from 0`);
  for (const [index, far] of (reply.expanded ?? []).entries()) {
    const problem = documentProblem(far, 100);
    if (problem !== undefined) throw refuseBytes(`expanded[${index}] is not a valid BSON document: ${problem}`);
  }
  if (reply.aggregate !== undefined && reply.aggregate.length > 0) {
    const problem = documentProblem(reply.aggregate, 100);
    if (problem !== undefined) throw refuseBytes(`aggregate is not a valid BSON document: ${problem}`);
  }
  if (reply.expandFiltered !== undefined && reply.expandFiltered < 0) throw refuseBytes(`expand_filtered is ${reply.expandFiltered} and a count of filtered documents is 0 or more`);
  if (reply.servedFrom !== undefined && reply.servedFrom !== 'local' && reply.servedFrom !== 'owner') {
    throw refuseBytes(`served_from is ${JSON.stringify(reply.servedFrom)} and an expanded read is served by the local copy or the owner; send "local", "owner" or leave it out`);
  }
}

/** One answer of a RING_BATCH or RING_GET_MANY reply: the reply the operation would have had alone, or the error it would have had. */
export type RingAnswer = { reply: RingReply } | { error: RingErrorFrame };

const answersOf = new WeakMap<RingReply, RingAnswer[]>();

/** The answers of a batch reply, each read with the decoder of the lone reply or error it is. A reply that carries none has none. */
export function decodeRingAnswers(reply: RingReply): RingAnswer[] {
  return answersOf.get(reply) ?? [];
}

function decodeAnswer(raw: Record<string, unknown>, index: number): RingAnswer {
  const body = raw['reply'];
  const failure = raw['error'];
  if ((body === undefined) === (failure === undefined)) throw refuseBytes(`answer ${index} of a batch reply is a reply or an error, exactly one`);
  try {
    if (body instanceof Uint8Array) return { reply: decodeRingReplyAt(body, true) };
    return { error: decodeRingErrorFrame(failure as Uint8Array) };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith(`answer ${index} `)) throw error;
    throw refuseBytes(`answer ${index} of the batch reply: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Holds the batch members to their one form: an outcome and 1 to 255 answers go together, each answer
 * is a reply or an error and never both, no answer is itself a batch, the outcome says whether any
 * answer is an error, and only epoch and state_seq sit beside them.
 */
function checkBatch(reply: RingReply): void {
  const raw = reply.answers ?? [];
  if (reply.outcome === undefined && raw.length === 0) return;
  if (raw.length === 0 || raw.length > MAX_ANSWERS) throw refuseBytes(`a batch reply carries 1 to ${MAX_ANSWERS} answers and this one has ${raw.length}`);
  const answers = raw.map((entry, index) => decodeAnswer(entry, index));
  const refused = answers.filter((answer) => 'error' in answer).length;
  const want = refused > 0 ? BATCH_PARTIAL : BATCH_OK;
  if (reply.outcome !== want) throw refuseBytes(`a batch reply with ${answers.length} answers, ${refused} of them errors, has outcome ${JSON.stringify(reply.outcome ?? '')}, want ${JSON.stringify(want)}`);
  const beside = Object.entries(reply).filter(([name, value]) => value !== undefined && !['outcome', 'answers', 'epoch', 'stateSeq'].includes(name));
  if (beside.length > 0) throw refuseBytes('a batch reply carries answers, epoch and state_seq and no member of a lone reply');
  answersOf.set(reply, answers);
}

/** A guard that did not hold is a successful reply with no position: reason, guard_field and document go together. */
function checkGuard(reply: RingReply): void {
  if (reply.writeOutcome === 'not_applied') {
    if (reply.reason === undefined) throw refuseBytes('write_outcome not_applied carries no reason; a guard that did not hold is a successful reply with no position');
    if (reply.position !== undefined || reply.copiesConfirmed !== undefined) {
      throw refuseBytes('write_outcome not_applied carries a position or copies_confirmed; the owner refused the write and took no position');
    }
  } else if (reply.reason !== undefined) {
    throw refuseBytes(`reason ${JSON.stringify(reply.reason)} is set on a reply with write_outcome ${JSON.stringify(reply.writeOutcome ?? '')}; reason goes only with write_outcome not_applied`);
  }
  if (reply.guardField !== undefined) {
    if (reply.reason === undefined) throw refuseBytes(`guard_field ${JSON.stringify(reply.guardField)} is set with no reason; guard_field goes only with reason`);
    if (TEXT.encode(reply.guardField).length > MAX_NODE_TEXT) throw refuseBytes(`guard_field is over ${MAX_NODE_TEXT} bytes and a field name is at most ${MAX_NODE_TEXT}`);
  }
  if (reply.document !== undefined && reply.document.length > 0) {
    if (reply.writeOutcome === undefined) throw refuseBytes('document is set on a reply with no write_outcome; a document rides only on an applied, applied_degraded, not_applied or unknown reply');
    const problem = documentProblem(reply.document, DEPTH);
    if (problem !== undefined) throw refuseBytes(`document is not a valid BSON document: ${problem}; it holds the document's scalar fields with _id_ first`);
  }
  if (reply.documentTruncated === true) {
    if (reply.deduped !== true) throw refuseBytes('document_truncated is set without deduped; it marks a deduped retry whose recorded document was too large to repeat, and the caller runs a get');
    if (reply.document !== undefined && reply.document.length > 0) throw refuseBytes('document_truncated is set with a document; it carries no document, and the caller runs a get');
  }
}

/** Keys run beside elements, one per element, 1 to 1024 bytes; priorities run beside keys, a heapStore only. */
function checkKeys(reply: RingReply): void {
  const keys = reply.keys ?? [];
  if (keys.length > 0 && keys.length !== (reply.elements ?? []).length) {
    throw refuseBytes(`keys has ${keys.length} entries and elements has ${(reply.elements ?? []).length}; keys is parallel to elements, one key per element`);
  }
  keys.forEach((key, index) => {
    const bytes = TEXT.encode(key).length;
    if (bytes < 1 || bytes > MAX_KEY) throw refuseBytes(`keys[${index}] is ${bytes} bytes and an element key or entry id is 1 to ${MAX_KEY}`);
  });
  const priorities = reply.priorities ?? [];
  if (priorities.length > 0 && priorities.length !== keys.length) {
    throw refuseBytes(`priorities has ${priorities.length} entries and keys has ${keys.length}; priorities is parallel to keys and only a heapStore sends it`);
  }
}

/** A nearest answers one score per element, with scanned and skipped together. */
function checkNearest(reply: RingReply): void {
  const scores = reply.scores ?? [];
  const elements = reply.elements ?? [];
  if (scores.length > 0 && scores.length !== elements.length) throw refuseBytes(`scores has ${scores.length} entries and elements has ${elements.length}; scores is parallel to elements, one score per element`);
  if ((reply.scanned === undefined) !== (reply.skipped === undefined)) throw refuseBytes('scanned and skipped go together: a nearest reply sends both or neither');
  if (reply.scanned !== undefined && reply.scanned < 0) throw refuseBytes(`scanned is ${reply.scanned} and a count of elements is 0 or more`);
  if (reply.skipped !== undefined && reply.skipped < 0) throw refuseBytes(`skipped is ${reply.skipped} and a count of elements is 0 or more`);
  if (scores.length > 0 && reply.scanned === undefined) throw refuseBytes('scores without scanned and skipped are not a nearest reply');
  if (reply.scanned !== undefined && scores.length !== elements.length) throw refuseBytes(`scores has ${scores.length} entries and elements has ${elements.length}; a nearest reply sends one score per element`);
}

/**
 * Reads the documents of a list page: [slot:2 BE][uvarint idlen][encoded id][uvarint bodylen][body],
 * back to back. Every length is checked against the bytes left, a slot past the last, an id of no
 * bytes or over 1024, a length that is not the shortest uvarint and a cut record are refused.
 */
export function decodeRingEntries(blob: Uint8Array): RingListEntry[] {
  const entries: RingListEntry[] = [];
  let at = 0;
  const sized = (what: string): Uint8Array => {
    const { value, width } = readUvarint(blob, at);
    at += width;
    if (value > blob.length - at) throw refuseBytes(`record ${entries.length} has a ${what} of ${value} bytes and ${blob.length - at} are left`);
    const taken = blob.subarray(at, at + value);
    at += value;
    return taken;
  };
  while (at < blob.length) {
    if (blob.length - at < 2) throw refuseBytes(`record ${entries.length} is cut off before its slot ends`);
    const slot = (blob[at] as number) * 256 + (blob[at + 1] as number);
    if (slot >= SLOTS) throw refuseBytes(`record ${entries.length} names slot ${slot}, and there are ${SLOTS}`);
    at += 2;
    const encodedId = sized('id');
    if (encodedId.length === 0 || encodedId.length > MAX_ID) throw refuseBytes(`record ${entries.length} has an id of ${encodedId.length} bytes, want 1 to ${MAX_ID}`);
    const body = sized('body');
    entries.push({ slot, encodedId: Uint8Array.from(encodedId), body: Uint8Array.from(body) });
  }
  return entries;
}

/**
 * Reads a RING_REPLY payload. It refuses a document that is not the layout of the table (members in
 * order, none duplicated, the stated types, absent rather than empty or false), one that is another
 * kind of body (an admin reply, an error payload), and members that disagree with each other.
 */
export function decodeRingReply(payload: Uint8Array): RingReply {
  return decodeRingReplyAt(payload, false);
}

/** `nested` is a reply that is an answer inside a batch: it may not be a batch, and is refused before its own answers are read. */
function decodeRingReplyAt(payload: Uint8Array, nested: boolean): RingReply {
  const problem = documentProblem(payload, DEPTH);
  if (problem !== undefined) throw refuseBytes(`a ring reply is not a valid BSON document: ${problem}`);
  const members = elementsOf(payload, 'a ring reply');
  const seen = new Set<string>();
  for (const member of members) {
    if (seen.has(member.name)) throw refuseBytes(`a ring reply names "${member.name}" twice. Each member is written once`);
    seen.add(member.name);
  }
  const unknown = members.filter((member) => RING_REPLY_MEMBERS[member.name] === undefined).map((member) => member.name);
  for (const group of FOREIGN_MEMBERS) {
    if (group.every((name) => unknown.includes(name))) throw refuseBytes(`a ring reply carries ${group.map((name) => `"${name}"`).join(' and ')}, which belongs to another kind of body. It is not a RING_REPLY`);
  }
  if (nested && (seen.has('outcome') || seen.has('answers'))) throw refuseBytes('it is itself a batch reply; a batch does not nest');
  const read = readCanonical('RingReplyDoc', payload, 'reply');
  const reply: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(read)) reply[RING_REPLY_MEMBERS[name] as string] = value;
  if (typeof read['position'] === 'string') reply['position'] = positionOf(read['position']);
  const decoded = reply as RingReply;
  checkReply(decoded);
  return decoded;
}
