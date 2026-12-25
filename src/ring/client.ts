// SPDX-License-Identifier: Apache-2.0
//
// The client of a ring: one authenticated connection (the pool of unit 7 replaces it), describe, the
// header cache, and the single keyed call path. The Go driver's Client, DescribeBucket and callKeyed
// (clients/go/ring/client.go, admin.go, lone.go) are the reference. No per-bucket cost beyond the header
// cache entry; no per-bucket metric; nothing here walks the cache.

import { AbortedError, ClientClosedError, ConfigError, ConnectionError, ProtocolError, RequestTimeoutError } from '../errors.js';
import { makeTrustPolicy, type TrustPolicy } from '../trust.js';
import { newRequestId, requestIdHex, type Frame } from '../wire/frame.js';
import { Op } from '../wire/opcodes.js';
import {
  decodeAlterDatabaseReply,
  decodeBucketInfo,
  decodeBucketPage,
  decodeDatabaseDescription,
  decodeDatabasePage,
  decodeDatabaseReply,
  decodeDropReply,
  decodeMembershipReply,
  decodeNodeReply,
  decodeSeedingActionReply,
  decodeSeedingPage,
  decodeSyncDatabaseReply,
  decodeUpgradeReply,
  encodeAlterBucket,
  encodeAlterDatabase,
  encodeCreateBucket,
  encodeCreateDatabase,
  encodeDescribeDatabase,
  encodeDescribeNode,
  encodeDropBucket,
  encodeFinalize,
  encodeMembership,
  encodeSeedingAction,
  encodeSeedingStatus,
  encodeShowBuckets,
  encodeShowDatabases,
  encodeSyncDatabase,
  type RingAlterChange,
  type RingBucketPage,
  type RingDatabaseAlter,
  type RingDatabaseDescription,
  type RingDatabaseInfo,
  type RingDatabasePage,
  type RingDatabaseSync,
  type RingFieldDecl,
  type RingMembershipResult,
  type RingNodeDescription,
  type RingPageRequest,
  type RingSeedingPage,
  type RingSeedingQuery,
  type RingUpgradeReport,
} from './admin.js';
import {
  decodeUserDescription,
  decodeUserList,
  decodeUserResult,
  deriveCredential,
  encodeUserCommand,
  type RingUserChange,
  type RingUserDescription,
  type RingUserGrant,
  type RingUserList,
  type RingUserResult,
} from './users.js';
import { RingBucket } from './bucket.js';
import { RingBatch } from './batch.js';
import { checkBucketName } from './canonical.js';
import { OPCODE, WRITE_CLASS } from './constants.js';
import { RingConnection, notSent, type RingConnectionOptions } from './connection.js';
import { decodeDescribeBucket, encodeDescribeBucket, type RingBucketInfo } from './describe.js';
import { ringErrorFromFrame, refusalOf } from './errors.js';
import { HeaderCache } from './header-cache.js';
import { OutcomeTrail, UnknownOutcomeError, declaredUnknownOutcome, settleWriteUnavailable, unknownAdminOutcome, withoutRequestIdAdvice } from './outcome.js';
import { adminRepeats, adminWrites, backoffDelayMs, keyedRepeatKind, passingRefusal } from './repeat.js';
import type { RingKeyedRequest, RingWrite } from './keyed.js';
import { decodeRingTopology, encodeRingTopologyRequest, type RingTopology } from './topology.js';
import { notOlder, type RingView } from './view.js';
import { Background, DEAD_REDIAL_EVERY_MS, TOPOLOGY_POLL_EVERY_MS, staleView } from './watch.js';
import { dialAddress } from './members.js';
import { GET_MANY_SPLIT_MIN } from './plan.js';
import { copiesOf, endedAfterSend, lastDialError, memberIds, neverLeft } from './route.js';
import { planFrames, type PlanKey } from './plan.js';
import { ringSlot } from './slot.js';
import { RingLogin } from './login.js';
import { getManyCall, type GetManyKey, type GetManyResult } from './get-many-call.js';
import { DEFAULT_POOL_SIZE, DEFAULT_REQUEST_TIMEOUT_MS, MEMBER_DIAL_TIMEOUT_MS, MemberPool, PoolContext, type Link } from './pool.js';

export { DEFAULT_REQUEST_TIMEOUT_MS };

/**
 * How long the server may wait for each member's log to be confirmed, added to a call whose caller set no
 * bound: its 30 s bound plus a second of slack. The caller's own deadline must not hide the server's answer.
 */
const SYNC_SERVER_WAIT_MS = 31_000;

/** Whether an UNAVAILABLE says a member's log failed an fsync and refuses writes until it restarts: sending again only waits for the deadline. */
function logFailedRefusal(error: unknown): boolean {
  const refusal = refusalOf(error);
  return refusal?.code === 'UNAVAILABLE' && refusal.message.includes('refuses every write until');
}

/** What a client needs to dial. */
export interface RingClientOptions {
  host: string;
  port: number;
  /** Which of several configured hosts this is, for the positional list of pins. */
  hostIndex?: number;
  trust: TrustPolicy;
  /** The account the connection logs in with. */
  login: RingLogin;
  dialTimeoutMs?: number;
  maxInFlight?: number;
  writeStallMs?: number;
  /** Aborts the dial only. */
  signal?: AbortSignal;
  /** Every keyed frame goes out at most once: a refusal a later send could follow is returned as it came. */
  noResend?: boolean;
  /** The bound of a call whose caller gave none, in milliseconds; 30 000 when absent. */
  requestTimeoutMs?: number;
  /** A source in [0, 1) for the wait between sends, replaceable so a test needs no real wait. */
  backoffRandom?: () => number;
  /** How many connections the client may keep to each member; 8 when absent or 0. Connections open as the load needs them. */
  poolSize?: number;
  /** How often a member this client cannot reach is dialled again, in milliseconds; 5000 when absent. */
  redialEveryMs?: number;
  /** How often the view of the cluster is asked for, in milliseconds; 120 000 when absent. */
  pollEveryMs?: number;
  /** The fewest keys a get-many holds before it is split by owner; 2 when absent. A seam for tests that replay the routing vectors. @internal */
  getManySplitMin?: number;
}

/** What `RingClient.dial` takes: where the server is, who to log in as, and how to know it is the right server. Every other option is the one `RingClient.connect` takes. */
export interface RingDialOptions extends Omit<RingClientOptions, 'host' | 'port' | 'hostIndex' | 'trust' | 'login'> {
  /** `host:port` of any node of the cluster; `localhost:7433` when absent. */
  address?: string;
  /** The account to log in as; `admin` when absent. */
  user?: string;
  /** The account's password. */
  password: string;
  /**
   * The server's key fingerprint, `SHA256:...` as the server logs it at start, or a list of them for a cluster
   * whose members each have a key of their own: a member may present any one, and a member whose key is not
   * in the list is sent nothing. Without one the driver reads `~/.hoarddb/known_servers`, and refuses a server
   * it cannot check.
   */
  fingerprint?: string | string[];
  /** Turns the key check off, with the reason written down. For a throwaway server on this machine only. */
  insecure?: { reason: string };
  /** The known-servers file to read; `false` reads none. */
  knownServersPath?: string | false;
  /** What the server's log shows for this client. */
  clientName?: string;
}

/** What `createDatabase` takes. */
export interface CreateDatabaseOptions extends CallOptions {
  /** The replication factor; left to the server (which means 1) when absent. */
  rf?: number;
  /** An existing database is not an error: the call returns undefined. */
  ifNotExists?: boolean;
}

/** What one call may carry beyond its request. */
export interface CallOptions {
  /** The request id; a fresh one when absent. Retry a write whose outcome you do not know under the id it had. */
  requestId?: Uint8Array;
  /** Bounds the owner's wait for write concern, in milliseconds; 0 or absent means no deadline. */
  writeDeadlineMs?: number;
  /** How long the whole call may take, sends and waits between them, in milliseconds. */
  timeoutMs?: number;
  /** Ends the call. */
  signal?: AbortSignal;
}

