// SPDX-License-Identifier: Apache-2.0
//
// The structured forms of ring-inputs.json for RING_KEYED, turned into the requests the keyed codec
// takes. The file's forms are written the way the wire module writes them (hex for bytes, an empty
// string for an absent name), so this is the one place that reads them.

import { bytesFromExtendedJson } from '../../src/codec/ejson.js';
import type { RingExpandSpec, RingReadOptions } from '../../src/ring/options.js';
import type { RingKeyedRequest, RingRead, RingWrite } from '../../src/ring/keyed.js';
import { hexToBytes } from './vectors.js';

type Form = Record<string, any>;

function optionsOf(form: Form | undefined): RingReadOptions | undefined {
  if (form === undefined) return undefined;
  const options: RingReadOptions = {};
  if (form['local'] === true) options.local = true;
  if (form['expand'] !== undefined) {
    options.expand = (form['expand'] as Form[]).map((entry) => {
      const spec: RingExpandSpec = {};
      for (const name of ['field', 'database', 'bucket'] as const) if (entry[name] !== undefined && entry[name] !== '') spec[name] = entry[name];
      if (entry['fields'] !== undefined) spec.fields = entry['fields'];
      if (entry['where'] !== undefined) spec.where = bytesFromExtendedJson(entry['where']);
      return spec;
    });
  }
  return options;
}

/** The write form of a row's input, as the codec's request. */
export function writeOf(form: Form): RingWrite {
  const write: RingWrite = {
    class: form['class'],
    bucketId: form['bucket_id'],
    declVersion: form['decl_version'],
    schemaSeen: form['schema_seen'],
    encodedId: hexToBytes(form['id_hex']),
  };
  if (form['id_value_hex'] !== undefined) write.idValue = hexToBytes(form['id_value_hex']);
  if (form['fields'] !== undefined) {
    write.fields = (form['fields'] as Form[]).map((entry) => ({
      fieldId: entry['id'],
      ...(entry['op'] !== undefined ? { updateOp: entry['op'] } : {}),
      ...(entry['verb'] !== undefined ? { verb: entry['verb'] } : {}),
      ...(entry['value_hex'] !== undefined ? { value: hexToBytes(entry['value_hex']) } : {}),
    }));
  }
  if (form['guard'] !== undefined) write.guard = (form['guard'] as Form[]).map((term) => ({ fieldId: term['id'], value: hexToBytes(term['value_hex']) }));
  if (form['return'] !== undefined) write.returnMode = form['return'];
  if (form['count'] !== undefined) write.count = form['count'];
  if (form['lease_hex'] !== undefined) write.lease = hexToBytes(form['lease_hex']);
  if (form['until'] !== undefined) write.until = form['until'];
  return write;
}

/** The read form of a row's input, as the codec's request. */
export function readOf(form: Form): RingRead {
  const read: RingRead = {
    class: form['class'],
    bucketId: form['bucket_id'],
    declVersion: form['decl_version'],
    schemaSeen: form['schema_seen'],
    encodedId: hexToBytes(form['id_hex']),
  };
  if (form['field_id'] !== undefined) read.fieldId = form['field_id'];
  if (form['limit'] !== undefined) read.limit = form['limit'];
  if (form['after_hex'] !== undefined) read.after = hexToBytes(form['after_hex']);
  if (form['key'] !== undefined) read.key = form['key'];
  if (form['fields'] !== undefined) read.fieldNames = form['fields'];
  if (form['lease_hex'] !== undefined) read.lease = hexToBytes(form['lease_hex']);
  if (form['aggregate'] !== undefined) {
    read.aggregate = { kind: form['aggregate']['kind'], field: form['aggregate']['field'] ?? '', by: form['aggregate']['by'] ?? '' };
  }
  const options = optionsOf(form['options']);
  if (options !== undefined) read.options = options;
  return read;
}

/** The keyed request of a ring-inputs row whose opcode is RING_KEYED. */
export function keyedRequestOf(input: Form): RingKeyedRequest {
  const prologue = { epoch: input['prologue']['epoch'], stateSeq: input['prologue']['state_seq'], deadlineMs: input['prologue']['deadline_ms'] };
  return input['write'] !== undefined ? { prologue, write: writeOf(input['write']) } : { prologue, read: readOf(input['read']) };
}

/** The classes this driver writes: the four document writes, the store verb, the four lease writes, and the reads of one document, one page, one count, one lease, one key, named fields and an aggregate. Nearest is a later unit's. */
export const KEYED_CLASSES_OF_UNIT_3: readonly number[] = [0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x81, 0x82, 0x83, 0x84, 0x87, 0x88, 0x89, 0x8b];
