// SPDX-License-Identifier: Apache-2.0
//
// The payload of an ERROR frame on the ring: {code: int32, message: string, detail?: document,
// write_outcome?: string}, in that order. It is read strictly for the shape (order, types, a
// duplicated member, a detail the code has no shape for, a write_outcome that is empty, outside the
// three words or not last) and leniently for two things a newer server may do: add a member this
// reader does not know, and send a code this reader does not list, which is kept as a number with the
// server's own text. The text is never refused for its bytes: it is made safe to print.

import { CODES, DOCUMENTS, LIMIT, WORDS } from './constants.js';
import { documentProblem, elementsOf, readCanonical, type RawElement } from './canonical.js';
import { refuseBytes } from './refusal.js';

/** What a server knows about the write an error answers, from the write_outcome member. */
export type RingWriteOutcome = 'not_applied' | 'applied' | 'unknown';

/** The structured detail of the codes that define one. A member a code's shape does not use is absent. */
export interface RingErrorDetail {
  owner?: string;
  ownerAddr?: string;
  epoch?: number | bigint;
  slot?: number;
  missingSlots?: number;
  voters?: number;
  answered?: number;
  node?: string;
  lapsedMs?: number;
  rf?: number;
  dataMembers?: number;
  /** NOT_FOUND of a document that exists but is past its expire time. */
  expired?: boolean;
}

/** One decoded ERROR payload. */
export interface RingErrorFrame {
  /** The registered ring code, or the number a newer server sent. */
  code: number;
  /** The server's text, escaped where it could not be printed safely. */
  message: string;
  detail?: RingErrorDetail;
  /** The word of the member, or absent when the member is. Absent is never "not applied". */
  writeOutcome?: RingWriteOutcome;
}

/** The most message bytes the wire takes. */
const MAX_MESSAGE = 1 << 16;
const MAX_PAYLOAD = LIMIT.MaxRingErrorPayload;
const MAX_NODE_TEXT = LIMIT.MaxNodeText;
const SLOTS = LIMIT.Slots;
const INT32_MAX = 2 ** 31 - 1;
/** An error payload nests the document and its detail. */
const DEPTH = 2;
const STRICT_TEXT = new TextDecoder('utf-8', { fatal: true });
/** Keeps a leading byte order mark as a character, so displayText can see it. */
const CHARACTER_TEXT = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const OUTCOME_WORDS: readonly string[] = Object.values(WORDS.error_write_outcome);

const KNOWN_CODES: ReadonlySet<number> = new Set(CODES.map((code) => code.value));

/** The detail document each code defines; a code not listed here has no detail. */
const DETAIL_DOCUMENT: Readonly<Record<string, string>> = {
  NOT_OWNER: 'notOwnerDetailDoc',
  STALE_EPOCH: 'staleEpochDetailDoc',
  OWNER_DOWN: 'ownerDownDetailDoc',
  NO_QUORUM: 'noQuorumDetailDoc',
  LEASE_LAPSED: 'leaseLapsedDetailDoc',
  RF_UNSUPPORTED: 'rfUnsupportedDetailDoc',
  NOT_FOUND: 'notFoundDetailDoc',
};

/** The name of a registered code, or undefined for a number this reader does not list. */
export function ringCodeName(code: number): string | undefined {
  return CODES.find((entry) => entry.value === code)?.name;
}

/** Whether the registry lists `code`. */
export function isRegisteredRingCode(code: number): boolean {
  return KNOWN_CODES.has(code);
}

// ---- the text ---------------------------------------------------------------------------------------

/** The code point at `at` and how many bytes it took, or undefined when the bytes there are not valid UTF-8. */
function codePointAt(bytes: Uint8Array, at: number): { point: number; width: number } | undefined {
  const lead = bytes[at] as number;
  if (lead < 0x80) return { point: lead, width: 1 };
  const width = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc2 ? 2 : 0;
  if (width === 0 || lead > 0xf4 || at + width > bytes.length) return undefined;
  try {
    const text = CHARACTER_TEXT.decode(bytes.subarray(at, at + width));
    return { point: text.codePointAt(0) as number, width };
  } catch {
    return undefined;
  }
}

const hex = (value: number, digits: number): string => value.toString(16).padStart(digits, '0');

/**
 * Makes a message safe to print without refusing the frame it came on: control characters other than
 * newline and tab and every byte that is not valid UTF-8 become \xNN; format characters (the
 * bidirectional controls, zero-width characters, the byte order mark) and the line and paragraph
 * separators become \uNNNN (\UNNNNNNNN above U+FFFF). A newline and a tab stay.
 */
