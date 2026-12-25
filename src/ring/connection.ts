// SPDX-License-Identifier: Apache-2.0
//
// One socket to one member, as the ring driver uses it. The Go driver's ring/client.go and ring/link.go are
// the reference. What differs from the earlier connection of this package (connection.ts) is the point: many
// requests are in flight at once and each reply is matched to its request by id, whatever the order; a
// caller's deadline or abort ends that caller's wait and never the socket; and a socket that is not taking
// bytes stops admitting requests instead of buffering them. What stays: the server's key is judged before
// the first byte is written, and the login is the first thing on the socket.
//
// Two rules break silently when they are broken, so they are here and not in the pool: the cap refusal is
// recognised wherever it arrives (before the login, in answer to it, or as a frame with no request id) and
// says how to fix it, and a reply nobody waits for is dropped rather than read as somebody else's.

import { isIP } from 'node:net';
import { connect as connectTls, type TLSSocket } from 'node:tls';

import { decodeDocument, encodeDocument } from '../codec/index.js';
import {
  AbortedError, ClientClosedError, ConnectionError, FrameTooLargeError, HoardDBError, InternalError, InvalidArgumentError, OverloadedError, ProtocolError,
  RequestTimeoutError, errorFromErrorPayload, isHoardDBError, type ErrorInit,
} from '../errors.js';
import { decideTrust, publicKeyOfCertificate, type TrustPolicy } from '../trust.js';
import { FrameDecoder, FrameError, MAX_LENGTH, MIN_LENGTH, encodeFrameHeader, isZeroRequestId, newRequestId, requestIdHex, type Frame } from '../wire/frame.js';
import { Op, opName } from '../wire/opcodes.js';
import type { LoginFrame, LoginTransport, RingLogin } from './login.js';

/** The only protocol this driver speaks, offered and required in both directions. */
const ALPN = 'hoarddb/1';
const KEEP_ALIVE_MS = 60_000;
const DEFAULT_DIAL_TIMEOUT_MS = 10_000;
/** The most requests one connection has in flight at once; the server's own control channel takes 256. */
export const DEFAULT_MAX_IN_FLIGHT = 256;
/** How long a socket may take no bytes before it is ended; a request that was given more time than this extends it. */
export const DEFAULT_WRITE_STALL_MS = 1000;
/** The wire code of a connection refused at a cap, and of a login that is gone. */
const OVERLOADED_CODE = 0x0d;
const NOT_AUTHENTICATED_CODE = 0x0c;

/** The fix a refusal at the server's per-address connection limit carries. */
export const TOO_MANY_CONNECTIONS_FIX =
  'To fix it, lower poolSize (a client opens up to 8 connections to each member by default), ' +
  'share one client across the program instead of connecting once per worker, ' +
  'or raise HOARDDB_TCP_MAX_CONNS_PER_IP (tcp.max_conns_per_ip) on the server';

/**
 * The server refused the connection because this host holds as many as it admits (or the server as a whole
 * does). Test for it with `instanceof`; it is also an OverloadedError, and repeating it later may work.
 */
export class TooManyConnectionsError extends OverloadedError {
  constructor(address: string, serverMessage: string, extra: Partial<ErrorInit> = {}) {
    const said = serverMessage.replace(/;\s*retry shortly$/, '');
    super({
      message: `${address} refused this connection (too many connections from this host): ${said}. ${TOO_MANY_CONNECTIONS_FIX}`,
      operation: 'connect',
      target: address,
      wireCode: OVERLOADED_CODE,
      retryable: true,
      hint: TOO_MANY_CONNECTIONS_FIX,
      ...extra,
    });
  }
}

/** What one dial needs. */
export interface RingConnectionOptions {
  host: string;
  port: number;
  /** Which of several configured hosts this is, for the positional list of pins. */
  hostIndex?: number;
  trust: TrustPolicy;
  /** The account every connection of a client logs in with; shared, so its keys are derived once. */
  login: RingLogin;
  /** The whole dial, handshake and login, in milliseconds; 10 000 when absent. */
  dialTimeoutMs?: number;
  /** The most requests in flight on this socket at once; 256 when absent. */
  maxInFlight?: number;
  /** How long a socket may take no bytes before it is ended; 1000 when absent. */
  writeStallMs?: number;
  /** Aborts the dial only. */
  signal?: AbortSignal;
}

