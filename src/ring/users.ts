// SPDX-License-Identifier: Apache-2.0
//
// The seven user commands (create_user, alter_user, drop_user, grant_role, revoke_role, show_users and
// describe_user). Their members are written one by one and have no document table in ring-constants.json,
// so this file is the canonical layout of the wire's user documents (clients/wire/ringusers.go): member
// order, each member's type, absent rather than written as a default, and the credential the client
// derives from a password and never sends. The Go driver's CreateUser, AlterUser, DropUser, GrantRole,
// RevokeRole, ShowUsers and DescribeUser (clients/go/ring/users.go) are the reference.

import { randomBytes } from 'node:crypto';

import { decodeDocument, encodeDocument } from '../codec/index.js';
import { argon2id } from './argon2.js';
import { LIMIT } from './constants.js';
import { KEY_LENGTH, keysFromSaltedPassword } from './scram.js';
import { refuseBytes, refuseRequest } from './refusal.js';
import { isWellFormedText } from './primitives.js';

/** One role on one database; `db` `*` is every database. */
export interface RingUserGrant {
  role: string;
  db: string;
}

/** The Argon2id credential a client derives from a password: only the stored and server keys leave the process. */
export interface RingUserCredential {
  /** Always `scram-argon2id`. */
  algo: string;
  salt: Uint8Array;
  storedKey: Uint8Array;
  serverKey: Uint8Array;
  memory: number;
  iterations: number;
  parallelism: number;
}

/** The answer to a user change: the account's revision after it and the server's line. */
export interface RingUserResult {
  revision: bigint;
  result: string;
}

/** An account as the server reports it, never with credential material. */
export interface RingUserInfo {
  name: string;
  roles: readonly RingUserGrant[];
  enabled: boolean;
  /** Moves when the password changes or the account is disabled, which ends the account's sessions. */
  loginGeneration: bigint;
  created: Date;
  passwordChanged: Date;
  /** What a later change of this account passes as `expectSeq`. */
  revision: bigint;
}

/** Every account, the user store's revision and its drop fence. */
export interface RingUserList {
  users: readonly RingUserInfo[];
  revision: bigint;
  /** What the next createUser passes as `expectDropSeq`. */
  dropSeq: bigint;
}

/** One account and the store's drop fence. */
export interface RingUserDescription {
  user: RingUserInfo;
  dropSeq: bigint;
}

/** What alterUser changes is one or more of a new password, the enabled flag and the whole role list (an empty list removes every grant). */
export interface RingUserChange {
  password?: string;
  enabled?: boolean;
  /** The whole role list; an empty array removes every grant. */
  roles?: readonly RingUserGrant[];
  /** The revision the caller last read; the server refuses the change CONFLICT when the account has changed since. */
  expectSeq?: number | bigint;
}

/** What one user command carries. Which members a command takes is the wire's table. */
export interface RingUserCommand {
  name?: string;
  expectSeq?: number | bigint;
  expectDropSeq?: number | bigint;
  credential?: RingUserCredential;
  enabled?: boolean;
  roles?: readonly RingUserGrant[];
  grant?: RingUserGrant;
}

const COMMANDS = ['create_user', 'alter_user', 'drop_user', 'grant_role', 'revoke_role', 'show_users', 'describe_user'] as const;
const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

function int64(field: string, value: number | bigint): bigint {
  const whole = typeof value === 'bigint' ? value : Number.isSafeInteger(value) ? BigInt(value) : undefined;
  if (whole === undefined || whole < INT64_MIN || whole > INT64_MAX) {
    throw refuseRequest(`${field} is ${String(value)} and the wire holds an int64. Send a whole number, as a bigint past 2^53`);
  }
  return whole;
}

function checkText(field: string, text: string): string {
  if (text === '') throw refuseRequest(`the ${field} is empty. Name it`);
  if (!isWellFormedText(text)) throw refuseRequest(`the ${field} is not valid UTF-8. Send text`);
  if (/\p{Cc}/u.test(text)) throw refuseRequest(`the ${field} holds a control character. Send printable characters`);
  return text;
}

