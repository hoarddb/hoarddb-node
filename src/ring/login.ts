// SPDX-License-Identifier: Apache-2.0
//
// The login of a ring connection: the challenge-response exchange (mechanism `scram-argon2id`) that every
// socket runs before anything else, and the state that outlives a socket. The password is sent to nobody:
// the client derives keys from it once and answers each connection's challenge with a proof, and the server
// proves in return that it holds the account's credential. The Go driver's internal/auth/login.go is the
// reference, and its rules are kept: keys are derived once per login, a node that challenges with another
// salt is lagging for 5 seconds and after that the password has changed, and a refusal that says the
// credential or the exchange is wrong ends the login for good so a bad password is sent once, not on every
// redial.

import { decodeDocument } from '../codec/index.js';
import { AuthenticationError, ConfigError, ProtocolError, type AuthFailReason } from '../errors.js';
import { DRIVER_VERSION } from '../version.js';
import { PROTOCOL_VERSION } from '../wire/frame.js';
import { Op, opName } from '../wire/opcodes.js';
import { argon2id } from './argon2.js';
import {
  GS2_HEADER, authMessage, checkUsername, clientFinal, clientFirstBare, clientProof, keysFromSaltedPassword, newClientNonce, parseServerFinal,
  parseServerFirst, serverSignatureChecks, type ScramChallenge, type ScramKeys, type ScramParams,
} from './scram.js';

/** What node:util's inspect.custom is, spelt out so that this file's declarations name no Node module and a consumer compiles with no @types/node. */
const INSPECT_CUSTOM = Symbol.for('nodejs.util.inspect.custom');

/** The AUTH_CHALLENGE and AUTH_PROOF opcodes of the exchange (the legacy table does not list them). */
export const AUTH_CHALLENGE = 0x05;
export const AUTH_PROOF = 0x06;
const MECHANISM = 'scram-argon2id';

/** How long a node may challenge with a salt other than the one this login derived at before the password is taken to have changed. */
export const LAG_GRACE_MS = 5000;
/** How long logins are held off after the server said this address failed too often. */
export const RATE_LIMITED_HOLD_MS = 5000;

/** One frame of the exchange: the opcode and the BSON payload. */
export interface LoginFrame {
  opcode: number;
  payload: Uint8Array;
}

/** What a login sends its frames over: one connection, which writes the request document and returns the frame that answers it. */
export interface LoginTransport {
  exchange(opcode: number, request: Record<string, unknown>): Promise<LoginFrame>;
}

/** What the server said in AUTH_OK. */
export interface LoginInfo {
  serverVersion: string;
  protocolVersion: number;
  capabilities: string[];
  /** The shortest new password the server accepts. */
  passwordMinLength: number;
}

/** Derives the salted password; Argon2id unless a test puts a faster function here. */
export type DeriveSalted = (password: Uint8Array, salt: Uint8Array, params: ScramParams) => Promise<Uint8Array>;

/** What a login needs. */
export interface LoginOptions {
  username: string;
  password: string;
  /** What the server's log shows for this client; `hoarddb-node/<version>` when absent. */
  clientName?: string;
  /** The clock, in milliseconds; only the lag grace and the rate-limit hold read it. */
  now?: () => number;
  deriveSalted?: DeriveSalted;
  newNonce?: () => string;
  /** Called each time the password is run through the derivation, so a test can count them. */
  onDerive?: () => void;
}

const AUTH_FAIL_NAMES: ReadonlyMap<number, string> = new Map([
  [1, 'CREDENTIALS'], [5, 'PROTOCOL_MISMATCH'], [6, 'RATE_LIMITED'], [7, 'ALREADY_AUTHED'], [8, 'INTERNAL'], [9, 'EXCHANGE'],
]);
const LEGACY_REASONS: ReadonlyMap<number, AuthFailReason> = new Map([
  [1, 'CREDENTIALS'], [5, 'PROTOCOL_MISMATCH'], [6, 'RATE_LIMITED'], [7, 'ALREADY_AUTHED'], [8, 'INTERNAL'],
]);

const authFailName = (code: number): string => AUTH_FAIL_NAMES.get(code) ?? `UNKNOWN(${code})`;

/** The server refused the login: AUTH_FAIL with its reason code (1 credentials, 5 protocol mismatch, 6 rate limited, 7 already authenticated, 8 internal, 9 exchange). */
export class LoginRefusedError extends AuthenticationError {
  readonly authFailCode: number;

  constructor(address: string, username: string, code: number, serverMessage: string) {
    const name = code === 0 ? 'NOT_SUCCESSFUL' : authFailName(code);
    super({
      message: `${address} refused the login of user "${username}" (${name}): ${serverMessage}. ${fixFor(code, username)}`,
      operation: 'auth',
      target: address,
      reason: LEGACY_REASONS.get(code) ?? 'CREDENTIALS',
      retryable: code === 6 || code === 8,
    });
    this.authFailCode = code;
  }
}

