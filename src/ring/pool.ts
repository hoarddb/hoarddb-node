// SPDX-License-Identifier: Apache-2.0
//
// The pool of one member: the connections a client keeps to one member address. The Go driver's
// ring/pool.go and ring/link.go are the reference, rule for rule. What differs is the machinery and not the
// rules: one event loop and no threads, so a link needs no lock, only "one dial at a time" (a shared
// promise) and the pick rule is read from a snapshot nobody can change under it.
//
// The rules that break silently when they are broken:
//   - a connection opens only when the load needs it, so an idle client is one connection per member;
//   - a caller's deadline or abort ends that caller's wait and never the connection (connection.ts);
//   - a request id is in flight for the whole client, not per connection, so it is claimed before a link is chosen;
//   - the redial ladder is forgotten only when the server has answered a request on the new connection: a
//     login the server accepts and then drops proves nothing, and forgetting the ladder on it is a hot loop;
//   - a server that refuses a growth dial at its per-address limit does not fail the call that asked for it,
//     and the slot is held for CAP_HOLD_MS instead of being asked again on the ladder.
//
// Timers: a call waiting for a redial is a call the program is waiting on, so its timer keeps the event loop
// alive, as a blocked goroutine keeps a Go program alive. Nothing here starts a timer that outlives a call,
// and close() clears every one.

import { decodeDocument } from '../codec/index.js';
import {
  AbortedError, ClientClosedError, ConfigError, ConnectionError, InvalidArgumentError, RequestTimeoutError, isHoardDBError, type HoardDBError,
} from '../errors.js';
import { requestIdHex, type Frame } from '../wire/frame.js';
import { Op } from '../wire/opcodes.js';
import { TOO_MANY_CONNECTIONS_FIX, TooManyConnectionsError, notSent, type RingConnection } from './connection.js';
import { classifyDial, dialRule, type DialFailure, type MemberStatus } from './failure.js';

/** The connections a client keeps to one member when the caller names no size. 8 fully grown clients on one host reach the server's 64 per source address. */
export const DEFAULT_POOL_SIZE = 8;
/** The wait before the second dial after a connection that was never answered: 10 ms, doubling to 1 s, each cut by up to half. */
export const REDIAL_BACKOFF_MIN_MS = 10;
export const REDIAL_BACKOFF_MAX_MS = 1000;
/** How long a pool slot waits before it dials again after the server refused it for its per-address connection limit. */
export const CAP_HOLD_MS = 30_000;
/** Bounds every dial but the first: a member that does not answer is found dead in seconds and its keys go to the next copy. */
export const MEMBER_DIAL_TIMEOUT_MS = 5000;
/** A call with no time of its own is bounded by this much, for the whole call (30 s, as the Go driver). */
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

/** The next step of the redial ladder after `previous` (0 before the first failure). */
export function redialBackoffMs(previous: number): number {
  if (previous === 0) return REDIAL_BACKOFF_MIN_MS;
  return previous * 2 > REDIAL_BACKOFF_MAX_MS ? REDIAL_BACKOFF_MAX_MS : previous * 2;
}

/** `backoff` cut by up to half, so clients that lost one node together do not dial it in step. `random` is in [0, 1). */
export function jitteredBackoffMs(backoff: number, random: () => number): number {
  const half = Math.floor(backoff / 2);
  return Math.min(backoff, half + Math.floor(random() * (half + 1)));
}

/** What the pick rule reads of one link. `dialAt` is when its next redial may start, in `Date.now()` milliseconds, 0 for now. */
export interface LinkLoad {
  pending: number;
  up: boolean;
  dialAt: number;
}

/**
 * The link the next request goes out on, as an index, by the rule that keeps an idle client at one
 * connection per member while a busy one uses its whole pool:
 *
 *  1. the up link with the fewest requests waiting (lowest index on a tie), when that link has none: nothing
 *     is queued behind it, so it is the fastest one there is;
 *  2. else a link that is not up and whose next redial is not in the future: its first request dials it,
 *     which is how the pool grows under load;
 *  3. else the up link with the fewest requests waiting: the pool has grown as far as it may and a call
 *     goes out rather than waiting for a dial;
 *  4. else, with no link up, the one whose redial may start first, so a call waits the shortest backoff there is.
 */
