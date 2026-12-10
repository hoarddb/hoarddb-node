// SPDX-License-Identifier: Apache-2.0
//
// The two ways the ring codec says no. A request the caller formed that the wire refuses is an
// InvalidArgumentError, raised before any byte is sent; bytes the server sent that are not the
// canonical layout are a ProtocolError. Both name the member and say what to send instead.

import { InvalidArgumentError, ProtocolError } from '../errors.js';

/** A request the writer will not form. Nothing was sent. */
export function refuseRequest(message: string): InvalidArgumentError {
  return new InvalidArgumentError({ message: `${message}. Nothing was sent`, operation: 'encode' });
}

/** Bytes that are not the layout the wire module reads and writes. */
export function refuseBytes(message: string): ProtocolError {
  return new ProtocolError({ message, operation: 'decode' });
}

const NOTHING_SENT = '. Nothing was sent';

/**
 * Runs a check written for a request the caller forms, on bytes that arrived instead: the same rule
 * decides, and its refusal comes out as the ProtocolError of bytes that are not the layout, without
 * the sentence about what was sent, which is not true of a request that was read.
 */
export function asWireRefusal<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (!(error instanceof InvalidArgumentError)) throw error;
    throw refuseBytes(error.message.endsWith(NOTHING_SENT) ? error.message.slice(0, -NOTHING_SENT.length) : error.message);
  }
}

/**
 * A topology reply that is not the layout the node writes: the member of the reply that is wrong and
 * what is wrong with it. The caller of a request cannot act on a reply it cannot trust, so the text
 * sends the report to the operator of the node.
 */
export function refuseReply(member: string, problem: string): ProtocolError {
  return refuseBytes(`${member}: ${problem}. Report this reply, with the version of the node that sent it, to the node's operator`);
}