function fixFor(code: number, username: string): string {
  switch (code) {
    case 1:
      return `Check the user name and the password in the client options (user "${username}"); the root password is HOARDDB_ROOT_PASSWORD on the server. The login is not sent again, because repeated failures lock this address out`;
    case 5:
      return 'The server speaks another protocol version than this driver. Upgrade the driver or the server';
    case 6:
      return 'The server is refusing logins from this address for a while after too many failures. Wait a few seconds and connect again';
    case 7:
      return 'A second login was sent on a connection that was logged in. This is a driver bug; please report it';
    case 8:
      return 'The server could not check the login just now, which is not a credential failure. Try again shortly or use another node';
    case 9:
      return 'The login exchange broke a rule the server holds it to. This is a driver bug; please report it';
    default:
      return 'A server newer than this driver may have sent a reason it does not know. Upgrade the driver';
  }
}

/** The login was refused earlier and is not sent again; the refusal is its cause. */
export class LoginEndedError extends AuthenticationError {
  readonly authFailCode: number;

  constructor(refused: LoginRefusedError, username: string) {
    super({
      message: `the login of user "${username}" was refused earlier and is not sent again: ${refused.message}`,
      operation: 'auth',
      ...(refused.target === undefined ? {} : { target: refused.target }),
      reason: refused.reason,
      cause: refused,
    });
    this.authFailCode = refused.authFailCode;
  }
}

/** Logins are held off for a few seconds after a rate-limited refusal. */
export class LoginHoldingOffError extends AuthenticationError {
  constructor(until: number, refused: LoginRefusedError) {
    super({
      message: `holding off logins until ${new Date(until).toISOString()} after: ${refused.message}`,
      operation: 'auth',
      reason: 'RATE_LIMITED',
      retryable: true,
      cause: refused,
    });
  }
}

/** Every node now challenges with a salt other than the one this login derived at: the account's password changed. */
export class PasswordChangedError extends AuthenticationError {
  constructor(username: string) {
    super({
      message: `the password for user "${username}" changed; reconnect with the new password (create a new client with it)`,
      operation: 'auth',
    });
  }
}

/** The server could not prove it holds the account's credential: it is not the node it claims to be. */
export class ServerProofError extends AuthenticationError {
  constructor(address: string, username: string, detail: string) {
    super({
      message: `the server at ${address} could not prove it holds the credential of user "${username}" (${detail}); it is not the hoarddb node it claims to be, or its user store is damaged. Nothing was sent after the login`,
      operation: 'auth',
      target: address,
    });
  }
}

/** A node challenged with a salt other than the one this login derived at, inside the grace: it may not have applied the account's latest change yet. */
export class LaggingNodeError extends AuthenticationError {
  constructor(address: string, username: string) {
    super({
      message: `the server at ${address} challenged the login of user "${username}" with a salt other than the one this client derived its keys at; the node may not have applied the account's latest change yet, so no proof was sent. Retry in a moment or use another node`,
      operation: 'auth',
      target: address,
      retryable: true,
    });
  }
}

/** The challenge broke the grammar or the window of the mechanism, so nothing was derived or sent. */
export class ChallengeRefusedError extends ProtocolError {
  constructor(address: string, detail: string) {
    super({
      message: `the server at ${address} sent a login challenge this driver refuses, so nothing was derived or sent: ${detail}`,
      operation: 'auth',
      target: address,
    });
  }
}

/** The server answered AUTH with something that is neither a challenge nor a refusal of the login. */
export class UnexpectedAuthReplyError extends ProtocolError {
  constructor(address: string, detail: string) {
    super({ message: `the server at ${address} answered AUTH with ${detail}. The connection was discarded`, operation: 'auth', target: address });
  }
}

interface DerivedKeys {
  salt: Uint8Array;
  params: ScramParams;
  keys: ScramKeys;
}

interface Sighting {
  salt: Uint8Array;
  params: ScramParams;
  address: string;
  at: number;
}

const sameBytes = (left: Uint8Array, right: Uint8Array): boolean => left.length === right.length && left.every((byte, index) => byte === right[index]);
const sameChallenge = (held: { salt: Uint8Array; params: ScramParams }, offered: ScramChallenge): boolean =>
  sameBytes(held.salt, offered.salt) &&
  held.params.iterations === offered.params.iterations && held.params.memoryKiB === offered.params.memoryKiB && held.params.parallelism === offered.params.parallelism;

const numberOf = (value: unknown): number | undefined => (typeof value === 'number' ? value : typeof value === 'bigint' ? Number(value) : undefined);

/**
 * One account's login, shared by every connection of a client. Its password is held as bytes until the keys
 * are derived and cleared then; its keys and its end are what a redial needs.
 */