export function pickIndex(loads: readonly LinkLoad[], now: number): number {
  let busiest = -1;
  let busiestPending = 0;
  let earliest = -1;
  let earliestAt = 0;
  for (let index = 0; index < loads.length; index += 1) {
    const load = loads[index] as LinkLoad;
    if (load.up) {
      if (load.pending === 0) return index;
      if (busiest < 0 || load.pending < busiestPending) {
        busiest = index;
        busiestPending = load.pending;
      }
      continue;
    }
    if (!(load.dialAt > now)) return index;
    if (earliest < 0 || load.dialAt < earliestAt) {
      earliest = index;
      earliestAt = load.dialAt;
    }
  }
  return busiest >= 0 ? busiest : earliest;
}

/** The record of a growth dial the server refused at its per-address limit. */
export interface PoolWarning {
  address: string;
  /** Connections of the pool that are up. */
  open: number;
  poolSize: number;
  message: string;
  fix: string;
}

/** The request ids in flight for one client, whichever connection carries them. */
export class IdClaims {
  readonly #held = new Set<string>();

  /** Refuses an id that is already in flight; the request that carried it was not sent. */
  claim(id: Uint8Array): void {
    const hex = requestIdHex(id);
    if (this.#held.has(hex)) {
      throw notSent(new InvalidArgumentError({
        message: `request id ${hex} is already in flight on this client; ids must be unique among the requests waiting for an answer. Nothing was sent`,
        operation: 'request', requestId: hex,
      }));
    }
    this.#held.add(hex);
  }

  release(id: Uint8Array): void {
    this.#held.delete(requestIdHex(id));
  }

  get size(): number {
    return this.#held.size;
  }
}

const emitWarning = (warning: PoolWarning): void => {
  process.emitWarning(`${warning.message} (${warning.address}: ${warning.open} of ${warning.poolSize} connections open). ${warning.fix}`, { code: 'HOARDDB_POOL_AT_CAP' });
};

/** What every pool of one client shares: the request ids in flight and the one warning at the server's limit. */
export class PoolContext {
  readonly claims = new IdClaims();
  readonly #warn: (warning: PoolWarning) => void;
  #warned = false;
  #rejected: Error | undefined;

  constructor(options: { warn?: (warning: PoolWarning) => void } = {}) {
    this.#warn = options.warn ?? emitWarning;
  }

  /** A login the server rejected is final for the whole client: dialling again with the same user and password cannot succeed. */
  reject(error: Error): void {
    this.#rejected ??= error;
  }

  /** The login rejection every later call returns, or undefined. */
  rejected(): Error | undefined {
    return this.#rejected;
  }