/** What one request may carry beyond its payload. */
export interface RingCall {
  /** The request id; a fresh one when absent. A repeat of a write must reuse the id of the first send. */
  id?: Uint8Array;
  /** How long this caller waits, in milliseconds. It ends the wait, never the connection. */
  timeoutMs?: number;
  /** Ends this caller's wait, never the connection. */
  signal?: AbortSignal;
}

interface Entry {
  opcode: number;
  payload: Uint8Array;
  id: Uint8Array;
  hex: string;
  resolve: (frame: Frame) => void;
  reject: (error: Error) => void;
  /** Set when the frame went into the socket's buffer. */
  written: boolean;
  deadlineAt: number | undefined;
  timer: NodeJS.Timeout | undefined;
  detach: () => void;
}

interface LoginWaiter {
  id: Uint8Array;
  resolve: (frame: LoginFrame) => void;
  reject: (error: Error) => void;
}

type Phase = 'login' | 'open' | 'closed';

const addressOf = (host: string, port: number): string => `${host.includes(':') ? `[${host}]` : host}:${port}`;

/**
 * The reason a connection ended, for a request that was written to it and not answered: the same error
 * with `writeOutcome` `unknown`, because the server may or may not have applied what it was sent. It is a
 * copy, so the reason itself still says nothing of a request that was never on the connection.
 */
function sentAndLost(reason: Error): Error {
  if (!(reason instanceof HoardDBError) || reason.writeOutcome !== undefined) return reason;
  const lost = Object.create(Object.getPrototypeOf(reason) as object, Object.getOwnPropertyDescriptors(reason)) as HoardDBError;
  Object.defineProperty(lost, 'writeOutcome', { value: 'unknown', enumerable: true });
  return lost;
}

/** Marks an error as one that left no byte of the request on any connection, unless it already says what became of the request. */
export function notSent<T extends HoardDBError>(error: T): T {
  if (error.writeOutcome === undefined) Object.defineProperty(error, 'writeOutcome', { value: 'not_applied', enumerable: true });
  return error;
}

/** The code and message of an ERROR payload, or undefined when it does not decode. */
function errorFields(payload: Uint8Array): { code: number | undefined; message: string } | undefined {
  try {
    const fields = decodeDocument(payload, 'safe');
    const raw = fields['code'];
    return { code: typeof raw === 'number' ? raw : typeof raw === 'bigint' ? Number(raw) : undefined, message: typeof fields['message'] === 'string' ? fields['message'] : '' };
  } catch {
    return undefined;
  }
}

/** The server's sentence of a cap refusal, or undefined when the frame is anything else. */
function capRefusal(frame: { opcode: number; payload: Uint8Array }): string | undefined {
  if (frame.opcode !== Op.ERROR) return undefined;
  const fields = errorFields(frame.payload);
  return fields?.code === OVERLOADED_CODE ? fields.message : undefined;
}

/**
 * One authenticated TCP+TLS connection to one member. Safe to share between any number of callers on one
 * event loop; every method returns a promise and none blocks.
 */