export function displayText(bytes: Uint8Array): string {
  let out = '';
  for (let at = 0; at < bytes.length; ) {
    const decoded = codePointAt(bytes, at);
    if (decoded === undefined) {
      out += `\\x${hex(bytes[at] as number, 2)}`;
      at += 1;
      continue;
    }
    const { point, width } = decoded;
    const character = String.fromCodePoint(point);
    at += width;
    if (point === 0x0a || point === 0x09) out += character;
    else if (point < 0x20 || (point >= 0x7f && point <= 0x9f)) out += `\\x${hex(point, 2)}`;
    else if (point === 0x2028 || point === 0x2029 || /^\p{Cf}$/u.test(character)) out += point > 0xffff ? `\\U${hex(point, 8)}` : `\\u${hex(point, 4)}`;
    else out += character;
  }
  return out;
}

// ---- the members ------------------------------------------------------------------------------------

function stringBytes(payload: Uint8Array, element: RawElement, what: string): Uint8Array {
  if (element.type !== 0x02) throw refuseBytes(`${what} of an error payload is not a string`);
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const length = view.getInt32(element.start, true);
  if (length < 1 || element.width !== 4 + length || payload[element.start + element.width - 1] !== 0) throw refuseBytes(`${what} of an error payload is not a well-formed string`);
  return payload.subarray(element.start + 4, element.start + element.width - 1);
}

/** Refuses a write_outcome that is not a string, is empty or outside the three words, or is not the last member. */
function checkWriteOutcomeMember(payload: Uint8Array, elements: readonly RawElement[]): RingWriteOutcome | undefined {
  const index = elements.findIndex((element) => element.name === 'write_outcome');
  if (index < 0) return undefined;
  const element = elements[index] as RawElement;
  const [first, second, third] = OUTCOME_WORDS;
  const words = `${first}, ${second} or ${third}`;
  if (element.type !== 0x02) throw refuseBytes(`write_outcome is not a string; it is one of ${words}`);
  const word = strictTextOrUndefined(stringBytes(payload, element, 'write_outcome'));
  if (word === undefined || !OUTCOME_WORDS.includes(word)) {
    throw refuseBytes(`write_outcome ${JSON.stringify(word ?? '(not text)')} is not one of ${words}`);
  }
  if (index !== elements.length - 1) throw refuseBytes('write_outcome must be the last member of an error payload, after detail');
  return word as RingWriteOutcome;
}

function strictTextOrUndefined(bytes: Uint8Array): string | undefined {
  try {
    return STRICT_TEXT.decode(bytes);
  } catch {
    return undefined;
  }
}

function checkText(name: string, text: unknown, required: boolean): void {
  const bytes = new TextEncoder().encode(String(text)).length;
  if (required && bytes === 0) throw refuseBytes(`detail ${name} is empty; name the node`);
  if (bytes > MAX_NODE_TEXT) throw refuseBytes(`detail ${name} is ${bytes} bytes and at most ${MAX_NODE_TEXT} are taken`);
}

function checkCount(name: string, value: unknown, max: number): void {
  if (typeof value !== 'number' || value < 0 || value > max) throw refuseBytes(`detail ${name} is ${String(value)} and must be 0 to ${max}`);
}

/** The detail of `codeName`, read by the shape of its code and held to the rules of the wire. */
function readDetail(codeName: string, bytes: Uint8Array): RingErrorDetail {
  const documentName = DETAIL_DOCUMENT[codeName];
  if (documentName === undefined) throw refuseBytes(`${codeName} has no detail shape, yet the payload carries one`);
  if (DOCUMENTS[documentName] === undefined) throw new Error(`the ring constants hold no document named ${documentName}; run npm run gen:ring-constants`);
  const read = readCanonical(documentName, bytes, 'request');
  const detail: RingErrorDetail = {};
  if (codeName === 'NOT_OWNER') {
    checkText('owner', read['owner'], true);
    checkText('owner_addr', read['owner_addr'], false);
    detail.owner = read['owner'] as string;
    detail.ownerAddr = read['owner_addr'] as string;
    detail.epoch = nonNegativeEpoch(read['epoch']);
    detail.slot = slotOf(read['slot']);
  } else if (codeName === 'STALE_EPOCH') {
    checkText('owner', read['owner'], true);
    checkText('owner_addr', read['owner_addr'], false);
    detail.epoch = nonNegativeEpoch(read['epoch']);
    detail.owner = read['owner'] as string;
    detail.ownerAddr = read['owner_addr'] as string;
  } else if (codeName === 'OWNER_DOWN') {
    checkText('owner', read['owner'], true);
    checkCount('missing_slots', read['missing_slots'], INT32_MAX);
    detail.owner = read['owner'] as string;
    detail.missingSlots = read['missing_slots'] as number;
  } else if (codeName === 'NO_QUORUM') {
    checkCount('voters', read['voters'], INT32_MAX);
    checkCount('answered', read['answered'], INT32_MAX);
    detail.voters = read['voters'] as number;
    detail.answered = read['answered'] as number;
  } else if (codeName === 'LEASE_LAPSED') {
    checkText('node', read['node'], true);
    checkCount('lapsed_ms', read['lapsed_ms'], INT32_MAX);
    detail.node = read['node'] as string;
    detail.lapsedMs = read['lapsed_ms'] as number;
  } else if (codeName === 'RF_UNSUPPORTED') {
    for (const name of ['rf', 'voters', 'data_members']) checkCount(name, read[name], INT32_MAX);
    detail.rf = read['rf'] as number;
    detail.voters = read['voters'] as number;
    detail.dataMembers = read['data_members'] as number;
  } else {
    if (read['expired'] !== true) {
      throw refuseBytes('a NOT_FOUND carries the detail {expired: true} or none: {expired: false} would be a second spelling of a plain miss. Send the message alone');
    }
    detail.expired = true;
  }
  return detail;
}