  /** One record per client, however many slots the server refused: the pool keeps serving on the connections it has. */
  warnAtCap(warning: PoolWarning): void {
    if (this.#warned) return;
    this.#warned = true;
    this.#warn(warning);
  }
}

/** What one request may carry beyond its payload. */
export interface PoolCall {
  /** How long the whole call may take, the dial included; the pool's request timeout when absent. */
  timeoutMs?: number;
  /** Ends this caller's wait, never a connection. */
  signal?: AbortSignal;
}

/** The time one request has left and what can end it early. */
export interface Budget {
  deadlineAt: number;
  signal: AbortSignal | undefined;
  timeoutMs: number;
}

/** What a test or a status line may read of a link. */
export interface LinkState {
  up: boolean;
  pending: number;
  dialAt: number;
  backoffMs: number;
  proven: boolean;
  lastDialError: Error | undefined;
}

export interface MemberPoolOptions {
  /** `host:port`, as the trust store writes it. */
  address: string;
  /** How many connections the pool may hold, 1 or more. */
  size: number;
  /** Opens one trusted, logged-in connection. Its signal ends with the pool's life, the caller's own signal and the dial's bound. */
  dial: (signal: AbortSignal) => Promise<RingConnection>;
  context: PoolContext;
  requestTimeoutMs?: number;
  /** A source in [0, 1) for the jitter of the ladder. */
  random?: () => number;
}

type Waited = 'settled' | 'elapsed' | 'deadline' | 'aborted' | 'closed';

/**
 * Waits for `settle` (or, with none, `ms`), or until the call's time is up, the caller aborts, or the pool
 * closes: whichever comes first. The one timer is cleared whichever way it ends.
 */
function waitFor(settle: Promise<unknown> | undefined, ms: number, budget: Budget, life: AbortSignal): Promise<Waited> {
  const left = budget.deadlineAt - Date.now();
  const limited = left <= ms;
  return new Promise<Waited>((resolve) => {
    let timer: NodeJS.Timeout | undefined;
    const finish = (verdict: Waited): void => {
      clearTimeout(timer);
      life.removeEventListener('abort', onLife);
      budget.signal?.removeEventListener('abort', onCaller);
      resolve(verdict);
    };
    const onLife = (): void => finish('closed');
    const onCaller = (): void => finish('aborted');
    if (life.aborted) return finish('closed');
    if (budget.signal?.aborted === true) return finish('aborted');
    life.addEventListener('abort', onLife, { once: true });
    budget.signal?.addEventListener('abort', onCaller, { once: true });
    timer = setTimeout(() => finish(limited ? 'deadline' : 'elapsed'), Math.max(0, Math.min(ms, left)));
    void settle?.then(() => finish('settled'));
  });
}

/** The wire code of a transport error frame, or undefined when the payload does not decode. */
function errorCodeOf(frame: Frame): number | undefined {
  if (frame.opcode !== Op.ERROR) return undefined;
  try {
    const raw = decodeDocument(frame.payload, 'safe')['code'];
    return typeof raw === 'number' ? raw : typeof raw === 'bigint' ? Number(raw) : undefined;
  } catch {
    return undefined;
  }
}

/** NOT_AUTHENTICATED: the server refused the request unapplied because this connection's login was revoked. */
const NOT_AUTHENTICATED_CODE = 0x0c;
const loginRevoked = (frame: Frame): boolean => errorCodeOf(frame) === NOT_AUTHENTICATED_CODE;

/** A link's refusal to dial because another caller is dialling it, or it waits out its backoff: the caller uses another link. */
class SlotBusyError extends Error {
  constructor(address: string) {
    super(`the request was not sent: a connection to ${address} is being dialled or is waiting to be`);
    this.name = 'SlotBusyError';
  }
}

/**
 * One slot of a pool: at most one connection, with the redial state that goes with it. A slot that was
 * never dialled has no connection and costs nothing.
 */
export class Link {
  readonly #pool: MemberPool;
  #connection: RingConnection | undefined;
  #closed = false;
  #retired: Error | undefined;
  #dialing: Promise<void> | undefined;
  #backoffMs = 0;
  #nextRedialAt = 0;
  #lastDialError: Error | undefined;
  #proven = false;
  /** Requests that chose this link and have not reached its connection yet. Without them every request of one burst would see the same idle link and take it. */
  #reserved = 0;

  constructor(pool: MemberPool) {
    this.#pool = pool;
  }

  get up(): boolean {
    return this.#connection !== undefined && !this.#connection.closed;
  }

