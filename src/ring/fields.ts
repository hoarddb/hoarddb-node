// SPDX-License-Identifier: Apache-2.0
//
// Looking up the fields of a bucket header for the request builders: a declared scalar or store by name,
// and the lists a refusal names so the caller can see what the bucket does declare.

import type { RingBucketInfo, RingFieldInfo } from './describe.js';
import { isStoreType } from './describe.js';
import { refuseRequest } from './refusal.js';
import { UndeclaredFieldError } from './undeclared.js';

const ID_FIELD = '_id_';

/** The field a header declares under `name`, or undefined. */
export function fieldNamed(info: RingBucketInfo, name: string): RingFieldInfo | undefined {
  return info.fields.find((field) => field.name === name);
}

/** The declared scalar fields (or the stores) as `Name type, Name type`, for a refusal; `none` when there are none. */
export function declaredList(info: RingBucketInfo, stores: boolean): string {
  const names = info.fields.filter((field) => field.name !== ID_FIELD && isStoreType(field.type) === stores).map((field) => `${field.name} ${field.type}`);
  return names.length === 0 ? 'none' : names.join(', ');
}

/**
 * A declared scalar field, named by `role` (`a guard`, `an update`) in a refusal. A name the header does not declare is an UndeclaredFieldError (the header may be
 * older than an alter); a store is refused, saying which call changes it.
 */
export function scalarField(info: RingBucketInfo, where: string, name: string, role: string, storeAdvice: string): RingFieldInfo {
  const field = fieldNamed(info, name);
  if (field === undefined || name === ID_FIELD) {
    throw new UndeclaredFieldError(`bucket ${where} declares no field "${name}". Its scalar fields are: ${declaredList(info, false)}. Check the spelling; the document id is the id argument, not a field`);
  }
  if (isStoreType(field.type)) throw refuseRequest(`${role} on bucket ${where} names "${name}", a ${field.type} store. ${storeAdvice}`);
  return field;
}

/** A declared store field, or the refusal that names the stores the bucket does declare. */
export function storeField(info: RingBucketInfo, where: string, name: string): RingFieldInfo {
  const field = fieldNamed(info, name);
  if (field === undefined) {
    throw new UndeclaredFieldError(`bucket ${where} declares no field "${name}". Its store fields are: ${declaredList(info, true)}. Add one with 'alter bucket ${info.name} in ${info.database} { add ${name} <type> }', or check the spelling`);
  }
  if (!isStoreType(field.type)) {
    throw refuseRequest(`field "${name}" of bucket ${where} is a ${field.type}, not a store. Its store fields are: ${declaredList(info, true)}. Write a scalar with insert, upsert or update`);
  }
  return field;
}