/** The time one call has left and what can end it early. One per call, shared by every send of it. */
export interface CallBudget {
  /** When the call's time is up, in `Date.now()` milliseconds. */
  readonly at: number;
  readonly signal: AbortSignal | undefined;
  readonly timeoutMs: number;
}

/** Whether `error` is the end of a send by the caller's own deadline or cancel, which leaves an earlier refusal the honest answer. */
function endedByCaller(error: unknown, request: RingKeyedRequest): boolean {
  if (!(error instanceof RequestTimeoutError) && !(error instanceof AbortedError)) return false;
  // Not sent at all, or a read, which has no effect to be unsure of. A write cut off after it was sent may have been applied.
  return error.writeOutcome === 'not_applied' || request.read !== undefined;
}

/**
 * The failure a keyed call hands back. A write that ends on the server's answered UNAVAILABLE comes back
 * by what its sends said (settleWriteUnavailable); anything else comes back as it is.
 */
function endKeyedAnswer(error: unknown, request: RingKeyedRequest, id: Uint8Array, trail: OutcomeTrail): unknown {
  return request.read === undefined ? settleWriteUnavailable(error, id, trail) : error;
}

/**
 * Whether `request` is sent once more, by a fresh view, after a refusal that says the view is old: only a
 * claim, the one keyed request a non-owner refuses instead of forwarding.
 */
function rerouteOnStale(request: RingKeyedRequest): boolean {
  return request.read === undefined && request.write?.class === WRITE_CLASS.OpClaim;
}

/** The admin commands that carry a user member, which only they take: a lost answer is the one case they can repeat under their id. */
const USER_MEMBER_COMMANDS: ReadonlySet<string> = new Set(['create_user', 'alter_user', 'drop_user', 'grant_role', 'revoke_role']);

const DEFAULT_DIAL_TIMEOUT_MS = 10_000;
/** How long after a failed fetch of the view the next call that could be routed asks again. */
const VIEW_RETRY_EVERY_MS = 5000;

/** poolSize: 0 or absent is the default of 8; anything but a whole number from 1 up is refused with the fix. */
function resolvePoolSize(poolSize: number | undefined): number {
  if (poolSize === undefined || poolSize === 0) return DEFAULT_POOL_SIZE;
  if (!Number.isInteger(poolSize) || poolSize < 0) {
    throw new ConfigError('INVALID_OPTIONS', {
      message: `poolSize is ${poolSize}. Use 0 or leave it out for the default of ${DEFAULT_POOL_SIZE} connections per member, or a whole number from 1 up`,
      operation: 'connect',
    });
  }
  return poolSize;
}

/** `host:port` or `[v6]:port` split, or undefined when it is neither. */
function splitAddress(address: string): { host: string; port: number } | undefined {
  const split = /^\[([^\]]+)\]:(\d+)$/.exec(address) ?? /^([^:[\]]+):(\d+)$/.exec(address);
  if (split === null) return undefined;
  const port = Number(split[2]);
  return port >= 1 && port <= 65_535 ? { host: split[1] as string, port } : undefined;
}

/** The key of an address in the pools: its canonical form (lower-case host, IPv6 compressed, no leading zeros in the port), or the text as given when it has none. */
export function canonicalAddress(address: string): string {
  const split = splitAddress(address);
  if (split === undefined) return address;
  if (address.startsWith('[')) {
    try {
      return `${new URL(`http://[${split.host}]`).hostname}:${split.port}`;
    } catch {
      return address;
    }
  }
  return `${split.host.toLowerCase()}:${split.port}`;
}

/** A client of one ring node. Safe to share between any number of callers on one event loop. */
export class RingClient {
  /** Dials, judges the key, logs in. The returned client is trusted and authenticated, or the promise rejects. */
  static async connect(options: RingClientOptions): Promise<RingClient> {
    const poolSize = resolvePoolSize(options.poolSize);
    const dial: RingConnectionOptions = { host: options.host, port: options.port, trust: options.trust, login: options.login };
    if (options.hostIndex !== undefined) dial.hostIndex = options.hostIndex;
    if (options.dialTimeoutMs !== undefined) dial.dialTimeoutMs = options.dialTimeoutMs;
    if (options.maxInFlight !== undefined) dial.maxInFlight = options.maxInFlight;
    if (options.writeStallMs !== undefined) dial.writeStallMs = options.writeStallMs;
    if (options.signal !== undefined) dial.signal = options.signal;
    return new RingClient(await RingConnection.dial(dial), options, poolSize);
  }

  /**
   * Connects to the cluster at `address` and logs in: the way a program opens a client. It pins the server's
   * key to `fingerprint` (or to what `~/.hoarddb/known_servers` holds) before it sends the password. Use
   * `connect` when you build the trust policy and the login yourself.
   */
  static async dial(options: RingDialOptions): Promise<RingClient> {
    const { address = 'localhost:7433', user = 'admin', password, fingerprint, insecure, knownServersPath, clientName, ...rest } = options;
    if (typeof password !== 'string' || password === '') {
      throw new ConfigError('INVALID_OPTIONS', {
        message: 'dial was given no password. Pass the account\'s password, for example password: process.env.HOARDDB_ROOT_PASSWORD, and set that variable to the one the server was started with',
        operation: 'connect',
      });
    }
    const split = splitAddress(address);
    if (split === undefined) {
      throw new ConfigError('INVALID_OPTIONS', { message: `the address "${address}" is not host:port. Write it as localhost:7433, or [::1]:7433 for an IPv6 address`, operation: 'connect' });
    }
    const fingerprints = fingerprint === undefined || fingerprint === '' ? [] : Array.isArray(fingerprint) ? fingerprint : [fingerprint];
    // One fingerprint pins every member, as it always has. A list is the keys of a cluster whose members
    // each have their own: the client learns its members from the cluster, so the pins belong to no
    // position and a member may present any one of them.
    const pins = fingerprints.length > 1 ? { anyFingerprints: fingerprints } : { fingerprints };
    const trust = makeTrustPolicy({ ...pins, ...(insecure === undefined ? {} : { insecure }), ...(knownServersPath === undefined ? {} : { knownServersPath }) }, [], 1);
    const login = new RingLogin({ username: user, password, ...(clientName === undefined ? {} : { clientName }) });
    return RingClient.connect({ ...rest, host: split.host, port: split.port, trust, login });
  }

  /** True when every keyed frame goes out at most once. */
  readonly noResend: boolean;

  readonly #options: RingClientOptions;
  readonly #context = new PoolContext();
  readonly #poolSize: number;
  readonly #pools = new Map<string, MemberPool>();
  readonly #home: MemberPool;
  readonly #background: Background;
  #view: RingView | undefined;
  #viewFetch: Promise<RingView | undefined> | undefined;
  #viewRetryAt = 0;
  #untrustedWarned = false;
  readonly #headers = new HeaderCache();
  readonly #life = new AbortController();
  readonly #requestTimeoutMs: number;
  readonly #random: () => number;
  /** The shortest new password the login reported, kept with the client as the Go driver keeps it. */
  readonly #passwordMinLength: number;
  /** The fewest keys a get-many holds before it is split by owner. @internal */
  readonly getManySplitMin: number;