function grantsOf(grants: readonly RingUserGrant[]): Record<string, string>[] {
  return grants.map((grant) => ({ role: checkText('role', grant.role), db: checkText('database', grant.db) }));
}

function credentialOf(credential: RingUserCredential): Record<string, unknown> {
  return {
    algo: credential.algo,
    salt: credential.salt,
    stored_key: credential.storedKey,
    server_key: credential.serverKey,
    memory: BigInt(credential.memory),
    iterations: BigInt(credential.iterations),
    parallelism: credential.parallelism,
  };
}

/** The canonical bytes of one user command, or the local refusal naming what to send instead. */
export function encodeUserCommand(command: string, user: RingUserCommand): Uint8Array {
  if (!(COMMANDS as readonly string[]).includes(command)) {
    throw refuseRequest(`${command} is not a user command. Send one of ${COMMANDS.join(', ')}`);
  }
  const document: Record<string, unknown> = { cmd: command };
  if (command === 'show_users') {
    if (Object.keys(user).length !== 0) throw refuseRequest('show_users takes no member besides cmd. Remove the account members');
    return encodeDocument(document);
  }
  document['name'] = checkText('user name', user.name ?? '');
  if (user.expectSeq !== undefined) document['expect_seq'] = int64('expectSeq', user.expectSeq);
  switch (command) {
    case 'create_user':
      document['expect_drop_seq'] = int64('expectDropSeq', user.expectDropSeq ?? 0);
      document['roles'] = grantsOf(user.roles ?? []);
      if (user.credential === undefined) throw refuseRequest('create_user needs the credential derived from the password. Call createUser with the password');
      document['credential'] = credentialOf(user.credential);
      break;
    case 'alter_user':
      if (user.credential !== undefined) document['credential'] = credentialOf(user.credential);
      if (user.enabled !== undefined) document['enabled'] = user.enabled;
      if (user.roles !== undefined) document['roles'] = grantsOf(user.roles);
      if (user.credential === undefined && user.enabled === undefined && user.roles === undefined) {
        throw refuseRequest('alter_user changes nothing: send a new password, enabled, or the whole role list');
      }
      break;
    case 'grant_role':
    case 'revoke_role':
      if (user.grant === undefined) throw refuseRequest(`${command} needs a role and a database. Send grant: { role, db }`);
      document['role'] = checkText('role', user.grant.role);
      document['db'] = checkText('database', user.grant.db);
      break;
    default:
      break;
  }
  return encodeDocument(document);
}

/**
 * Derives the credential of `password` with a fresh random salt: the stored and server keys of
 * scram-argon2id. Only those leave the process; the Argon2id output, which would log in, is dropped here.
 */
export async function deriveCredential(password: string): Promise<RingUserCredential> {
  if (password === '') throw refuseRequest('the password is empty. Pass the password the account will log in with');
  const salt = new Uint8Array(randomBytes(LIMIT.CredentialSaltLen));
  const salted = await argon2id({
    password: new TextEncoder().encode(password),
    salt,
    iterations: LIMIT.CredentialIterations,
    memoryKiB: LIMIT.CredentialMemoryKiB,
    parallelism: LIMIT.CredentialParallelism,
    tagLength: KEY_LENGTH,
  });
  const keys = keysFromSaltedPassword(salted);
  salted.fill(0);
  return {
    algo: 'scram-argon2id',
    salt,
    storedKey: keys.storedKey,
    serverKey: keys.serverKey,
    memory: LIMIT.CredentialMemoryKiB,
    iterations: LIMIT.CredentialIterations,
    parallelism: LIMIT.CredentialParallelism,
  };
}

type UserDocument = Record<string, unknown>;