export class RingConnection {
  /**
   * Opens the socket, judges the server's key, and logs in. Nothing is written before the key is accepted,
   * so an untrusted server never sees even the first frame. The returned connection is trusted and
   * authenticated, or the promise rejects and no socket is left open.
   */
  static async dial(options: RingConnectionOptions): Promise<RingConnection> {
    options.login.ready();
    const { host, port } = options;
    const address = addressOf(host, port);
    const timeoutMs = options.dialTimeoutMs ?? DEFAULT_DIAL_TIMEOUT_MS;
    if (options.signal?.aborted === true) throw new AbortedError({ message: `connect to ${address} was aborted.`, operation: 'connect', target: address, cause: options.signal.reason });

    const socket = connectTls({
      host,
      port,
      servername: isIP(host) !== 0 ? undefined : host,
      ALPNProtocols: [ALPN],
      minVersion: 'TLSv1.3',
      // The certificate is judged by the trust policy, never by the verifier: the key is pinned, and a self-signed server is the normal case.
      rejectUnauthorized: false,
    });
    const connection = new RingConnection(socket, address, options.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT, options.writeStallMs ?? DEFAULT_WRITE_STALL_MS);

    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    const bounds = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new ConnectionError({ message: `Could not connect to ${address}: the handshake and the login did not finish in ${timeoutMs} ms. Is hoardDB-server running there, and does this host reach it?`, operation: 'connect', target: address })),
        timeoutMs,
      );
      onAbort = (): void => reject(new AbortedError({ message: `connect to ${address} was aborted.`, operation: 'connect', target: address, cause: options.signal?.reason }));
      options.signal?.addEventListener('abort', onAbort, { once: true });
    });
    // The bounds race is what ends a dial that hangs; its rejection is always consumed by the race below.
    bounds.catch(() => undefined);
    try {
      await Promise.race([connection.#open(options, host, port), bounds, connection.#failure]);
    } catch (error) {
      const reason = isHoardDBError(error) ? error : new InternalError({ message: `The dial to ${address} failed: ${(error as Error).message}`, operation: 'connect', target: address, cause: error });
      connection.#end(reason);
      throw reason;
    } finally {
      clearTimeout(timer);
      if (onAbort !== undefined) options.signal?.removeEventListener('abort', onAbort);
    }
    return connection;
  }

  /** `host:port`, as the trust store writes it. */
  readonly address: string;
  /** The SHA-256 fingerprint of the key the server presented, once it was accepted. */
  fingerprint = '';
  /** The shortest new password the server accepts, from the login. */
  passwordMinLength = 0;

  readonly #socket: TLSSocket;
  readonly #maxInFlight: number;
  readonly #writeStallMs: number;
  readonly #decoder = new FrameDecoder();
  readonly #pending = new Map<string, Entry>();
  readonly #waiting: Entry[] = [];
  readonly #closeListeners: ((reason: Error | undefined) => void)[] = [];
  readonly #failure: Promise<never>;
  #rejectFailure: (error: Error) => void = () => undefined;
  #phase: Phase = 'login';
  /** The TLS handshake finished: a socket error before that is a connect failure. */
  #secured = false;
  #loginWaiter: LoginWaiter | undefined;
  #blocked = false;
  #stallTimer: NodeJS.Timeout | undefined;
  #endedBy: Error | undefined;
  #closedByCaller = false;
  #answered = false;
  #firstReply: (() => void) | undefined;

  private constructor(socket: TLSSocket, address: string, maxInFlight: number, writeStallMs: number) {
    this.#socket = socket;
    this.address = address;
    this.#maxInFlight = Math.max(1, Math.floor(maxInFlight));
    this.#writeStallMs = writeStallMs;
    this.#failure = new Promise<never>((_resolve, reject) => {
      this.#rejectFailure = reject;
    });
    this.#failure.catch(() => undefined);
    // No reader yet: until the key is accepted the socket stays paused, so whatever an untrusted peer
    // sends waits in the kernel, never in the decoder.
    socket.on('error', (error: NodeJS.ErrnoException) => {
      const why = String(error.code ?? error.errno ?? error.message);
      // The socket's error is the cause: its errno, syscall and address tell a refused port from an unreachable host.
      this.#end(this.#secured ? this.#connectionError(`the socket failed (${why})`, error) : new ConnectionError({
        message: `Could not connect to ${this.address} (${why}). Is hoardDB-server running there, and does this host reach it?`, operation: 'connect', target: this.address, cause: error,
      }));
    });
    socket.on('end', () => this.#end(this.#connectionError('the server ended the connection')));
    socket.on('close', () => this.#end(this.#connectionError('the server closed the connection')));
  }

  /** Requests written and waiting for their reply. */
  get inFlight(): number {
    return this.#pending.size;
  }

  /** Requests held back: at maxInFlight, or while the socket is full. */
  get queued(): number {
    return this.#waiting.length;
  }

  /** The socket's buffer is full: nothing more is written until it empties. */
  get blocked(): boolean {
    return this.#blocked;
  }

  get closed(): boolean {
    return this.#phase === 'closed';
  }

  /** Whether the server has sent any frame for a request on this connection: a login says nothing, so a pool does not forget its redial ladder on one. */
  get answered(): boolean {
    return this.#answered;
  }

  /** Called once, when the first frame that is not part of the login arrives (or at once when one already has). */
  onFirstReply(listener: () => void): void {
    if (this.#answered) listener();
    else this.#firstReply = listener;
  }

  /** Called once when the connection ends: with the reason, or undefined when the caller closed it. */
  onClose(listener: (reason: Error | undefined) => void): void {
    if (this.#phase === 'closed') listener(this.#closedByCaller ? undefined : this.#endedBy);
    else this.#closeListeners.push(listener);
  }

  /**
   * Sends one request and returns the frame that answers it, an ERROR frame included: only the caller knows
   * what an error payload means. Rejects when the request cannot be sent (the error says nothing was
   * written), when the connection ends, or when the caller's own deadline or signal ends the wait.
   */
  request(opcode: number, payload: Uint8Array, call: RingCall = {}): Promise<Frame> {
    if (this.#phase === 'closed') return Promise.reject(this.#closedByCaller || this.#endedBy === undefined ? this.#closedError(true) : this.#notSentVariant(this.#endedBy));
    const id = call.id ?? newRequestId();
    const refusal = this.#refuseRequest(id, payload, call);
    if (refusal !== undefined) return Promise.reject(refusal);
    return new Promise<Frame>((resolve, reject) => {
      const hex = requestIdHex(id);
      const entry: Entry = {
        opcode, payload, id, hex, resolve, reject, written: false, timer: undefined, detach: () => undefined,
        deadlineAt: call.timeoutMs === undefined ? undefined : Date.now() + call.timeoutMs,
      };
      this.#watch(entry, call);
      this.#waiting.push(entry);
      this.#admit();
    });
  }

  /** Ends the connection. Everything in flight or waiting is refused with ClientClosedError. Safe to call twice. */
  close(): void {
    this.#closedByCaller = true;
    this.#end(this.#closedError(false));
  }

  /**
   * Ends the connection because its member left the cluster, with `reason` as the error of every request in
   * flight (the request was sent, so its outcome is not known) and a not-sent variant of it for every request
   * still waiting. The client is not closed, so none of them is told that it is. Safe to call twice.
   */
  retire(reason: Error): void {
    this.#end(reason);
  }

  #refuseRequest(id: Uint8Array, payload: Uint8Array, call: RingCall): Error | undefined {
    if (id.length !== 16) return notSent(new InvalidArgumentError({ message: `a request id is 16 bytes, not ${id.length}. Nothing was sent`, operation: 'request', target: this.address }));
    if (isZeroRequestId(id)) {
      return notSent(new InvalidArgumentError({ message: 'a request id of all zeros is the server\'s way of refusing a connection, not a request id. Nothing was sent; leave the id out to get a fresh one', operation: 'request', target: this.address }));
    }
    const hex = requestIdHex(id);
    if (this.#pending.has(hex) || this.#waiting.some((entry) => entry.hex === hex)) {
      return notSent(new InvalidArgumentError({ message: `request id ${hex} is already in flight on this connection; ids must be unique among the requests waiting for an answer. Nothing was sent`, operation: 'request', target: this.address, requestId: hex }));
    }
    const frameBytes = MIN_LENGTH + payload.length;
    if (frameBytes > MAX_LENGTH) {
      return notSent(new FrameTooLargeError({
        message: `the request is ${frameBytes} bytes and a frame holds at most ${MAX_LENGTH}. Nothing was sent. Send it as several smaller requests`,
        operation: 'request', target: this.address, requestId: hex, encodedBytes: payload.length,
      }));
    }
    if (call.signal?.aborted === true) {
      return notSent(new AbortedError({ message: `the request to ${this.address} was aborted before it was sent. Nothing was sent`, operation: 'request', target: this.address, requestId: hex, cause: call.signal.reason }));
    }
    return undefined;
  }

  /** Arms the caller's deadline and signal for one request: each ends that wait and nothing else. */
  #watch(entry: Entry, call: RingCall): void {
    const finish = (error: HoardDBError): void => {
      if (!this.#drop(entry)) return;
      entry.reject(error);
      this.#admit();
    };
    const verdict = (wording: string, make: (init: ErrorInit) => HoardDBError, cause?: unknown): HoardDBError => {
      const base: ErrorInit = { message: '', operation: 'request', target: this.address, requestId: entry.hex };
      if (!entry.written) {
        return notSent(make({ ...base, message: `${wording} while it waited for its turn on ${this.address}, so it was never sent. Nothing was written`, ...(cause === undefined ? {} : { cause }) }));
      }
      return make({
        ...base, writeOutcome: 'unknown', ...(cause === undefined ? {} : { cause }),
        message: `no answer to ${opName(entry.opcode)} (request id ${entry.hex}) from ${this.address} ${wording}, so the server may or may not have applied it. To repeat a write safely, send it again with the same request id. The connection was kept`,
      });
    };
    if (call.timeoutMs !== undefined) {
      entry.timer = setTimeout(() => finish(verdict(`within ${call.timeoutMs} ms`, (init) => new RequestTimeoutError(init))), call.timeoutMs);
    }
    if (call.signal !== undefined) {
      const signal = call.signal;
      const onAbort = (): void => finish(verdict('before the caller aborted it', (init) => new AbortedError(init), signal.reason));
      signal.addEventListener('abort', onAbort, { once: true });
      entry.detach = (): void => signal.removeEventListener('abort', onAbort);
    }
  }

  /** Removes a request from the queue or the table and puts its timers away; false when it was already gone. */
  #drop(entry: Entry): boolean {
    clearTimeout(entry.timer);
    entry.detach();
    if (this.#pending.get(entry.hex) === entry) {
      this.#pending.delete(entry.hex);
      return true;
    }
    const at = this.#waiting.indexOf(entry);
    if (at < 0) return false;
    this.#waiting.splice(at, 1);
    return true;
  }

  /** Writes waiting requests, in order, while a slot is free and the socket is taking bytes. */
  #admit(): void {
    while (this.#phase === 'open' && !this.#blocked && this.#pending.size < this.#maxInFlight && this.#waiting.length > 0) {
      const entry = this.#waiting.shift() as Entry;
      this.#pending.set(entry.hex, entry);
      entry.written = true;
      try {
        // The header and its payload are one write on the wire: a reader between them would see a frame with no body.
        this.#socket.cork();
        const headerTaken = this.#socket.write(encodeFrameHeader(entry.opcode, entry.id, entry.payload.length));
        const payloadTaken = this.#socket.write(entry.payload);
        this.#socket.uncork();
        if (!(headerTaken && payloadTaken)) this.#block(entry);
      } catch (error) {
        this.#end(this.#connectionError(`the request could not be written (${(error as Error).message})`));
        return;
      }
    }
  }

  /** The socket's buffer is full: stop admitting until it drains, and end the connection if it never does. */
  #block(entry: Entry): void {
    this.#blocked = true;
    const allowed = Math.max(this.#writeStallMs, entry.deadlineAt === undefined ? 0 : entry.deadlineAt - Date.now());
    this.#stallTimer = setTimeout(() => {
      this.#end(this.#connectionError(
        `${this.address} took no bytes for ${allowed} ms, so the connection was ended (a TLS connection cannot continue after a write that stalled). ` +
        'The server is overloaded or the network is stalled: send fewer requests at once, or raise poolSize',
      ));
    }, allowed);
    this.#socket.once('drain', () => {
      clearTimeout(this.#stallTimer);
      this.#stallTimer = undefined;
      this.#blocked = false;
      this.#admit();
    });
  }

  async #open(options: RingConnectionOptions, host: string, port: number): Promise<void> {
    const socket = this.#socket;
    await new Promise<void>((resolve) => socket.once('secureConnect', () => resolve()));
    this.#secured = true;
    // The server re-checks the protocol itself, so a mismatch means it is not a hoardDB server and the bytes of this socket must not be read at all.
    if (socket.alpnProtocol !== ALPN) {
      throw new ProtocolError({ message: `The server at ${this.address} sent ALPN "${String(socket.alpnProtocol)}" instead of ${ALPN}. The connection was discarded.`, operation: 'connect', target: this.address });
    }
    const decision = await decideTrust(options.trust, { host, port, hostIndex: options.hostIndex ?? 0, publicKey: publicKeyOfCertificate(socket.getPeerCertificate(true).raw) });
    if (!decision.ok) throw decision.error;
    this.fingerprint = decision.fingerprint;
    socket.setNoDelay(true);
    socket.setKeepAlive(true, KEEP_ALIVE_MS);
    socket.on('data', (chunk: Buffer) => this.#read(chunk));
    const transport: LoginTransport = { exchange: (opcode, request) => this.#loginExchange(opcode, request) };
    const info = await options.login.exchange(transport, this.address);
    this.passwordMinLength = info.passwordMinLength;
    if (this.#phase === 'closed') return;
    this.#phase = 'open';
  }

  /** One request and its answer during the login, before the socket carries ring requests. */
  #loginExchange(opcode: number, request: Record<string, unknown>): Promise<LoginFrame> {
    const id = newRequestId();
    return new Promise<LoginFrame>((resolve, reject) => {
      this.#loginWaiter = { id, resolve, reject };
      const payload = encodeDocument(request);
      this.#socket.write(encodeFrameHeader(opcode, id, payload.length));
      this.#socket.write(payload);
    });
  }

  #read(chunk: Uint8Array): void {
    try {
      this.#decoder.push(chunk);
      for (let frame = this.#decoder.next(); frame !== null; frame = this.#decoder.next()) this.#deliver(frame);
    } catch (error) {
      if (!(error instanceof FrameError)) throw error;
      this.#end(new ProtocolError({
        message: `The server at ${this.address} sent a frame this driver refuses (${error.message}). The connection was discarded.`,
        operation: 'request', target: this.address, refusal: error.refusal,
      }));
    }
  }

  #deliver(frame: Frame): void {
    if (this.#phase === 'login') {
      this.#deliverToLogin(frame);
      return;
    }
    if (isZeroRequestId(frame.requestId)) {
      // A refusal with no request id belongs to the connection, not to a request.
      this.#end(this.#refusalOf(frame));
      return;
    }
    if (!this.#answered) {
      this.#answered = true;
      this.#firstReply?.();
    }
    const entry = this.#pending.get(requestIdHex(frame.requestId));
    // A reply nobody waits for is the late answer of a caller that gave up: it is dropped, never read as another request's.
    if (entry === undefined) return;
    this.#drop(entry);
    entry.resolve(frame);
    if (frame.opcode === Op.ERROR && errorFields(frame.payload)?.code === NOT_AUTHENTICATED_CODE) {
      this.#end(this.#connectionError('the server revoked the login of this connection. Connect again; if this repeats, the account was dropped or its password changed'));
      return;
    }
    this.#admit();
  }

  #deliverToLogin(frame: Frame): void {
    const waiter = this.#loginWaiter;
    const refusal = capRefusal(frame);
    if (refusal !== undefined) {
      this.#end(new TooManyConnectionsError(this.address, refusal));
      return;
    }
    if (waiter === undefined) {
      // A server that speaks before it is asked: all it may say is a refusal, and its sentence is the reason.
      this.#end(frame.opcode === Op.ERROR ? this.#refusalOf(frame) : this.#protocolError(`${opName(frame.opcode)} before the login`));
      return;
    }
    if (!isZeroRequestId(frame.requestId) && requestIdHex(frame.requestId) !== requestIdHex(waiter.id)) {
      this.#end(this.#protocolError(`a reply to request ${requestIdHex(frame.requestId)} during the login`));
      return;
    }
    this.#loginWaiter = undefined;
    waiter.resolve({ opcode: frame.opcode, payload: frame.payload });
  }

  /** What a frame with no request id says, as an error: the cap by its class, anything else by the server's own words. */
  #refusalOf(frame: Frame): HoardDBError {
    const cap = capRefusal(frame);
    if (cap !== undefined) return new TooManyConnectionsError(this.address, cap);
    if (frame.opcode !== Op.ERROR) return this.#protocolError(`${opName(frame.opcode)} with request ID 0`);
    try {
      return errorFromErrorPayload(frame.payload, { operation: 'connect', target: this.address });
    } catch (error) {
      return this.#protocolError(`a refusal with request ID 0 that does not decode (${(error as Error).message})`);
    }
  }

  /** Ends the connection once: every request in flight and every waiting one is refused with the reason. */
  #end(reason: Error): void {
    if (this.#phase === 'closed') return;
    const inLogin = this.#phase === 'login';
    this.#phase = 'closed';
    this.#endedBy = reason;
    clearTimeout(this.#stallTimer);
    this.#stallTimer = undefined;
    this.#socket.destroy();
    const loginReason = inLogin && !isHoardDBError(reason) ? reason : inLogin ? this.#duringLogin(reason) : reason;
    this.#rejectFailure(loginReason);
    const waiter = this.#loginWaiter;
    this.#loginWaiter = undefined;
    waiter?.reject(loginReason);
    const written = [...this.#pending.values()];
    const unsent = this.#waiting.splice(0);
    this.#pending.clear();
    const lost = written.length === 0 ? reason : sentAndLost(reason);
    for (const entry of written) {
      clearTimeout(entry.timer);
      entry.detach();
      entry.reject(this.#closedByCaller ? this.#closedError(false, 'unknown') : lost);
    }
    for (const entry of unsent) {
      clearTimeout(entry.timer);
      entry.detach();
      entry.reject(this.#closedByCaller ? this.#closedError(false, 'not_applied') : this.#notSentVariant(reason));
    }
    const listeners = this.#closeListeners.splice(0);
    for (const listener of listeners) listener(this.#closedByCaller ? undefined : reason);
  }

  /** A close during the login with nothing said is the shape of a refusal at the cap: the error points there. */
  #duringLogin(reason: Error): Error {
    if (!(reason instanceof ConnectionError) || reason.cause !== undefined) return reason;
    return new ConnectionError({
      message: `${reason.message} It happened during the login. If the server closed the connection without a word it may be refusing connections from this host past its limit ` +
        `(HOARDDB_TCP_MAX_CONNS_PER_IP, 64 by default): ${TOO_MANY_CONNECTIONS_FIX}`,
      operation: 'connect', target: this.address, cause: reason,
    });
  }

  /** The reason a connection ended, for a request that never reached it. */
  #notSentVariant(reason: Error): Error {
    if (!(reason instanceof HoardDBError)) return reason;
    return notSent(new ConnectionError({ message: reason.message, operation: 'request', target: this.address, cause: reason }));
  }

  #closedError(notWritten: boolean, outcome?: 'unknown' | 'not_applied'): ClientClosedError {
    const error = new ClientClosedError({
      message: `The connection to ${this.address} was closed${notWritten ? ' before the request was written' : ' with a request outstanding'}. Open a new connection to send it.`,
      operation: 'request', target: this.address, ...(outcome === undefined ? {} : { writeOutcome: outcome }),
    });
    return notWritten ? notSent(error) : error;
  }

  #connectionError(reason: string, cause?: Error): ConnectionError {
    return new ConnectionError({ message: `The connection to ${this.address} ended (${reason}).`, operation: 'connect', target: this.address, ...(cause === undefined ? {} : { cause }) });
  }

  #protocolError(what: string): ProtocolError {
    return new ProtocolError({ message: `The server at ${this.address} sent ${what}. The connection was discarded.`, operation: 'connect', target: this.address });
  }
}
