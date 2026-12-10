// SPDX-License-Identifier: Apache-2.0
//
// The bytes a ring read hands back (a document, an element of a store) as a JavaScript object, so a
// program need not carry a codec of its own to look at them.

import { decodeDocument } from '../codec/index.js';

/**
 * Reads the BSON bytes of a document or an element, as `get`, `pop`, `take` and `getMany` return them, into
 * an object. A 64-bit integer that fits a number is a number and one that does not is a bigint.
 */
export function readDocument(bytes: Uint8Array): Record<string, unknown> {
  return decodeDocument(bytes, 'safe');
}