  load(): LinkLoad {
    const connection = this.#connection;
    return { pending: this.#reserved + (connection === undefined ? 0 : connection.inFlight + connection.queued), up: this.up, dialAt: this.#nextRedialAt };
  }

  snapshot(): LinkState {
    return { ...this.load(), backoffMs: this.#backoffMs, proven: this.#proven, lastDialError: this.#lastDialError };
  }

  /** Makes `connection` this link's connection. The first reply on it is what proves it. */
  install(connection: RingConnection): void {
    this.#connection = connection;
    this.#proven = false;
    this.#lastDialError = undefined;
    this.#pool.noteConnected();
    connection.onClose((reason) => this.#ended(connection, reason));
    connection.onFirstReply(() => this.#answered(connection));
  }

  /** Ends the link for good: its connection closes and every request on it fails with ClientClosedError. */
  close(): void {
    this.#closed = true;
    const connection = this.#connection;
    this.#connection = undefined;
    connection?.close();
  }

  /** Ends the link for good while the client stays open: see MemberPool.retire. */
  retire(reason: Error): void {
    this.#closed = true;
    this.#retired = reason;
    const connection = this.#connection;
    this.#connection = undefined;
    connection?.retire(reason);
  }

  /**
   * Makes sure the link has a connection. A patient caller (the only one that has nothing else to use)
   * waits for another caller's dial and for the backoff, each only until its own deadline; one that is not
   * patient never queues behind a dial or waits out a backoff: it is told the slot is busy.
   */
  async dial(budget: Budget, patient: boolean): Promise<void> {
    for (;;) {
      if (this.#closed) throw this.#gone();
      if (this.up) return;
      const rejected = this.#pool.options.context.rejected();
      if (rejected !== undefined) throw rejected;
      if (this.#dialing !== undefined) {
        if (!patient) throw new SlotBusyError(this.#pool.address);
        const outcome = await waitFor(this.#dialing, Infinity, budget, this.#pool.life);
        if (outcome !== 'settled') throw this.#cutOff(outcome, budget);
        continue;
      }
      const wait = this.#nextRedialAt - Date.now();
      if (wait <= 0) break;
      if (!patient) throw new SlotBusyError(this.#pool.address);
      // A slot the server refused for its limit is held, and a caller with less time left than that hold owes is told why at once.
      if (this.#lastDialError !== undefined && wait > budget.deadlineAt - Date.now()) throw this.#lastDialError;
      const outcome = await waitFor(undefined, wait, budget, this.#pool.life);
      if (outcome !== 'elapsed') throw this.#cutOff(outcome, budget);
    }
    const attempt = this.#attempt(budget).finally(() => {
      this.#dialing = undefined;
    });
    this.#dialing = attempt.catch(() => undefined);
    await attempt;
  }

  /** Counts a request that chose this link; its roundtrip releases it once the request is on the connection, or failed to get there. */
  reserve(): void {
    this.#reserved += 1;
  }

  /** Sends one request on this link's connection, dialling it first if it has none, and waits for the frame that answers it. The caller reserved the link (reserve). */
  async roundtrip(opcode: number, payload: Uint8Array, id: Uint8Array, budget: Budget): Promise<Frame> {
    let sent: Promise<Frame>;
    try {
      await this.dial(budget, true);
      const connection = this.#connection as RingConnection; // up was just checked, with nothing awaited since
      const remaining = budget.deadlineAt - Date.now();
      if (remaining <= 0) throw this.#cutOff('deadline', budget);
      sent = connection.request(opcode, payload, { id, timeoutMs: remaining, ...(budget.signal === undefined ? {} : { signal: budget.signal }) });
    } finally {
      this.#reserved -= 1;
    }
    return sent;
  }

  async #attempt(budget: Budget): Promise<void> {
    // The bound is an unref'd timer cleared when the dial ends: a dial is part of a call, and the call is what keeps the program alive.
    const bound = new AbortController();
    const timer = setTimeout(() => bound.abort(), Math.max(1, Math.min(MEMBER_DIAL_TIMEOUT_MS, budget.deadlineAt - Date.now())));
    timer.unref();
    const signal = AbortSignal.any([this.#pool.life, bound.signal, ...(budget.signal === undefined ? [] : [budget.signal])]);
    let connection: RingConnection;
    try {
      connection = await this.#pool.options.dial(signal);
    } catch (error) {
      throw this.#dialFailed(error, budget);
    } finally {
      clearTimeout(timer);
    }
    if (this.#closed) {
      connection.close();
      throw this.#gone();
    }
    this.install(connection);
  }

  /** What a failed dial means for this link's next redial and the member's status (failure.ts), and the error the caller gets. */
  #dialFailed(error: unknown, budget: Budget): Error {
    if (this.#closed || this.#pool.life.aborted) return this.#gone();
    const callerGaveUp = budget.signal?.aborted === true || Date.now() >= budget.deadlineAt - 1;
    const kind = classifyDial(error, callerGaveUp);
    const rule = dialRule(kind);
    this.#pool.noteDial(kind);
    if (kind === 'callerGaveUp') return this.#cutOff(budget.signal?.aborted === true ? 'aborted' : 'deadline', budget);
    const failure = notSent(isHoardDBError(error) ? error : new ConnectionError({ message: `Could not connect to ${this.#pool.address}: ${(error as Error).message}`, operation: 'connect', target: this.#pool.address, cause: error }));
    if (rule.final) {
      this.#pool.options.context.reject(failure);
      return failure;
    }
    this.#lastDialError = failure;
    if (rule.ladder === 'held') this.#nextRedialAt = Date.now() + CAP_HOLD_MS;
    else this.#noteRedialFailure();
    return failure;
  }

  /** What a request gets from a link that was ended for good: the client is closed, or its member left. */
  #gone(): Error {
    return this.#retired === undefined ? this.#pool.closedError()
      : notSent(new ConnectionError({ message: this.#retired.message, operation: 'request', target: this.#pool.address, cause: this.#retired }));
  }

  #noteRedialFailure(): void {
    this.#backoffMs = redialBackoffMs(this.#backoffMs);
    this.#nextRedialAt = Date.now() + jitteredBackoffMs(this.#backoffMs, this.#pool.random);
  }

  #ended(connection: RingConnection, reason: Error | undefined): void {
    if (this.#connection !== connection) return;
    this.#connection = undefined;
    // A connection that ended before the server answered a request on it starts the ladder; one that was proven, and one the caller closed, add no wait.
    if (!this.#proven && !this.#closed && reason !== undefined) this.#noteRedialFailure();
  }

  #answered(connection: RingConnection): void {
    if (this.#connection !== connection || this.#proven) return;
    this.#proven = true;
    this.#backoffMs = 0;
    this.#nextRedialAt = 0;
  }

  /** The error of a wait the call's own time, its abort or the pool's close ended; nothing was sent. */
  #cutOff(verdict: Waited, budget: Budget): HoardDBError {
    if (verdict === 'closed') return this.#pool.closedError();
    if (verdict === 'aborted') {
      return notSent(new AbortedError({ message: `the request to ${this.#pool.address} was aborted before a connection was ready. Nothing was sent`, operation: 'request', target: this.#pool.address, cause: budget.signal?.reason }));
    }
    return notSent(new RequestTimeoutError({
      message: `the call to ${this.#pool.address} had no time left before a connection was ready (${budget.timeoutMs} ms). Nothing was sent`,
      operation: 'request', target: this.#pool.address,
    }));
  }
}

/** The set of connections one client keeps to one member address. Links are made when the pool is, and dialled as they are needed. */
export class MemberPool {
  readonly options: MemberPoolOptions;
  readonly links: readonly Link[];
  readonly random: () => number;
  readonly #lifeController = new AbortController();
  #status: MemberStatus = 'reachable';

  constructor(options: MemberPoolOptions) {
    if (!Number.isInteger(options.size) || options.size < 1) {
      throw new ConfigError('INVALID_OPTIONS', { message: `a pool of ${options.size} connections for ${options.address}: a pool holds 1 or more. Use the default of ${DEFAULT_POOL_SIZE}, or a whole number from 1 up`, operation: 'connect' });
    }
    this.options = options;
    this.random = options.random ?? Math.random;
    this.links = Array.from({ length: options.size }, () => new Link(this));
  }

  get address(): string {
    return this.options.address;
  }

  /** Aborted when the pool closes: it ends every dial and every wait of the pool. */
  get life(): AbortSignal {
    return this.#lifeController.signal;
  }

  get closed(): boolean {
    return this.#lifeController.signal.aborted;
  }

  /** What this client knows about reaching the member. */
  get status(): MemberStatus {
    return this.#status;
  }

  /**
   * Records what a failed dial means for the member. A dial that failed while another link of the pool is
   * up says the pool cannot grow, not that the member is gone, so it changes nothing.
   */
  noteDial(kind: DialFailure): void {
    const marked = dialRule(kind).status;
    if (marked === 'unchanged' || this.openLinks() > 0) return;
    this.#status = marked;
  }

  /** A dial to the member succeeded: whatever mark it had is cleared. */
  noteConnected(): void {
    this.#status = 'reachable';
  }

  /**
   * Ends every link because the member left the cluster, while the client stays open. A request waiting on a
   * link is told its connection ended after the request was sent, so a read goes to another node and a write is
   * reported with its outcome unknown; one that reaches the pool afterwards was never sent. Neither is told that
   * the client is closed, which it is not.
   */
  retire(memberId: string): void {
    const reason = new ConnectionError({
      message: `the connection to ${this.address} was closed because member ${memberId} left the cluster`, operation: 'connect', target: this.address,
    });
    for (const link of this.links) link.retire(reason);
  }

  /** The connection the client's first dial opened becomes the first link's. */
  adopt(connection: RingConnection): void {
    (this.links[0] as Link).install(connection);
  }

  /** How many links have a connection right now. */
  openLinks(): number {
    return this.links.filter((link) => link.up).length;
  }

  /** The link the next request goes out on (pickIndex). */
  pick(): Link {
    const now = Date.now();
    return this.links[pickIndex(this.links.map((link) => link.load()), now)] as Link;
  }

  closedError(): ClientClosedError {
    return notSent(new ClientClosedError({
      message: `The client was closed, so the request to ${this.address} was not sent. Connect again to send it.`,
      operation: 'request', target: this.address,
    }));
  }

  /**
   * Sends one frame on the link `acquire` chose and waits for the frame that answers it. A call with no time
   * of its own gets the pool's request timeout for the whole of it, the dial included. The request id is
   * claimed for the whole client first, so the same id cannot be in flight on two connections at once.
   */
  async roundtrip(opcode: number, payload: Uint8Array, id: Uint8Array, call: PoolCall = {}): Promise<Frame> {
    if (this.closed) throw this.closedError();
    const timeoutMs = call.timeoutMs ?? this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const budget: Budget = { deadlineAt: Date.now() + timeoutMs, signal: call.signal, timeoutMs };
    const claims = this.options.context.claims;
    claims.claim(id);
    try {
      const chosen = await this.acquire(budget);
      const frame = await chosen.roundtrip(opcode, payload, id, budget);
      if (!loginRevoked(frame)) return frame;
      // NOT_AUTHENTICATED: refused unapplied because this connection's login was revoked, and the connection ended. Sent once more, under the same id, on a connection that logs in afresh; a second refusal is returned as it came.
      return await (await this.acquire(budget)).roundtrip(opcode, payload, id, budget);
    } finally {
      claims.release(id);
    }
  }

  /**
   * The link the next request goes out on, with a connection. A dial that fails while another link of the
   * pool is up is not passed on: the call goes out on that link, so a pool that cannot grow keeps serving
   * on what it has.
   */
  async acquire(budget: Budget): Promise<Link> {
    const chosen = this.pick();
    // Reserved before anything is awaited: the next caller of this tick picks after this one has counted.
    if (chosen.up) {
      chosen.reserve();
      return chosen;
    }
    const alternate = this.#leastBusyUp();
    if (alternate === undefined) {
      await chosen.dial(budget, true);
      chosen.reserve();
      return chosen;
    }
    try {
      await chosen.dial(budget, false);
    } catch (error) {
      if (error instanceof TooManyConnectionsError) {
        // A growth dial the server has no room for: one record names the cap and the fix, and the slot is held so the next call does not ask again.
        this.options.context.warnAtCap({
          address: this.address, open: this.openLinks(), poolSize: this.links.length,
          message: 'the server\'s per-address connection limit is reached; this client keeps to the connections it has', fix: TOO_MANY_CONNECTIONS_FIX,
        });
      }
      alternate.reserve();
      return alternate;
    }
    chosen.reserve();
    return chosen;
  }

  /** Ends every link of the pool for good, dialled or not, and every dial and wait in progress. Safe to call twice. */
  close(): void {
    this.#lifeController.abort();
    for (const link of this.links) link.close();
  }

  #leastBusyUp(): Link | undefined {
    let least: Link | undefined;
    let leastPending = 0;
    for (const link of this.links) {
      const load = link.load();
      if (load.up && (least === undefined || load.pending < leastPending)) {
        least = link;
        leastPending = load.pending;
      }
    }
    return least;
  }
}