  private constructor(connection: RingConnection, options: RingClientOptions, poolSize: number) {
    this.#options = options;
    this.#poolSize = poolSize;
    this.noResend = options.noResend === true;
    this.getManySplitMin = options.getManySplitMin ?? GET_MANY_SPLIT_MIN;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.#random = options.backoffRandom ?? Math.random;
    this.#home = this.poolFor(connection.address);
    this.#home.adopt(connection);
    this.#passwordMinLength = connection.passwordMinLength;
    this.#background = new Background({
      redialEveryMs: options.redialEveryMs ?? DEAD_REDIAL_EVERY_MS,
      pollEveryMs: options.pollEveryMs ?? TOPOLOGY_POLL_EVERY_MS,
      redial: () => this.#redialUnreachable(),
      poll: () => this.#pollView(),
    });
  }

  /** The view of the cluster the client holds, or undefined until a call that routes fetched one. @internal */
  get view(): RingView | undefined {
    return this.#view;
  }

  /** The background loop: redials unreachable members and polls the view. It starts with the first view. @internal */
  get background(): Background {
    return this.#background;
  }

  /**
   * Asks the cluster for its view: the members, the ranking of every slot and the databases this session may
   * see. Pass the view you hold to learn whether it is still current: the node then answers with the numbers
   * alone and the same object comes back. Any authenticated session may call it. A view you fetched is
   * yours and is never changed under you.
   */
  async topology(have?: RingTopology, call?: CallOptions): Promise<RingTopology> {
    return this.topologyAt(this.#home, have, this.budgetOf(call));
  }

  /** @internal Topology asked of the node `pool` connects to: the poll asks another member when the dialled node cannot be reached. */
  async topologyAt(pool: MemberPool, have: RingTopology | undefined, budget: CallBudget): Promise<RingTopology> {
    const id = this.nextRequestId();
    const body = encodeRingTopologyRequest(have === undefined ? { epoch: 0, stateSeq: 0 } : { epoch: have.epoch, stateSeq: have.stateSeq });
    const payload = await this.#roundtrip(OPCODE.OpRingTopology, body, id, false, 'topology', budget, pool);
    const reply = decodeRingTopology(payload);
    if (!reply.unchanged) return reply;
    if (have === undefined) {
      throw new ProtocolError({ message: `the server at ${pool.address} answered unchanged to a topology request that held nothing. Check that the server is a hoarddb server of this version`, operation: 'topology', target: pool.address });
    }
    return have;
  }

  /**
   * Makes `topology` the view the client holds, unless it is older than the one held. A member that is new
   * gets a pool and nothing is dialled: a member's first connection opens when the first request is routed
   * to it. The pool of a member that left is retired and forgotten, except the pool the client was dialled
   * at: every call that is not routed goes out on that one whatever the view says. The first view starts the
   * background loop.
   *
   * @internal
   */
  holdView(topology: RingTopology): void {
    if (this.#life.signal.aborted) return; // a closed client starts no background work
    const held = this.#view;
    if (held !== undefined && !notOlder(topology, held.topology)) return;
    const pools = new Map<string, MemberPool>();
    for (const member of topology.members) {
      const address = dialAddress(member);
      if (address !== '') pools.set(member.id, this.poolFor(address));
    }
    this.#view = { topology, pools };
    this.#background.start();
    if (held === undefined) return;
    const kept = new Set<MemberPool>([this.#home, ...pools.values()]);
    for (const [memberId, pool] of held.pools) {
      if (kept.has(pool)) continue;
      this.#pools.delete(canonicalAddress(pool.address));
      pool.retire(memberId);
    }
  }

  /** Asks the background loop to fetch the view now: a refusal said it is old. It never blocks. @internal */
  wakeRefresh(): void {
    this.#background.wake();
  }

  /**
   * Whether the client can use `member` for a call: it has a pool for it (it published an address a driver
   * can dial) and nothing says it cannot be reached or trusted. "" is the dialled node.
   *
   * @internal
   */
  usable(view: RingView, member: string): boolean {
    const pool = member === '' ? this.#home : view.pools.get(member);
    if (pool === undefined) return false;
    if (pool.status === 'untrusted' && member !== '' && !this.#untrustedWarned) {
      this.#untrustedWarned = true;
      process.emitWarning(
        `a cluster member's certificate is not pinned, so requests for its documents go through another node (member ${member}, address ${pool.address}). Pass every member's fingerprint to dial as a list: fingerprint: ['SHA256:...', 'SHA256:...']`,
        { code: 'HOARDDB_MEMBER_NOT_PINNED' },
      );
    }
    return pool.status === 'reachable';
  }

  /**
   * The view the client routes with. The first call that could be routed fetches it from the dialled node
   * (one request, shared by the calls that arrive while it is in flight), opening no connection to any other
   * member; a fetch that fails is not tried again for 5 seconds, and the calls go to the dialled node meanwhile.
   * Undefined when there is none.
   *
   * @internal
   */
  async routingView(): Promise<RingView | undefined> {
    if (this.#view !== undefined) return this.#view;
    if (this.#viewFetch !== undefined) return this.#viewFetch;
    if (Date.now() < this.#viewRetryAt) return undefined;
    this.#viewFetch = this.#fetchView().finally(() => {
      this.#viewFetch = undefined;
    });
    return this.#viewFetch;
  }

  async #fetchView(): Promise<RingView | undefined> {
    try {
      const topology = await this.topologyAt(this.#home, undefined, { at: Date.now() + MEMBER_DIAL_TIMEOUT_MS, signal: this.#life.signal, timeoutMs: MEMBER_DIAL_TIMEOUT_MS });
      this.holdView(topology);
      return this.#view;
    } catch {
      // Nothing is routed by a view this client does not have: the dialled node forwards, as it did before the driver routed.
      this.#viewRetryAt = Date.now() + VIEW_RETRY_EVERY_MS;
      return undefined;
    }
  }

  /**
   * The pool a lone keyed call goes to: the first of the first RF names of its slot that the cluster does not
   * mark down and this client can use, else the dialled node, else any usable member. A member whose pool is
   * `avoid` is not used (the first send of this call just failed on it). Undefined when no member can be
   * used. With no view, or a bucket the view does not list, the dialled node.
   */
  async #lonePool(bucket: RingBucket, encodedId: Uint8Array, avoid: MemberPool | undefined): Promise<MemberPool | undefined> {
    if (encodedId.length === 0) return this.#home;
    const view = await this.routingView();
    if (view === undefined) return this.#home;
    const key: PlanKey = {
      index: 0, local: false,
      copies: copiesOf(view, view.topology.databases.find((database) => database.name === bucket.database)?.rf, ringSlot(bucket.database, bucket.name, encodedId)),
    };
    const poolOf = (member: string): MemberPool | undefined => (member === '' ? this.#home : view.pools.get(member));
    const plan = planFrames([key], 1, (member) => this.usable(view, member) && (avoid === undefined || poolOf(member) !== avoid), memberIds(view));
    return plan.frames.length === 0 ? undefined : poolOf((plan.frames[0] as { member: string }).member);
  }

  /**
   * Sends one request, already encoded, on a connection to `pool` under `id` and returns the payload of the
   * RING_REPLY that answers it. A refusal comes back as its RingError; nothing is sent again here.
   *
   * @internal
   */
  async callAt(pool: MemberPool, opcode: number, payload: Uint8Array, id: Uint8Array, operation: string, budget: CallBudget, write = false): Promise<Uint8Array> {
    return this.#roundtrip(opcode, payload, id, write, operation, budget, pool);
  }

  /** The pool of the member the client was dialled at. @internal */
  get homePool(): MemberPool {
    return this.#home;
  }

  /**
   * The pool for `address` (`host:port`), made on the first use and kept, so a client holds one set of
   * connections per member and not one per call. Pools are kept by canonical address, so two spellings of one
   * host and port share a pool; a name and an IP address are never equal. A pool makes no connection until a
   * request is sent to it.
   *
   * @internal
   */
  poolFor(address: string): MemberPool {
    const key = canonicalAddress(address);
    const held = this.#pools.get(key);
    if (held !== undefined) return held;
    const pool = new MemberPool({
      address, size: this.#poolSize, context: this.#context, requestTimeoutMs: this.#requestTimeoutMs,
      dial: (signal) => this.#dialMember(address, signal), random: this.#random,
    });
    this.#pools.set(key, pool);
    return pool;
  }

  /**
   * Reads the documents of `keys`, on any buckets and databases, and returns one result per key in the
   * order of `keys`. A document that is not there is `{ found: false }`, and a key the server refused is
   * `{ error }` for that key alone while the rest are answered. The promise rejects only for a failure of a
   * whole frame. A call of 2 keys or more is split by owner: one frame per owner, each on a connection to
   * that owner. See RingBucket.getMany for the common case of one bucket.
   */
  async getMany(keys: readonly GetManyKey[], call?: CallOptions): Promise<GetManyResult[]> {
    return getManyCall(this, keys, call);
  }

  /**
   * Creates database `name`. A database that exists is a CONFLICT refusal, or `undefined` with `ifNotExists`.
   * A create is safe to repeat, so a refusal that passes by itself is sent again under the call's one
   * request id until its deadline; a create whose sends left an earlier attempt's outcome unknown fails as
   * an unknown outcome.
   */
  async createDatabase(name: string, options?: CreateDatabaseOptions): Promise<RingDatabaseInfo | undefined> {
    try {
      return await this.#createDatabase(name, options?.rf ?? 0, undefined, undefined, options);
    } catch (error) {
      if (options?.ifNotExists === true && refusalOf(error)?.code === 'CONFLICT') return undefined;
      throw error;
    }
  }

  /**
   * Creates database `name` with the storage word `disk` or `memory` (`""` means disk) and replication
   * factor `rf`; 0 leaves the factor to the server. The returned `storage` is the word the server answers,
   * which is the one the database keeps.
   */
  async createDatabaseWithStorage(name: string, rf: number, storage: string, call?: CallOptions): Promise<RingDatabaseInfo> {
    return this.#createDatabase(name, rf, storage, undefined, call);
  }

  /**
   * Creates a buffered database: it keeps one copy and answers a write before its log entry is fsynced, so a
   * power cut can lose the last moments of writes. `syncDatabase` makes everything acknowledged so far durable
   * and `alterDatabaseDurable` turns the mode off. The server refuses a buffered database with `rf` above 1.
   */
  async createDatabaseBuffered(name: string, rf: number, storage: string, call?: CallOptions): Promise<RingDatabaseInfo> {
    return this.#createDatabase(name, rf, storage, 'buffered', call);
  }

  async #createDatabase(
    name: string,
    rf: number,
    storage: string | undefined,
    durability: string | undefined,
    call: CallOptions | undefined,
  ): Promise<RingDatabaseInfo> {
    const budget = this.budgetOf(call);
    const id = call?.requestId ?? this.nextRequestId();
    const payload = await this.#adminCall('create_database', encodeCreateDatabase(name, rf, storage, durability), id, true, budget, false);
    return decodeDatabaseReply(payload);
  }

  /**
   * Declares bucket `name` in `database` with `fields`, and keeps its header so the first call on it needs no
   * describe. Repeating a create with the same fields returns the existing bucket; the same name with other
   * fields is a BUCKET_EXISTS refusal.
   */
  async createBucket(database: string, name: string, fields: readonly RingFieldDecl[], call?: CallOptions): Promise<RingBucketInfo> {
    return this.createBucketExpiring(database, name, '', fields, call);
  }

  /**
   * Is createBucket for a bucket that expires: `expireField` names the datetime field its documents expire at
   * (`""` for none) and a field's `expirePath` makes a fifoStore or lifoStore expire its elements at that path.
   */
  async createBucketExpiring(
    database: string,
    name: string,
    expireField: string,
    fields: readonly RingFieldDecl[],
    call?: CallOptions,
  ): Promise<RingBucketInfo> {
    const budget = this.budgetOf(call);
    const id = call?.requestId ?? this.nextRequestId();
    const payload = await this.#adminCall('create_bucket', encodeCreateBucket(database, name, fields, expireField), id, true, budget, false);
    const info = decodeBucketInfo(payload, database, name, 'create_bucket');
    this.#headers.store(info);
    return info;
  }

  /**
   * Adds and drops fields of bucket `name` in `database` and returns the declaration in force afterwards, which it
   * also keeps as the bucket's header. Adding a field rewrites no document; a dropped field's values are deleted
   * in the background and read as unset at once. A field's type never changes (INVALID_ARGUMENT). Sent once.
   */
  async alterBucket(database: string, name: string, change: RingAlterChange, call?: CallOptions): Promise<RingBucketInfo> {
    const budget = this.budgetOf(call);
    const id = call?.requestId ?? this.nextRequestId();
    const payload = await this.#adminCall('alter_bucket', encodeAlterBucket(database, name, change), id, true, budget, false);
    const info = decodeBucketInfo(payload, database, name, 'alter_bucket');
    this.#headers.store(info);
    return info;
  }

  /**
   * Drops bucket `name` of `database` and its documents, and forgets the bucket's header. It returns as soon as
   * the bucket is dropping; its documents are deleted in the background, and the name is free to create again
   * when that is done. `confirm` is the name again, typed by the caller: a confirm that is empty or is not the
   * name byte for byte is refused before anything is sent.
   */
  async dropBucket(database: string, name: string, confirm: string, call?: CallOptions): Promise<void> {
    await this.#dropBucket(database, name, confirm, undefined, call);
  }

  /**
   * Is dropBucket for a caller that holds the id of the bucket it means: if the name now carries another id,
   * nothing is dropped and the call is refused.
   */
  async dropBucketExpecting(database: string, name: string, confirm: string, expect: number | bigint, call?: CallOptions): Promise<void> {
    await this.#dropBucket(database, name, confirm, expect, call);
  }

  async #dropBucket(database: string, name: string, confirm: string, expect: number | bigint | undefined, call: CallOptions | undefined): Promise<void> {
    const budget = this.budgetOf(call);
    const id = call?.requestId ?? this.nextRequestId();
    const payload = await this.#adminCall('drop_bucket', encodeDropBucket(database, name, confirm, expect), id, true, budget, false);
    decodeDropReply(payload);
    this.#headers.forget(database, name);
  }

  /** Lists one page of the buckets of `database` in name-slot order. Keep asking with `cursor` while `more`. */
  async showBuckets(database: string, page?: RingPageRequest, call?: CallOptions): Promise<RingBucketPage> {
    const budget = this.budgetOf(call);
    const id = call?.requestId ?? this.nextRequestId();
    return decodeBucketPage(await this.#adminCall('show_buckets', encodeShowBuckets(database, page), id, false, budget, false));
  }

  /** Lists one page of the databases this session may see, by name. A session with no role gets an empty page. */
  async showDatabases(page?: RingPageRequest, call?: CallOptions): Promise<RingDatabasePage> {
    const budget = this.budgetOf(call);
    const id = call?.requestId ?? this.nextRequestId();
    return decodeDatabasePage(await this.#adminCall('show_databases', encodeShowDatabases(page), id, false, budget, false));
  }

  /**
   * Reads a database's id and replication factor and one page of its buckets. A database that does not exist
   * and one the session has no role on are the same PERMISSION_DENIED refusal.
   */
  async describeDatabase(database: string, page?: RingPageRequest, call?: CallOptions): Promise<RingDatabaseDescription> {
    const budget = this.budgetOf(call);
    const id = call?.requestId ?? this.nextRequestId();
    return decodeDatabaseDescription(await this.#adminCall('describe_database', encodeDescribeDatabase(database, page), id, false, budget, false));
  }

  /**
   * Reads the facts of the node this connection is on: id, build, uptime, its state in the cluster, the
   * cluster's size, epoch and leader, the default replication factor, whether it is serving, its catch-up state
   * and, when the server can read it, the machine. Any authenticated session may ask.
   */
  async describeNode(call?: CallOptions): Promise<RingNodeDescription> {
    const budget = this.budgetOf(call);
    const id = call?.requestId ?? this.nextRequestId();
    return decodeNodeReply(await this.#adminCall('describe_node', encodeDescribeNode(), id, false, budget, false));
  }

  /**
   * Raises a database's replication factor. The server owns every rule (a factor is only raised, it needs enough
   * ranked members, the session needs the cluster-manager role) and names the one a request breaks. Sent once.
   */
  async alterDatabase(database: string, rf: number, call?: CallOptions): Promise<RingDatabaseAlter> {
    const budget = this.budgetOf(call);
    const id = call?.requestId ?? this.nextRequestId();
    return decodeAlterDatabaseReply(await this.#adminCall('alter_database', encodeAlterDatabase(database, { rf }), id, true, budget, false));
  }

  /**
   * Makes a buffered database durable. The server syncs every member's log before it answers, even when the
   * database is already durable; an UNAVAILABLE means the sync did not finish, and the call is safe to run again.
   * It is sent once, never resent, and waits the server's 30 s per member on top of the call's bound.
   */
  async alterDatabaseDurable(database: string, call?: CallOptions): Promise<RingDatabaseSync> {
    const budget = this.budgetOf(call, SYNC_SERVER_WAIT_MS);
    const id = call?.requestId ?? this.nextRequestId();
    const alter = decodeAlterDatabaseReply(await this.#adminCall('alter_database', encodeAlterDatabase(database, { durability: 'durable' }), id, true, budget, true));
    return { id: alter.id, syncedNodes: alter.syncedNodes };
  }

  /**
   * Makes every write acknowledged to `database` so far durable on every member, and answers how many members
   * confirmed. A member that is silent or behind is asked again until the call's deadline; a member whose log
   * failed an fsync is not, and its refusal comes back at once. Running it again is safe.
   */
  async syncDatabase(database: string, call?: CallOptions): Promise<RingDatabaseSync> {
    const budget = this.budgetOf(call, SYNC_SERVER_WAIT_MS);
    const id = call?.requestId ?? this.nextRequestId();
    return decodeSyncDatabaseReply(await this.#adminCall('sync_database', encodeSyncDatabase(database), id, false, budget, true));
  }

  /**
   * Registers the running node `id` at the internode address `addr` as a member of the cluster this connection
   * is on. `witness` asks for a witness and must agree with the node's own configuration. A join of a known id
   * at the same address answers the same result again.
   *
   * A v1.2 server's leader refuses a join that names no key id, and its refusal names the fix: call
   * `joinWithKey` with the key id the joining node printed.
   */
  async join(id: string, addr: string, witness: boolean, call?: CallOptions): Promise<RingMembershipResult> {
    return this.joinWithKey(id, addr, '', witness, call);
  }

  /**
   * Registers the running node `id` at the internode address `addr` as a member of the cluster this connection
   * is on, holding the join to the node key id the operator gives. `witness` asks for a witness and must agree
   * with the node's own configuration. A join of a known id at the same address answers the same result again.
   */
  async joinWithKey(id: string, addr: string, keyID: string, witness: boolean, call?: CallOptions): Promise<RingMembershipResult> {
    const budget = this.budgetOf(call);
    const requestId = call?.requestId ?? this.nextRequestId();
    return decodeMembershipReply(
      await this.#adminCall('join', encodeMembership('join', { nodeId: id, dataAddr: addr, witness, keyId: keyID }), requestId, true, budget, false),
    );
  }

  /** Makes member `id` a voter, if the cluster has a free voter slot. A member that already votes is answered with the facts and nothing changes. */
  async promote(id: string, call?: CallOptions): Promise<RingMembershipResult> {
    const budget = this.budgetOf(call);
    const requestId = call?.requestId ?? this.nextRequestId();
    return decodeMembershipReply(await this.#adminCall('promote', encodeMembership('promote', { nodeId: id }), requestId, true, budget, false));
  }

  /**
   * Starts the orderly departure of member `id` from the cluster this connection is on. The answer is the
   * position the start committed at, not the end of the departure.
   */
  async leave(id: string, call?: CallOptions): Promise<RingMembershipResult> {
    const budget = this.budgetOf(call);
    const requestId = call?.requestId ?? this.nextRequestId();
    return decodeMembershipReply(await this.#adminCall('leave', encodeMembership('leave', { nodeId: id }), requestId, true, budget, false));
  }

  /**
   * Removes member `id`, which must be down or dead; a member that is up leaves with `leave`. With `acceptLoss`
   * the member is removed even though it held the only copy of some pairs, whose documents are then lost.
   */
  async removeNode(id: string, acceptLoss: boolean, call?: CallOptions): Promise<RingMembershipResult> {
    const budget = this.budgetOf(call);
    const requestId = call?.requestId ?? this.nextRequestId();
    return decodeMembershipReply(await this.#adminCall('remove_node', encodeMembership('remove_node', { nodeId: id, acceptLoss }), requestId, true, budget, false));
  }

  /** Puts the machine at the internode address `addr` in the place of member `id`, which must be down or dead. */
  async replaceNode(id: string, addr: string, call?: CallOptions): Promise<RingMembershipResult> {
    return this.replaceNodeWithKey(id, addr, '', false, call);
  }

  /** Is replaceNode with the new node's key id and, when `acceptLoss` is set, the loss of the only copies the old member held. */
  async replaceNodeWithKey(id: string, addr: string, keyID: string, acceptLoss: boolean, call?: CallOptions): Promise<RingMembershipResult> {
    const budget = this.budgetOf(call);
    const requestId = call?.requestId ?? this.nextRequestId();
    return decodeMembershipReply(
      await this.#adminCall('replace_node', encodeMembership('replace_node', { nodeId: id, dataAddr: addr, acceptLoss, keyId: keyID }), requestId, true, budget, false),
    );
  }

  /**
   * Reads the slot pulls of the node this connection is on, ordered by database then slot. It needs the
   * cluster-manager role; any other session gets the one PERMISSION_DENIED refusal of the admin commands.
   */
  async seedingStatus(query: RingSeedingQuery, call?: CallOptions): Promise<RingSeedingPage> {
    const budget = this.budgetOf(call);
    const id = call?.requestId ?? this.nextRequestId();
    return decodeSeedingPage(await this.#adminCall('seeding_status', encodeSeedingStatus(query), id, false, budget, false));
  }

  /** Restarts the pull of one slot of a database on the node this connection is on, from a fresh cut. */
  async seedingRetry(database: string, slot: number, call?: CallOptions): Promise<{ database: string; slot: number }> {
    const budget = this.budgetOf(call);
    const id = call?.requestId ?? this.nextRequestId();
    return decodeSeedingActionReply(await this.#adminCall('seeding_retry', encodeSeedingAction('seeding_retry', database, slot), id, true, budget, false));
  }

  /**
   * Removes the retired record of one slot and keeps its range, so the slot seeds from scratch next time it is
   * in the node's copy set. `anyway` forgets a retired record no other member has confirmed a copy of.
   */
  async seedingForget(database: string, slot: number, anyway: boolean, call?: CallOptions): Promise<{ database: string; slot: number }> {
    const budget = this.budgetOf(call);
    const id = call?.requestId ?? this.nextRequestId();
    return decodeSeedingActionReply(
      await this.#adminCall('seeding_forget', encodeSeedingAction('seeding_forget', database, slot, anyway), id, true, budget, false),
    );
  }

  /**
   * Asks the node this connection is on what every member of the cluster can run. It needs the cluster-manager
   * role and changes nothing, so it is sent again on a refusal that passes by itself.
   */
  async upgradeStatus(call?: CallOptions): Promise<RingUpgradeReport> {
    const budget = this.budgetOf(call);
    const id = call?.requestId ?? this.nextRequestId();
    return decodeUpgradeReply(await this.#adminCall('upgrade_status', encodeDescribeNode('upgrade_status'), id, false, budget, false));
  }

  /**
   * Moves the cluster version to `to`, once every member can run it. It cannot be undone and needs the root
   * role. It is sent once and never repeated by the driver: an answer that did not come leaves the outcome
   * unknown, so read the cluster's version back before running it again. Running the same finalize again is
   * safe, because a finalize that did commit is answered with "the cluster already runs version <to>".
   */
  async finalize(to: number, call?: CallOptions): Promise<RingMembershipResult> {
    const body = encodeFinalize(to);
    const budget = this.budgetOf(call);
    const requestId = call?.requestId ?? this.nextRequestId();
    return decodeMembershipReply(await this.#adminCall('finalize', body, requestId, true, budget, false));
  }

  /**
   * Creates account `name` with `password` and `roles`. The password is derived into an Argon2id credential here
   * and never sent. `expectDropSeq` is the `dropSeq` of the last `showUsers` or `describeUser`: the server refuses
   * the create CONFLICT when a user was dropped since, so a retry never brings back a dropped account.
   */
  async createUser(name: string, password: string, roles: readonly RingUserGrant[], expectDropSeq: number | bigint, call?: CallOptions): Promise<RingUserResult> {
    const credential = await deriveCredential(password);
    const budget = this.budgetOf(call);
    const id = call?.requestId ?? this.nextRequestId();
    return decodeUserResult(
      await this.#adminCall('create_user', encodeUserCommand('create_user', { name, expectDropSeq, roles, credential }), id, true, budget, false),
    );
  }

  /**
   * Changes account `name` as `change` says; a new password is derived here and never sent. At least one of a new
   * password, `enabled` and `roles` is required.
   */
  async alterUser(name: string, change: RingUserChange, call?: CallOptions): Promise<RingUserResult> {
    const credential = change.password === undefined ? undefined : await deriveCredential(change.password);
    const budget = this.budgetOf(call);
    const id = call?.requestId ?? this.nextRequestId();
    return decodeUserResult(
      await this.#adminCall(
        'alter_user',
        encodeUserCommand('alter_user', {
          name,
          ...(change.expectSeq === undefined ? {} : { expectSeq: change.expectSeq }),
          ...(change.enabled === undefined ? {} : { enabled: change.enabled }),
          ...(change.roles === undefined ? {} : { roles: change.roles }),
          ...(credential === undefined ? {} : { credential }),
        }),
        id,
        true,
        budget,
        false,
      ),
    );
  }

  /** Removes account `name`. `expectSeq`, when given, is the revision the caller last read; an absent name is NOT_FOUND. */
  async dropUser(name: string, expectSeq?: number | bigint, call?: CallOptions): Promise<RingUserResult> {
    const budget = this.budgetOf(call);
    const id = call?.requestId ?? this.nextRequestId();
    return decodeUserResult(
      await this.#adminCall('drop_user', encodeUserCommand('drop_user', { name, ...(expectSeq === undefined ? {} : { expectSeq }) }), id, true, budget, false),
    );
  }

  /** Adds `grant` to account `name`; a grant already held succeeds and changes nothing. */
  async grantRole(name: string, grant: RingUserGrant, expectSeq?: number | bigint, call?: CallOptions): Promise<RingUserResult> {
    const budget = this.budgetOf(call);
    const id = call?.requestId ?? this.nextRequestId();
    return decodeUserResult(
      await this.#adminCall(
        'grant_role',
        encodeUserCommand('grant_role', { name, grant, ...(expectSeq === undefined ? {} : { expectSeq }) }),
        id,
        true,
        budget,
        false,
      ),
    );
  }

  /** Removes `grant` from account `name`; a grant not held succeeds and changes nothing. */
  async revokeRole(name: string, grant: RingUserGrant, expectSeq?: number | bigint, call?: CallOptions): Promise<RingUserResult> {
    const budget = this.budgetOf(call);
    const id = call?.requestId ?? this.nextRequestId();
    return decodeUserResult(
      await this.#adminCall(
        'revoke_role',
        encodeUserCommand('revoke_role', { name, grant, ...(expectSeq === undefined ? {} : { expectSeq }) }),
        id,
        true,
        budget,
        false,
      ),
    );
  }

  /** Lists every account with the store's revision and drop fence. */
  async showUsers(call?: CallOptions): Promise<RingUserList> {
    const budget = this.budgetOf(call);
    const id = call?.requestId ?? this.nextRequestId();
    return decodeUserList(await this.#adminCall('show_users', encodeUserCommand('show_users', {}), id, false, budget, false));
  }

  /** Returns account `name` and the store's drop fence; an absent name is NOT_FOUND. */
  async describeUser(name: string, call?: CallOptions): Promise<RingUserDescription> {
    const budget = this.budgetOf(call);
    const id = call?.requestId ?? this.nextRequestId();
    return decodeUserDescription(await this.#adminCall('describe_user', encodeUserCommand('describe_user', { name }), id, false, budget, false));
  }

  /**
   * The shortest new password, in characters, the server accepts (its HOARDDB_PASSWORD_MIN_LENGTH), as it
   * reported at login; 0 when it reported none. The server never receives a password, only the credential
   * derived from it, so it cannot measure one: a caller that takes a new password for `createUser` or
   * `alterUser` checks it here.
   */
  passwordMinLength(): number {
    return this.#passwordMinLength;
  }

  /** The handle for bucket `name` of `database`. It does nothing until a method is called. */
  bucket(database: string, name: string): RingBucket {
    return new RingBucket(this, database, name);
  }

  /** A request id no other request of this client uses. Keep it to retry a write under the same id. */
  nextRequestId(): Uint8Array {
    return newRequestId();
  }

  /**
   * A new, empty batch: queue write operations on handles made with `bucket.in(batch)` and send them in one
   * call. A frame carries at most 255 operations, so a larger batch is cut into frames of 255 and sent
   * together, one frame per owner when the client holds a view of the cluster.
   */
  newBatch(): RingBatch {
    return new RingBatch(this);
  }

  /**
   * Waits the backoff before a refusal rule's next send and says whether that send is to be made: false when
   * the call ended, or its deadline would pass during the wait, so the answer in hand is the result.
   *
   * @internal The batch sends its frames again by this rule.
   */
  async waitForResend(budget: CallBudget, resends: number): Promise<boolean> {
    const delay = backoffDelayMs(resends + 1, this.#random);
    if (Date.now() + delay >= budget.at) return false;
    return await this.#sleep(delay, budget) === 'elapsed';
  }

  /** Reads the declaration in force of a bucket and refreshes the cached header. */
  async describeBucket(database: string, name: string, call?: CallOptions): Promise<RingBucketInfo> {
    return this.describeWith(database, name, this.budgetOf(call));
  }

  /** Ends the connection and every call waiting on it: they settle with ClientClosedError. Safe to call twice. */
  close(): void {
    this.#background.stop();
    for (const pool of this.#pools.values()) pool.close();
    this.#life.abort();
  }

  // ---- the surface the bucket handle uses; not part of the public API -----------------------------

  /** @internal */
  budgetOf(call: CallOptions | undefined, extraMs = 0): CallBudget {
    const timeoutMs = (call?.timeoutMs ?? this.#requestTimeoutMs) + (call?.timeoutMs === undefined ? extraMs : 0);
    const signals = [this.#life.signal, ...(call?.signal === undefined ? [] : [call.signal])];
    return { at: Date.now() + timeoutMs, signal: signals.length === 1 ? signals[0] : AbortSignal.any(signals), timeoutMs };
  }

  /** @internal */
  cachedHeader(database: string, name: string): RingBucketInfo | undefined {
    return this.#headers.load(database, name);
  }

  /** @internal */
  forgetHeader(database: string, name: string): void {
    this.#headers.forget(database, name);
  }

  /** @internal Describes the bucket under the budget of a call already in progress, and keeps the header. */
  async describeWith(database: string, name: string, budget: CallBudget): Promise<RingBucketInfo> {
    checkBucketName(database, name);
    const id = this.nextRequestId();
    const payload = await this.#roundtrip(OPCODE.OpRingAdmin, encodeDescribeBucket(database, name), id, false, 'describe_bucket', budget);
    const info = decodeDescribeBucket(payload, database, name);
    this.#headers.store(info);
    return info;
  }

  /**
   * Sends one lone keyed request, already encoded as `body`, under the call's one request id, and returns
   * the payload of its reply: one send, sent again while the server refuses it with a refusal a later send
   * may follow (repeat.ts: NO_QUORUM, LEASE_LAPSED, DECL_UNAVAILABLE and STOPPING for any request;
   * UNAVAILABLE for a read, a write that applies to the same effect, and any write whose frame says
   * not_applied). A read, and a write that repeats to the same effect, are sent again until the caller's
   * deadline; a write that would apply again, once for the admission-time refusals and as often as the
   * deadline allows after a frame that says nothing was written. Before each new send it waits a random
   * time below a limit that starts at 100 ms and doubles to 5 s. Every other refusal, and every failure
   * that is not a refusal, is returned at once. A write whose connection ended after it was sent is
   * sent once more at once to the same node under the same id (sendKeyed), and when that is lost or refused
   * too it fails with the unknown-outcome error, which no refusal retry follows; a write that ends on an answered
   * UNAVAILABLE comes back by the least certain write_outcome of its sends (endKeyedAnswer).
   *
   * `trail` is the least certain word of every send of this request id, kept by the caller so that a call
   * sent again after a header refresh does not forget what an earlier send left unknown. When the
   * deadline ends the waiting, the last refusal is returned, not a timeout: it names what the node is doing.
   * With `noResend` nothing is sent again.
   *
   * @internal
   */
  async callKeyed(bucket: RingBucket, request: RingKeyedRequest, id: Uint8Array, body: Uint8Array, trail: OutcomeTrail, budget: CallBudget): Promise<Uint8Array> {
    const kind = keyedRepeatKind(request);
    let lastRefusal: unknown;
    for (let resends = 0; ; resends += 1) {
      let failure: unknown;
      try {
        return await this.#sendKeyed(bucket, request, id, body, budget);
      } catch (error) {
        failure = error;
      }
      if (staleView(failure)) this.wakeRefresh();
      const refusal = passingRefusal(failure, kind);
      if (request.read === undefined) trail.noteAnswered(failure);
      // A write that applies again is sent once more after an admission refusal, and as often as the deadline allows after a frame that says nothing was written.
      const afterNotApplied = refusal !== undefined && (refusal.code === 'STOPPING' || (refusal.code === 'UNAVAILABLE' && refusal.writeOutcome === 'not_applied'));
      if (refusal === undefined || this.noResend || (kind === 'once' && resends >= 1 && !afterNotApplied)) {
        if (lastRefusal !== undefined && endedByCaller(failure, request)) throw endKeyedAnswer(lastRefusal, request, id, trail);
        throw endKeyedAnswer(failure, request, id, trail);
      }
      lastRefusal = failure;
      // The cluster is electing an owner for the slot: the view may be about to change.
      if (refusal.code === 'LEASE_LAPSED') this.wakeRefresh();
      const wait = await this.#sleep(backoffDelayMs(resends + 1, this.#random), budget);
      if (wait === 'closed') throw this.#closedError(id);
      if (wait !== 'elapsed') throw endKeyedAnswer(failure, request, id, trail);
    }
  }

  // ---- private ----------------------------------------------------------------------------------

  /**
   * Sends one RING_ADMIN command and returns the reply payload. An admin read, a create and sync_database
   * are sent again under the one request id while the server refuses them with a refusal a later send may
   * follow (repeat.ts: NO_QUORUM, LEASE_LAPSED, DECL_UNAVAILABLE and STOPPING for any command, UNAVAILABLE
   * for the commands whose table says they repeat), until the call's deadline; every other command is sent
   * once and its refusal is the caller's. A `sync_database` whose refusal says a member's log failed an
   * fsync is not sent again: that refusal does not clear by itself. With `noResend` nothing is sent again.
   *
   * An answered UNAVAILABLE that ends a create or another admin change is declared an unknown outcome,
   * unless the command is one that makes the members confirm their logs (sync_database, an alter to
   * durable), whose UNAVAILABLE says the sync did not finish and is safe to run again.
   */
  async #adminCall(command: string, body: Uint8Array, id: Uint8Array, write: boolean, budget: CallBudget, confirmsLogs: boolean): Promise<Uint8Array> {
    const trail = new OutcomeTrail();
    const repeats = adminRepeats(command) && !this.noResend;
    for (let resends = 0; ; resends += 1) {
      let failure: unknown;
      try {
        return await this.#roundtrip(OPCODE.OpRingAdmin, body, id, write, command, budget);
      } catch (error) {
        failure = error;
      }
      if (write) trail.noteAnswered(failure);
      // A user command is the only admin call that can be repeated under its id, so the others read the state back.
      if (!USER_MEMBER_COMMANDS.has(command)) failure = withoutRequestIdAdvice(failure, command);
      if (command === 'sync_database' && logFailedRefusal(failure)) throw failure;
      const refusal = passingRefusal(failure, 'untilDeadline');
      if (refusal === undefined || !repeats) throw this.#adminFailure(command, failure, id, trail, confirmsLogs);
      const wait = await this.#sleep(backoffDelayMs(resends + 1, this.#random), budget);
      if (wait === 'closed') throw this.#closedError(id);
      if (wait !== 'elapsed') throw this.#adminFailure(command, failure, id, trail, confirmsLogs);
    }
  }

  /**
   * The failure an admin call hands back. An answered UNAVAILABLE that ended a create or another admin
   * change is declared unknown, because on the ring that answer does not say whether the change was
   * applied; a create every attempt of which said not_applied is returned as the refusal itself, and a
   * coded refusal other than UNAVAILABLE is returned as it came, because the server sent it before it
   * applied anything. Reads, and the commands that make the members confirm their logs, keep their refusal.
   */
  #adminFailure(command: string, error: unknown, id: Uint8Array, trail: OutcomeTrail, confirmsLogs: boolean): unknown {
    if (declaredUnknownOutcome(error) || refusalOf(error)?.code !== 'UNAVAILABLE' || confirmsLogs) return error;
    if (command === 'create_database' || command === 'create_bucket') {
      // Only a word of not_applied on every attempt says nothing was written; any other word, or none, leaves the outcome unknown.
      if (trail.word === undefined || trail.word === 'not_applied') return error;
      return unknownAdminOutcome(error, command, id);
    }
    return adminWrites(command) ? unknownAdminOutcome(error, command, id) : error;
  }

  /**
   * One attempt of a lone keyed request: a send to the member the view names, and at most one more, in four
   * cases only:
   *
   * - no byte of the first send left this process (the member could not be dialled, was retired, or its
   *   connection closed before the frame was written). Nothing can have been applied, so a read and a write
   *   alike go to the next member of the plan. The caller's own deadline or cancel, and a frame over the size
   *   limit, are returned: a second send would end the same way.
   * - the connection ended after the request may have left, and it is a read: sent once more the same way
   *   (not with noResend, whose contract is one frame per request).
   * - the connection ended after the request may have left, and it is a write (C2): sent once more at once,
   *   under the same request id, to the same node, while the call is alive and not with noResend. The owner
   *   keeps the last request ids it applied, so the resend is applied at most once. It never goes to another
   *   copy: whether a copy that becomes owner holds that window is not something the driver can know.
   * - the request is a claim, and the node refused it NOT_OWNER or STALE_EPOCH. Nothing was
   *   written, and a node that does not own the slot never forwards a claim (every other keyed request it
   *   forwards), so a claim routed by an old view, such as one taken before its database was created, could
   *   not succeed until the background refresh ran. The view is fetched at once and the claim sent once
   *   more, under the same request id, to the owner the view now names. A second refusal is returned as it
   *   came. Not with noResend.
   *
   * When the resend cannot be made, or is lost too, the write's outcome is unknown and the error says so and
   * names the id to retry with. Whatever the resend got, a refusal included, is not an answer: "nothing was
   * written" is true of the resend only, and the first send may have been applied. Every refusal of a first
   * send is returned as it came.
   */
  async #sendKeyed(bucket: RingBucket, request: RingKeyedRequest, id: Uint8Array, body: Uint8Array, budget: CallBudget): Promise<Uint8Array> {
    const write = request.read === undefined;
    const encodedId = (request.read ?? request.write as RingWrite).encodedId;
    let failedPool: MemberPool | undefined;
    // The pool and the failure of the first send of a write whose outcome is unknown.
    let lost: { pool: MemberPool; error: unknown } | undefined;
    for (let send = 1; ; send += 1) {
      const pool = await this.#lonePool(bucket, encodedId, failedPool);
      if (lost !== undefined && pool !== lost.pool) throw new UnknownOutcomeError(lost.error, id);
      if (pool === undefined) {
        const reason = lastDialError(this.#home);
        throw notSent(new ConnectionError({
          message: `no node of the cluster could be reached for ${bucket.where}${reason === undefined ? '' : `: ${reason.message}`}. Check that the servers are running and that this host can reach the addresses they publish`,
          operation: 'keyed', target: this.#home.address,
        }));
      }
      try {
        return await this.#roundtrip(OPCODE.OpRingKeyed, body, id, write, `keyed request for ${bucket.where}`, budget, pool);
      } catch (error) {
        const gaveUp = budget.signal?.aborted === true || Date.now() >= budget.at;
        if (staleView(error) && send === 1 && rerouteOnStale(request) && !this.noResend && !gaveUp) {
          // The node refused before the claim took effect, and a non-owner never forwards a claim, so
          // only a fresh view gets it to its owner: fetch it now and send once more.
          await this.#pollView(budget);
          continue;
        }
        if (lost !== undefined) throw new UnknownOutcomeError(error, id);
        const ended = endedAfterSend(error);
        if (send === 1 && neverLeft(error)) failedPool = pool;
        else if (send === 1 && ended && !write && !this.noResend) failedPool = pool;
        else if (send === 1 && ended && write && !this.noResend && !gaveUp) lost = { pool, error };
        else if (ended && write) throw new UnknownOutcomeError(error, id);
        else throw error;
      }
    }
  }

  async #roundtrip(opcode: number, payload: Uint8Array, id: Uint8Array, write: boolean, operation: string, budget: CallBudget, pool: MemberPool = this.#home): Promise<Uint8Array> {
    const remaining = budget.at - Date.now();
    if (remaining <= 0) {
      throw new RequestTimeoutError({
        message: `the call to ${pool.address} had no time left before it could be sent (${budget.timeoutMs} ms). Nothing was sent`,
        operation, target: pool.address, requestId: requestIdHex(id), writeOutcome: 'not_applied',
      });
    }
    const frame: Frame = await pool.roundtrip(opcode, payload, id, { timeoutMs: remaining, ...(budget.signal === undefined ? {} : { signal: budget.signal }) });
    if (frame.opcode === OPCODE.OpRingReply) return frame.payload;
    if (frame.opcode === Op.ERROR) {
      throw ringErrorFromFrame(frame.payload, { operation, target: pool.address, requestId: requestIdHex(id), write });
    }
    throw new ProtocolError({
      message: `the server at ${pool.address} answered ${operation} with opcode 0x${frame.opcode.toString(16)}, which is not a ring reply. Check that the server is a hoarddb server of this version`,
      operation, target: pool.address, requestId: requestIdHex(id),
    });
  }

  /** Waits `delayMs`, or until the call's time is up, it is cancelled, or the client closes. No timer outlives the wait. */
  #sleep(delayMs: number, budget: CallBudget): Promise<'elapsed' | 'deadline' | 'aborted' | 'closed'> {
    const left = budget.at - Date.now();
    const limited = left <= delayMs;
    const ms = Math.min(delayMs, left);
    return new Promise((resolve) => {
      const signal = budget.signal;
      const settle = (verdict: 'elapsed' | 'deadline' | 'aborted' | 'closed'): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(verdict);
      };
      const onAbort = (): void => settle(this.#life.signal.aborted ? 'closed' : 'aborted');
      const timer = setTimeout(() => settle(limited ? 'deadline' : 'elapsed'), Math.max(0, ms));
      if (signal?.aborted === true) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** One connection to a member: the options of the first dial with the member's host and port, bounded as a growth dial is. */
  #dialMember(address: string, signal: AbortSignal): Promise<RingConnection> {
    const parsed = splitAddress(address);
    if (parsed === undefined) {
      return Promise.reject(new ConnectionError({ message: `Could not connect to "${address}": it is not host:port. Check the address the member published`, operation: 'connect', target: address }));
    }
    const options = this.#options;
    const dial: RingConnectionOptions = {
      host: parsed.host, port: parsed.port, trust: options.trust, login: options.login, signal,
      dialTimeoutMs: Math.min(options.dialTimeoutMs ?? DEFAULT_DIAL_TIMEOUT_MS, MEMBER_DIAL_TIMEOUT_MS),
    };
    if (options.hostIndex !== undefined) dial.hostIndex = options.hostIndex;
    if (options.maxInFlight !== undefined) dial.maxInFlight = options.maxInFlight;
    if (options.writeStallMs !== undefined) dial.writeStallMs = options.writeStallMs;
    return RingConnection.dial(dial);
  }

  /**
   * Dials, once each, the members marked dead or capped: the pools of the held view and the dialled node's. A
   * dial that succeeds clears the mark. The link's own wait is honoured, so a member at its cap is asked every
   * cap hold and not every tick. A member whose key is not pinned is left alone: dialling it again cannot
   * succeed until the options change.
   */
  async #redialUnreachable(): Promise<void> {
    const candidates = new Set<MemberPool>([this.#home, ...(this.#view?.pools.values() ?? [])]);
    for (const pool of candidates) {
      if (pool.status !== 'dead' && pool.status !== 'capped') continue;
      if (this.#life.signal.aborted) return;
      try {
        await (pool.links[0] as Link).dial({ deadlineAt: Date.now() + MEMBER_DIAL_TIMEOUT_MS, signal: this.#life.signal, timeoutMs: MEMBER_DIAL_TIMEOUT_MS }, false);
      } catch {
        // The dial recorded what its failure means for the link's next redial and for the member's status, and the next tick tries again.
      }
    }
  }

  /**
   * Asks one node for the topology, sending the numbers of the held view so that a node whose view matches
   * answers "unchanged" without the table, and holds a view that is not older. It asks the dialled node while
   * that is reachable, else the reachable member with the smallest id. A failed poll changes nothing: the
   * next one asks again.
   *
   * The background loop passes no `budget` and is bounded by the member dial timeout alone; the one a claim
   * refused NOT_OWNER waits for before it is sent again is bounded by the call's deadline too.
   */
  async #pollView(budget?: CallBudget): Promise<void> {
    const held = this.#view;
    if (held === undefined) return;
    let pool: MemberPool | undefined = this.#home;
    if (pool.status !== 'reachable') {
      pool = held.topology.members.map((member) => held.pools.get(member.id)).find((candidate) => candidate?.status === 'reachable'); // members are sorted by id
      if (pool === undefined) return;
    }
    const at = Math.min(budget?.at ?? Number.POSITIVE_INFINITY, Date.now() + MEMBER_DIAL_TIMEOUT_MS);
    try {
      const topology = await this.topologyAt(pool, held.topology, { at, signal: budget?.signal ?? this.#life.signal, timeoutMs: Math.max(0, at - Date.now()) });
      if (topology !== held.topology) this.holdView(topology);
    } catch {
      // The poll is the only thing that failed: the held view is still the best there is, and the next poll asks again.
    }
  }

  #closedError(id: Uint8Array): ClientClosedError {
    return new ClientClosedError({ message: `The client was closed while a call waited to send again. Connect again to send it.`, operation: 'keyed', requestId: requestIdHex(id) });
  }
}