export class RingLogin {
  readonly username: string;

  readonly #usernameProblem: string | undefined;
  readonly #clientName: string;
  readonly #now: () => number;
  readonly #deriveSalted: DeriveSalted;
  readonly #newNonce: () => string;
  readonly #onDerive: (() => void) | undefined;
  #password: Uint8Array | undefined;
  #keys: DerivedKeys | undefined;
  #deriving: Promise<DerivedKeys> | undefined;
  #sighting: Sighting | undefined;
  #ended: Error | undefined;
  #held: { refused: LoginRefusedError; until: number } | undefined;

  constructor(options: LoginOptions) {
    this.username = options.username;
    this.#usernameProblem = checkUsername(options.username);
    this.#clientName = options.clientName ?? `hoarddb-node/${DRIVER_VERSION}`;
    this.#now = options.now ?? Date.now;
    this.#deriveSalted = options.deriveSalted ?? ((password, salt, params) => argon2id({ password, salt, iterations: params.iterations, memoryKiB: params.memoryKiB, parallelism: params.parallelism, tagLength: 32 }));
    this.#newNonce = options.newNonce ?? newClientNonce;
    this.#onDerive = options.onDerive;
    this.#password = options.password === '' ? undefined : new TextEncoder().encode(options.password);
  }

  /** Throws when a login cannot be tried: no password, a user name the server refuses, a login that ended, or one held off. */
  ready(): void {
    if (this.#usernameProblem !== undefined) {
      throw new ConfigError('INVALID_OPTIONS', {
        message: `the user ${JSON.stringify(this.username)} cannot log in: ${this.#usernameProblem}. Use the user name the server was given`,
        operation: 'connect',
      });
    }
    if (this.#password === undefined && this.#keys === undefined && this.#ended === undefined) {
      throw new ConfigError('INVALID_OPTIONS', {
        message: `No password for user "${this.username}": pass { password } in the options. The password is never sent; the driver derives a key from it and proves it holds it`,
        operation: 'connect',
      });
    }
    if (this.#ended !== undefined) throw this.#ended;
    if (this.#held !== undefined && this.#now() < this.#held.until) throw new LoginHoldingOffError(this.#held.until, this.#held.refused);
  }

  /** Runs the exchange on one connection and returns what the server said. */
  async exchange(transport: LoginTransport, address: string): Promise<LoginInfo> {
    this.ready();
    const clientNonce = this.#newNonce();
    const bare = clientFirstBare(this.username, clientNonce);
    const challengeFrame = await transport.exchange(Op.AUTH, {
      mechanism: MECHANISM,
      message: GS2_HEADER + bare,
      protocol_version: BigInt(PROTOCOL_VERSION),
      capabilities: [],
      client: this.#clientName,
    });
    if (challengeFrame.opcode !== AUTH_CHALLENGE) throw this.#refused(challengeFrame, address);
    let serverFirst: string;
    try {
      const document = decodeDocument(challengeFrame.payload, 'safe');
      if (typeof document['message'] !== 'string') throw new Error('it has no message');
      serverFirst = document['message'];
    } catch (error) {
      throw new ChallengeRefusedError(address, `its payload does not decode (${(error as Error).message})`);
    }
    let offered: ScramChallenge;
    try {
      offered = parseServerFirst(serverFirst, clientNonce);
    } catch (error) {
      throw new ChallengeRefusedError(address, (error as Error).message);
    }
    const derived = await this.#keysFor(address, offered);
    const message = authMessage(bare, serverFirst, offered.nonce);
    const resultFrame = await transport.exchange(AUTH_PROOF, { message: clientFinal(offered.nonce, clientProof(derived.keys, message)) });
    if (resultFrame.opcode !== Op.AUTH_OK) throw this.#refused(resultFrame, address);
    const info = this.#accepted(address, derived.keys.serverKey, message, resultFrame.payload);
    this.#sighting = undefined;
    return info;
  }

  /** Reads AUTH_OK: the server's proof first, and no other field until it checks. */
  #accepted(address: string, serverKey: Uint8Array, message: Uint8Array, payload: Uint8Array): LoginInfo {
    let fields: Record<string, unknown>;
    try {
      fields = decodeDocument(payload, 'safe');
    } catch (error) {
      throw this.#end(new ServerProofError(address, this.username, `its AUTH_OK does not decode: ${(error as Error).message}`));
    }
    const serverFinal = fields['server_final'];
    if (typeof serverFinal !== 'string' || serverFinal === '') throw this.#end(new ServerProofError(address, this.username, 'its AUTH_OK carries no server_final'));
    let signature: Uint8Array;
    try {
      signature = parseServerFinal(serverFinal);
    } catch (error) {
      throw this.#end(new ServerProofError(address, this.username, (error as Error).message));
    }
    if (!serverSignatureChecks(serverKey, message, signature)) {
      throw this.#end(new ServerProofError(address, this.username, "its server_final does not check against this login's keys"));
    }
    if (fields['success'] !== true) {
      throw new LoginRefusedError(address, this.username, 0, typeof fields['message'] === 'string' ? fields['message'] : 'no reason given');
    }
    const capabilities = fields['capabilities'];
    return {
      serverVersion: typeof fields['server_version'] === 'string' ? fields['server_version'] : '',
      protocolVersion: numberOf(fields['protocol_version']) ?? 0,
      capabilities: Array.isArray(capabilities) ? capabilities.filter((entry): entry is string => typeof entry === 'string') : [],
      passwordMinLength: numberOf(fields['password_min_length']) ?? 0,
    };
  }

  /** The error for an answer that is not the one the exchange waits for, and what it does to the login. */
  #refused(frame: LoginFrame, address: string): Error {
    if (frame.opcode === Op.AUTH_FAIL) {
      let reason = 1;
      let serverMessage = '';
      try {
        const document = frame.payload.length === 0 ? {} : decodeDocument(frame.payload, 'safe');
        const raw = numberOf(document['reason']);
        reason = raw === undefined || raw <= 0 || raw > 0xff ? 1 : raw;
        if (typeof document['message'] === 'string') serverMessage = document['message'];
      } catch (error) {
        serverMessage = `the AUTH_FAIL did not decode (${(error as Error).message})`;
      }
      const refused = new LoginRefusedError(address, this.username, reason, serverMessage);
      if (reason === 1 || reason === 5 || reason === 9) this.#end(new LoginEndedError(refused, this.username));
      else if (reason === 6) this.#held = { refused, until: this.#now() + RATE_LIMITED_HOLD_MS };
      return refused;
    }
    if (frame.opcode === Op.ERROR) {
      let detail = 'an error';
      try {
        const document = decodeDocument(frame.payload, 'safe');
        detail = `an error (${String(numberOf(document['code']) ?? 'no code')}): ${typeof document['message'] === 'string' ? document['message'] : ''}`;
      } catch {
        detail = 'an error that does not decode';
      }
      return new UnexpectedAuthReplyError(address, detail);
    }
    return new UnexpectedAuthReplyError(address, `an unexpected ${opName(frame.opcode)} frame`);
  }