function documentOf(payload: Uint8Array): UserDocument {
  try {
    return decodeDocument(payload, 'bigint');
  } catch (error) {
    throw refuseBytes(`a user reply is not a BSON document: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function exact(read: UserDocument, expected: readonly string[], what: string): void {
  const names = Object.keys(read);
  if (names.length !== expected.length || names.some((name, at) => name !== expected[at])) {
    throw refuseBytes(`a ${what} reply is ${expected.join(', ')}, and nothing else: the server sent ${names.join(', ')}`);
  }
}

function whole(value: unknown, what: string): bigint {
  if (typeof value !== 'bigint') throw refuseBytes(`a ${what} of a user reply is not an int64`);
  if (value < 0n) throw refuseBytes(`a ${what} of a user reply is ${value}, and it is 0 or more`);
  return value;
}

function grantRows(value: unknown): RingUserGrant[] {
  if (!Array.isArray(value)) throw refuseBytes('the roles of a user reply are not an array');
  return value.map((entry) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) throw refuseBytes('a role of a user reply is not a document');
    const role = (entry as UserDocument)['role'];
    const db = (entry as UserDocument)['db'];
    if (typeof role !== 'string' || typeof db !== 'string') throw refuseBytes('a role of a user reply is not { role, db } as strings');
    return { role, db };
  });
}

function userRow(value: unknown): RingUserInfo {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw refuseBytes('an account of a user reply is not a document');
  const read = value as UserDocument;
  exact(read, ['name', 'roles', 'enabled', 'login_generation', 'created_ms', 'password_changed_ms', 'revision'], 'user');
  if (typeof read['name'] !== 'string' || typeof read['enabled'] !== 'boolean') throw refuseBytes('an account of a user reply has no name or enabled flag');
  return {
    name: read['name'],
    roles: grantRows(read['roles']),
    enabled: read['enabled'],
    loginGeneration: whole(read['login_generation'], 'login_generation'),
    created: new Date(Number(whole(read['created_ms'], 'created_ms'))),
    passwordChanged: new Date(Number(whole(read['password_changed_ms'], 'password_changed_ms'))),
    revision: whole(read['revision'], 'revision'),
  };
}

/** Reads the reply to create_user, alter_user, drop_user, grant_role or revoke_role. */
export function decodeUserResult(payload: Uint8Array): RingUserResult {
  const read = documentOf(payload);
  exact(read, ['cmd', 'name', 'revision', 'result'], 'user change');
  const command = read['cmd'];
  if (!['create_user', 'alter_user', 'drop_user', 'grant_role', 'revoke_role'].includes(command as string)) {
    throw refuseBytes(`asked a user change and the server answered ${String(command)}. Check that the server is a hoarddb server of this version`);
  }
  if (typeof read['name'] !== 'string' || read['name'] === '') throw refuseBytes('a user change reply has no account name');
  if (typeof read['result'] !== 'string' || read['result'] === '') throw refuseBytes('a user change reply has no result line');
  return { revision: whole(read['revision'], 'revision'), result: read['result'] };
}

/** Reads the reply to show_users. */
export function decodeUserList(payload: Uint8Array): RingUserList {
  const read = documentOf(payload);
  exact(read, ['cmd', 'revision', 'user_drop_seq', 'users'], 'show_users');
  if (read['cmd'] !== 'show_users') throw refuseBytes(`asked show_users and the server answered ${String(read['cmd'])}. Check that the server is a hoarddb server of this version`);
  if (!Array.isArray(read['users'])) throw refuseBytes('a show_users reply has no users array');
  return {
    users: read['users'].map(userRow),
    revision: whole(read['revision'], 'revision'),
    dropSeq: whole(read['user_drop_seq'], 'user_drop_seq'),
  };
}

/** Reads the reply to describe_user. */
export function decodeUserDescription(payload: Uint8Array): RingUserDescription {
  const read = documentOf(payload);
  exact(read, ['cmd', 'user_drop_seq', 'user'], 'describe_user');
  if (read['cmd'] !== 'describe_user') throw refuseBytes(`asked describe_user and the server answered ${String(read['cmd'])}. Check that the server is a hoarddb server of this version`);
  return { user: userRow(read['user']), dropSeq: whole(read['user_drop_seq'], 'user_drop_seq') };
}