function nonNegativeEpoch(epoch: unknown): number | bigint {
  if ((typeof epoch === 'number' || typeof epoch === 'bigint') && epoch >= 0) return epoch;
  throw refuseBytes(`detail epoch is ${String(epoch)} and an epoch counts from 0`);
}

function slotOf(slot: unknown): number {
  if (typeof slot !== 'number' || slot < 0 || slot >= SLOTS) throw refuseBytes(`detail slot ${String(slot)} is outside 0 to ${SLOTS - 1}`);
  return slot;
}

// ---- the frame --------------------------------------------------------------------------------------

/** The order of the members an error payload has. */
const ORDER = ['code', 'message', 'detail', 'write_outcome'] as const;

/**
 * Reads the payload of an ERROR frame. It refuses a payload that is not one document of the layout
 * above, over the size the wire takes, nested deeper than the document and its detail, with a
 * duplicated or misplaced member, an empty message, a code outside 0 to 65535, or a write_outcome
 * that is not one of the three words or not last. A member it does not know is skipped, and a code
 * it does not list keeps its number, its message and no detail.
 */
export function decodeRingErrorFrame(payload: Uint8Array): RingErrorFrame {
  if (payload.length > MAX_PAYLOAD) throw refuseBytes(`an error payload is ${payload.length} bytes and at most ${MAX_PAYLOAD} are taken`);
  const elements = elementsOf(payload, 'an error payload');
  const problem = documentProblem(payload, DEPTH);
  if (problem !== undefined) throw refuseBytes(`an error payload is not a valid BSON document: ${problem}`);
  const names = new Set<string>();
  for (const element of elements) {
    if (names.has(element.name)) throw refuseBytes(`an error payload names "${element.name}" twice. Each member is written once`);
    names.add(element.name);
  }
  const writeOutcome = checkWriteOutcomeMember(payload, elements);
  const known = elements.filter((element) => (ORDER as readonly string[]).includes(element.name));
  let previous = -1;
  for (const element of known) {
    const position = (ORDER as readonly string[]).indexOf(element.name);
    if (position < previous) throw refuseBytes(`an error payload does not have the canonical layout: "${element.name}" is out of order (code, message, then detail, then write_outcome)`);
    previous = position;
  }
  const codeElement = known.find((element) => element.name === 'code');
  const messageElement = known.find((element) => element.name === 'message');
  if (codeElement === undefined || messageElement === undefined) throw refuseBytes('an error payload needs a code and a message, in that order');
  if (codeElement.type !== 0x10) throw refuseBytes('the code of an error payload is not an int32');
  const code = new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getInt32(codeElement.start, true);
  if (code < 0 || code > 0xffff) throw refuseBytes(`error code ${code} is outside 0 to 65535`);
  const messageBytes = stringBytes(payload, messageElement, 'the message');
  if (messageBytes.length === 0) throw refuseBytes('an error needs a message that names the thing and the fix');
  if (messageBytes.length > MAX_MESSAGE) throw refuseBytes(`the error message is ${messageBytes.length} bytes and at most ${MAX_MESSAGE} are taken`);
  const frame: RingErrorFrame = { code, message: displayText(messageBytes) };
  const detailElement = known.find((element) => element.name === 'detail');
  if (detailElement !== undefined) {
    if (detailElement.type !== 0x03) throw refuseBytes('the detail of an error payload is not a document');
    const name = ringCodeName(code);
    // A code this reader does not list has a detail with no known shape: it is left out, not refused.
    if (name !== undefined) frame.detail = readDetail(name, payload.subarray(detailElement.start, detailElement.start + detailElement.width));
  }
  if (writeOutcome !== undefined) frame.writeOutcome = writeOutcome;
  return frame;
}