  async #keysFor(address: string, offered: ScramChallenge): Promise<DerivedKeys> {
    const derived = this.#keys ?? (await this.#deriveOnce(offered));
    if (sameChallenge(derived, offered)) return derived;
    throw this.#foreignSalt(address, offered);
  }

  /** One derivation at a time: connections that arrive while it runs wait for its keys instead of starting their own. */
  #deriveOnce(offered: ScramChallenge): Promise<DerivedKeys> {
    this.#deriving ??= this.#derive(offered).finally(() => {
      this.#deriving = undefined;
    });
    return this.#deriving;
  }

  async #derive(offered: ScramChallenge): Promise<DerivedKeys> {
    if (this.#ended !== undefined) throw this.#ended;
    if (this.#keys !== undefined) return this.#keys;
    const password = this.#password;
    if (password === undefined) throw new ConfigError('INVALID_OPTIONS', { message: `No password for user "${this.username}"`, operation: 'connect' });
    this.#onDerive?.();
    const salted = await this.#deriveSalted(password, offered.salt, offered.params);
    const derived: DerivedKeys = { salt: new Uint8Array(offered.salt), params: { ...offered.params }, keys: keysFromSaltedPassword(salted) };
    salted.fill(0);
    password.fill(0);
    this.#password = undefined;
    this.#keys = derived;
    return derived;
  }

  /** A node challenged with a salt this login did not derive at: lagging within the grace, a changed password after it. */
  #foreignSalt(address: string, offered: ScramChallenge): Error {
    const now = this.#now();
    const seen = this.#sighting;
    if (seen !== undefined && sameChallenge(seen, offered) && (now - seen.at >= LAG_GRACE_MS || seen.address !== address)) {
      return this.#end(new PasswordChangedError(this.username));
    }
    if (seen === undefined || !sameChallenge(seen, offered)) {
      this.#sighting = { salt: new Uint8Array(offered.salt), params: { ...offered.params }, address, at: now };
    }
    return new LaggingNodeError(address, this.username);
  }

  /** Ends the login for good: every later exchange fails at ready(), and the password is dropped. */
  #end(reason: Error): Error {
    if (this.#ended === undefined) {
      this.#ended = reason;
      this.#password?.fill(0);
      this.#password = undefined;
    }
    return this.#ended;
  }

  toString(): string {
    return `RingLogin{user=${JSON.stringify(this.username)}}`;
  }

  toJSON(): { username: string } {
    return { username: this.username };
  }

  [INSPECT_CUSTOM](): string {
    return this.toString();
  }
}
