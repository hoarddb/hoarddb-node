// SPDX-License-Identifier: Apache-2.0
//
// A batch: write operations on any buckets, queued on handles made with `bucket.in(batch)` and sent in
// one call. A frame carries at most 255 operations, so a larger batch is cut into frames of that many and
// sent together; with a view of the cluster each owner gets the operations of its own slots, in the order
// they were queued. Each frame has a request id of its own, kept for every retry, because the server
// de-duplicates by (request id, place in the frame). A batch is not a transaction and not ordered across
// documents: each operation is applied or refused on its own. The Go driver's Batch
// (clients/go/ring/batch.go) is the reference, rule for rule. No per-bucket cost: a batch holds the queued
// requests it was given and nothing per bucket.

import { CODES, OPCODE } from './constants.js';
import type { CallBudget, CallOptions, RingClient } from './client.js';
import { writeResultOf } from './document-requests.js';
import type { RingWriteResult } from './docs.js';
import type { RingBucketInfo } from './describe.js';
import { ringErrorOf, refusalOf, withWriteOutcome, type RingError } from './errors.js';
import { encodeRingBatch, type RingKeyedRequest, type RingWrite } from './keyed.js';
import { declaredUnknownOutcome, OutcomeTrail, UnknownOutcomeError, writeOutcomeOf } from './outcome.js';
import { planFrames, type PlanFrame, type PlanKey } from './plan.js';
import type { MemberPool } from './pool.js';
import { ConnectionError, ProtocolError } from '../errors.js';
import { notSent } from './connection.js';
import { requestIdHex } from '../wire/frame.js';
import { refuseRequest } from './refusal.js';
import { decodeRingAnswers, decodeRingReply, type RingReply } from './reply.js';
import { copiesOf, memberIds } from './route.js';
import type { RingView } from './view.js';
import { ringSlot } from './slot.js';
import { staleHeader, type RingBucket } from './bucket.js';
import { UndeclaredFieldError } from './undeclared.js';
import { staleView } from './watch.js';

const FIELD_TYPE = (CODES.find((code) => code.name === 'FIELD_TYPE') as { value: number }).value;
/** The most operations one RING_BATCH frame carries: each is numbered in one byte. */
export const BATCH_FRAME_OPS = 255;
/** How many frames of one send are on the wire at once. */
const FRAMES_IN_FLIGHT = 16;
const LEASE_BYTES = 16;

/** What one operation of a batch came to: its answer, or the refusal of that operation alone. */
export interface RingBatchAnswer {
  /** The server's refusal of this operation. Absent when it was answered. */
  error?: Error;
  /** What the owner said about the write; the zero result when the operation was refused. */
  write: RingWriteResult;
  /** What a pop, a take or a claim removed or leased. */
  elements: Uint8Array[];
  /** Whether a pop or a take found an element, or a release or an extend found its lease live. */
  found: boolean;
  /** The lease id a claim returned; all zeros when there was nothing to lease. */
  lease: Uint8Array;
}

/** The answer to a batch: one entry per operation, in the order they were queued. */
export interface RingBatchResult {
  /** `ok` when every operation was answered, `partial` when any was refused. */
  outcome: 'ok' | 'partial';
  answers: RingBatchAnswer[];
}

/** One queued write and the bucket it was built against. */
interface QueuedOperation {
  bucket: RingBucket;
  build: (info: RingBucketInfo) => RingKeyedRequest;
  /** The document the operation writes, or "" when it writes no one document. */
  doc: string;
}

/** One RING_BATCH frame of a send: the operations (their places in the batch, in queue order) one node carries and the id it goes out under. */
interface BatchFrame {
  pool: MemberPool;
  ops: number[];
  id: Uint8Array;
}

/** The failure of a frame the server answered with some operations refused: it is not a failure of the frame and is never returned. */
const PARTIAL_FRAME = new Error('a frame was answered with refused operations');

/** The answer of an operation that was never carried by a frame, or whose frame failed before it answered. */
const failedAnswer = (error: Error): RingBatchAnswer => ({ error, write: writeResultOf({}), elements: [], found: false, lease: new Uint8Array(LEASE_BYTES) });

const sameId = (left: Uint8Array, right: Uint8Array): boolean => left.length === right.length && left.every((byte, at) => byte === right[at]);

const hexOf = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

const leaseOf = (lease: Uint8Array | undefined): Uint8Array => {
  const id = new Uint8Array(LEASE_BYTES);
  if (lease !== undefined && lease.length === LEASE_BYTES) id.set(lease);
  return id;
};

/**
 * The write operations of any buckets, queued and sent in one call. Build the handles with
 * `client.bucket(...).in(batch)`, queue the writes on them, then call `send`. A batch keeps every queued
 * operation in memory until it is dropped, so memory is the bound on its size.
 */
export class RingBatch {
  readonly #client: RingClient;
  #ops: QueuedOperation[] = [];
  /** The request id of a single-frame send, drawn on the first send and kept for every retry. */
  #id: Uint8Array | undefined;
  /** Whether the caller pinned the id, so a batch that would split is refused. */
  #pinned = false;
  /** The plan of the last send: which node carries which operations, under which request id. */
  #frames: BatchFrame[] | undefined;
  #planned = 0;

  /** @internal A batch is made by `client.newBatch()`. */
  constructor(client: RingClient) {
    this.#client = client;
  }

  /** How many operations are queued. */
  len(): number {
    return this.#ops.length;
  }

  /**
   * Queues the operation `build` makes, after the checks a lone request meets, and answers the zero reply:
   * the real answer comes with send. A read, and an operation that names a request id or a write deadline,
   * are refused here, because both belong to the whole batch.
   *
   * @internal Called by the keyed path of a bucket made with `in`.
   */
  async queue(bucket: RingBucket, call: CallOptions | undefined, build: (info: RingBucketInfo) => RingKeyedRequest): Promise<RingReply> {
    if (call?.requestId !== undefined || (call?.writeDeadlineMs ?? 0) !== 0) {
      throw refuseRequest('a queued operation takes no requestId or writeDeadlineMs: they belong to the whole batch. Pass them to batch.send');
    }
    const budget = this.#client.budgetOf(call);
    const request = await this.#buildOne(bucket, build, budget, false);
    if (request.read !== undefined) {
      throw refuseRequest(`a batch carries writes only, and this is a read of ${bucket.where}. Make the read on a bucket that was not made with in(batch)`);
    }
    const encodedId = request.write?.encodedId ?? new Uint8Array(0);
    this.#ops.push({ bucket, build, doc: encodedId.length === 0 ? '' : `${bucket.database}\0${bucket.name}\0${hexOf(encodedId)}` });
    return {};
  }

  /**
   * Sends the queued operations and answers each, in the order they were queued.
   *
   * With a view of the cluster one frame goes to each node that owns some of the operations, so no node
   * forwards the others' operations; each frame has a request id of its own, kept for every retry. A node's
   * operations over 255 are cut, in queue order, into frames of at most 255. Operations on one document keep
   * their order: a frame that holds a document an earlier frame holds is sent after that one is answered, and
   * frames that share no document go out together. A `requestId` names one frame, so a batch that needs more
   * than one is refused before anything is sent.
   *
   * Operations queued after a send join its plan and never replace it: every frame keeps its id and its
   * operations at their places, so a send again after a lost answer is still de-duplicated by the server.
   *
   * A refusal of one operation is that operation's answer. A frame the node refuses whole fails that frame's
   * operations, and so does a frame that was not sent because an earlier frame holding one of its documents
   * failed; when the batch is several frames, `send` rejects with an AggregateError of those failures whose
   * `result` carries every answer, and the operations of a failed frame carry the failure in `error`. A frame
   * whose answers say the bucket's schema moved is learned again and sent once more under its id. A frame
   * refused whole with UNAVAILABLE not_applied is sent again with the backoff of a lone write, until the
   * call's deadline: nothing in it was written, and an operation that applied on an earlier send answers
   * deduped. `noResend` turns both resends off.
   */
  async send(call?: CallOptions): Promise<RingBatchResult> {
    const budget = this.#client.budgetOf(call);
    const deadlineMs = call?.writeDeadlineMs ?? 0;
    const prebuilt = await this.#plan(call, budget);
    if ((this.#frames as BatchFrame[]).length === 1) return this.#sendLone(budget, deadlineMs, prebuilt);
    return this.#sendSplit(budget, deadlineMs, prebuilt);
  }

  /** One operation, built under its bucket's header; a field the cached header does not declare relearns the header once. */
  async #buildOne(bucket: RingBucket, build: (info: RingBucketInfo) => RingKeyedRequest, budget: CallBudget, refresh: boolean): Promise<RingKeyedRequest> {
    const info = refresh === true
      ? await this.#client.describeWith(bucket.database, bucket.name, budget)
      : this.#client.cachedHeader(bucket.database, bucket.name) ?? await this.#client.describeWith(bucket.database, bucket.name, budget);
    try {
      return build(info);
    } catch (error) {
      if (!(error instanceof UndeclaredFieldError)) throw error;
      // Still undeclared after the header was refreshed: the name is wrong, not stale.
      if (refresh) throw ringErrorOf({ message: error.message, ringCode: FIELD_TYPE, operation: 'batch', target: bucket.where });
      return this.#buildOne(bucket, build, budget, true);
    }
  }

  /**
   * Decides the frames of this send and returns the operations it built (undefined when the plan of an
   * earlier send stands and the operations are built again). It keeps the plan on the batch.
   */
  async #plan(call: CallOptions | undefined, budget: CallBudget): Promise<RingWrite[] | undefined> {
    if (this.#id !== undefined && call?.requestId !== undefined && !sameId(this.#id, call.requestId)) {
      throw refuseRequest(`this batch was already sent under request id ${hexOf(this.#id)}, and a resend must go out under that id for the server to de-duplicate it, so requestId ${requestIdHex(call.requestId)} is refused. Send again with that id or none, or start a new batch`);
    }
    let frames = this.#frames;
    const pinned = this.#pinned || call?.requestId !== undefined;
    let built: RingWrite[] | undefined;
    if (frames === undefined || this.#planned !== this.#ops.length) {
      built = await this.#buildAll(budget);
      const view = await this.#client.routingView();
      const usable = (member: string): boolean => view !== undefined && this.#client.usable(view, member);
      if (frames === undefined) {
        frames = this.#cut(this.#planFramesFor(view, built, Array.from({ length: built.length }, (_unused, at) => at), usable));
        if (frames.length > 1) for (const frame of frames) frame.id = this.#client.nextRequestId();
      } else {
        frames = this.#extendFrames(view, frames, built, usable);
      }
    }
    if (frames.length > 1 && pinned) {
      throw refuseRequest(`requestId names one frame, and this batch of ${this.#ops.length} operations needs ${frames.length} frames on ${distinctPools(frames)} nodes (a frame carries at most ${BATCH_FRAME_OPS} operations and one node's), so each needs an id of its own. Send at most ${BATCH_FRAME_OPS} of one owner's operations per batch, or drop the requestId`);
    }
    const planned = frames as BatchFrame[];
    this.#frames = planned;
    this.#planned = this.#ops.length;
    if (planned.length > 1) return built;
    if (call?.requestId !== undefined) {
      this.#id = call.requestId;
      this.#pinned = true;
    }
    if (this.#id === undefined) this.#id = this.#client.nextRequestId();
    (planned[0] as BatchFrame).id = this.#id;
    return built;
  }

  /** Builds every queued operation under its bucket's header. */
  async #buildAll(budget: CallBudget): Promise<RingWrite[]> {
    const built: RingWrite[] = [];
    for (const [place, queued] of this.#ops.entries()) {
      let request: RingKeyedRequest;
      try {
        request = await this.#buildOne(queued.bucket, queued.build, budget, false);
      } catch (error) {
        throw new Error(`building operation ${place} of the batch for ${queued.bucket.where}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
      if (request.write === undefined) throw refuseRequest(`a batch carries writes only, and operation ${place} of it is a read of ${queued.bucket.where}`);
      built.push(request.write);
    }
    return built;
  }

  /**
   * Groups the operations at `places` by the node that owns their slot, the rules a lone keyed write and a
   * get-many use: the first usable member of the slot's copy set, else the dialled node. With no view, or no
   * operation, it is one frame to the dialled node. `usable` is asked once per member for the whole plan.
   */
  #planFramesFor(view: RingView | undefined, built: readonly RingWrite[], places: number[], usable: (member: string) => boolean): BatchFrame[] {
    const client = this.#client;
    if (view === undefined || places.length === 0) return [{ pool: client.homePool, ops: places, id: new Uint8Array(0) }];
    const factors = new Map(view.topology.databases.map((database) => [database.name, database.rf]));
    const asked = new Map<string, boolean>();
    const steady = (member: string): boolean => {
      const held = asked.get(member);
      if (held !== undefined) return held;
      const answer = usable(member);
      asked.set(member, answer);
      return answer;
    };
    const keys: PlanKey[] = places.map((place, position) => {
      const encodedId = (built[place] as RingWrite).encodedId;
      const bucket = (this.#ops[place] as QueuedOperation).bucket;
      return {
        index: position,
        local: false,
        copies: encodedId.length === 0 ? [] : copiesOf(view, factors.get(bucket.database), ringSlot(bucket.database, bucket.name, encodedId)),
      };
    });
    const plan = planFrames(keys, 1, steady, memberIds(view));
    const frames = plan.frames.map((planned: PlanFrame): BatchFrame => ({
      pool: planned.member === '' ? client.homePool : (view.pools.get(planned.member) as MemberPool),
      ops: planned.keys.map((position) => places[position] as number),
      id: new Uint8Array(0),
    }));
    if (plan.unreachable.length > 0) {
      // No node can be used: the dialled node's own error is the honest answer.
      frames.push({ pool: client.homePool, ops: plan.unreachable.map((position) => places[position] as number), id: new Uint8Array(0) });
    }
    return frames;
  }

  /** Cuts each frame of more than 255 operations into frames of at most that many, in queue order. */
  #cut(frames: readonly BatchFrame[]): BatchFrame[] {
    const cut: BatchFrame[] = [];
    for (const frame of frames) {
      for (let start = 0; start < frame.ops.length || start === 0; start += BATCH_FRAME_OPS) {
        cut.push({ pool: frame.pool, ops: frame.ops.slice(start, start + BATCH_FRAME_OPS), id: new Uint8Array(0) });
      }
    }
    return cut;
  }

  /**
   * Adds the operations queued since the plan to a copy of its frames. A new operation joins the last frame
   * of its owner while that frame has room, and only if no later frame holds an older operation on its
   * document; otherwise it starts a frame of its own under a fresh id.
   */
  #extendFrames(view: RingView | undefined, held: readonly BatchFrame[], built: readonly RingWrite[], usable: (member: string) => boolean): BatchFrame[] {
    const frames: BatchFrame[] = held.map((frame) => ({ pool: frame.pool, ops: [...frame.ops], id: frame.id }));
    const lastOf = new Map<MemberPool, number>();
    const holder = new Map<string, number>();
    frames.forEach((frame, place) => {
      lastOf.set(frame.pool, place);
      for (const op of frame.ops) {
        const doc = (this.#ops[op] as QueuedOperation).doc;
        if (doc !== '') holder.set(doc, place);
      }
    });
    const added = this.#planFramesFor(view, built, Array.from({ length: built.length - this.#planned }, (_unused, at) => this.#planned + at), usable);
    for (const frame of added) {
      for (const op of frame.ops) {
        const doc = (this.#ops[op] as QueuedOperation).doc;
        let place = lastOf.get(frame.pool);
        const later = holder.get(doc);
        if (place === undefined || (frames[place] as BatchFrame).ops.length >= BATCH_FRAME_OPS || (doc !== '' && later !== undefined && later > place)) {
          place = frames.length;
          frames.push({ pool: frame.pool, ops: [], id: this.#client.nextRequestId() });
          lastOf.set(frame.pool, place);
        }
        (frames[place] as BatchFrame).ops.push(op);
        if (doc !== '') holder.set(doc, place);
      }
    }
    return frames;
  }

  /**
   * Sends the batch's one frame and returns its answers. A failure is thrown as it came: there is no other
   * frame whose answers could be returned with it.
   */
  async #sendLone(budget: CallBudget, deadlineMs: number, built: RingWrite[] | undefined): Promise<RingBatchResult> {
    const frame = (this.#frames as BatchFrame[])[0] as BatchFrame;
    const { answers, outcome } = await this.#runFrame(frame, budget, deadlineMs, built);
    return { outcome: outcome as 'ok' | 'partial', answers };
  }

  /**
   * Sends the frames together, at most 16 at once, each after the earlier frames that hold a document it
   * holds, and puts each answer where its operation was queued. A frame that failed does not stop the
   * others: their writes are being applied, and the caller learns which ones were.
   */
  async #sendSplit(budget: CallBudget, deadlineMs: number, built: RingWrite[] | undefined): Promise<RingBatchResult> {
    const frames = this.#frames as BatchFrame[];
    const result: RingBatchResult = { outcome: 'ok', answers: Array.from({ length: this.#ops.length }, () => ({ write: writeResultOf({}), elements: [], found: false, lease: new Uint8Array(LEASE_BYTES) })) };
    const failures: (Error | undefined)[] = new Array<Error | undefined>(frames.length);
    const waits = this.#frameOrder(frames);
    const finished: Promise<void>[] = [];
    const settle: (() => void)[] = [];
    for (let place = 0; place < frames.length; place += 1) {
      finished.push(new Promise<void>((resolve) => settle.push(resolve)));
    }
    let next = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const place = next;
        next += 1;
        if (place >= frames.length) return;
        const frame = frames[place] as BatchFrame;
        // A frame waits only for earlier frames, which were taken before it, so the wait cannot be a cycle.
        for (const earlier of waits[place] as number[]) await finished[earlier];
        const held = (waits[place] as number[]).find((earlier) => failures[earlier] !== undefined && failures[earlier] !== PARTIAL_FRAME);
        if (held !== undefined) {
          const error = notSent(new ConnectionError({ message: `not sent: an earlier frame of this batch holding the same document failed. Send again to retry them in order`, operation: 'batch', target: frame.pool.address }));
          failures[place] = error;
          for (const op of frame.ops) result.answers[op] = failedAnswer(error);
          (settle[place] as () => void)();
          continue;
        }
        try {
          const { answers, outcome } = await this.#runFrame(frame, budget, deadlineMs, built);
          answers.forEach((answer, position) => {
            result.answers[frame.ops[position] as number] = answer;
          });
          if (outcome !== 'ok') failures[place] = PARTIAL_FRAME;
        } catch (error) {
          const failure = error instanceof Error ? error : new Error(String(error));
          failures[place] = failure;
          for (const op of frame.ops) result.answers[op] = failedAnswer(failure);
        }
        (settle[place] as () => void)();
      }
    };
    await Promise.all(Array.from({ length: Math.min(FRAMES_IN_FLIGHT, frames.length) }, worker));
    const failed = failures.filter((failure): failure is Error => failure !== undefined && failure !== PARTIAL_FRAME);
    if (failures.some((failure) => failure !== undefined)) result.outcome = 'partial';
    if (failed.length === 0) return result;
    // A frame that was written and not answered (its connection ended, or its answer did not come in
    // time) may have been applied, so the failure of the batch says so; a failure that says nothing
    // would read as safe to send again.
    const lost = failed.some((failure) => writeOutcomeOf(failure) === 'unknown');
    throw Object.assign(
      new AggregateError(failed, `${failed.length} of the ${frames.length} frames of the batch failed, and their operations carry the failure in error`),
      { result, ...(lost ? { writeOutcome: 'unknown' as const } : {}) },
    );
  }

  /**
   * The earlier frames each frame must wait for: those that hold a document it holds. Operations on one
   * document apply in queue order, which two frames in flight together would not keep.
   */
  #frameOrder(frames: readonly BatchFrame[]): number[][] {
    const last = new Map<string, number>();
    const waits: number[][] = frames.map(() => []);
    frames.forEach((frame, place) => {
      for (const op of frame.ops) {
        const doc = (this.#ops[op] as QueuedOperation).doc;
        if (doc === '') continue;
        const earlier = last.get(doc);
        if (earlier !== undefined && earlier !== place && !(waits[place] as number[]).includes(earlier)) (waits[place] as number[]).push(earlier);
        last.set(doc, place);
      }
    });
    return waits;
  }

  /**
   * Sends one frame and returns its answers in frame order and the server's outcome for it. A frame the node
   * refuses whole with UNAVAILABLE not_applied is sent again as the same bytes under the same id, with the
   * backoff of a lone write, until the call's deadline. Answers that say the bucket's header moved are
   * answered by describing it again and sending the frame once more under its id.
   */
  async #runFrame(frame: BatchFrame, budget: CallBudget, deadlineMs: number, built: RingWrite[] | undefined): Promise<{ answers: RingBatchAnswer[]; outcome: string }> {
    const client = this.#client;
    let body = await this.#encodeFrame(frame, budget, deadlineMs, built, false);
    let first: RingBatchAnswer[] | undefined;
    let resentView = false;
    // One trail per operation across every send of this frame, and one for a refusal of the whole frame.
    const trail = frame.ops.map(() => new OutcomeTrail());
    const frameTrail = new OutcomeTrail();
    let resends = 0;
    for (;;) {
      let answers: RingBatchAnswer[];
      let outcome: string;
      let moved: boolean;
      try {
        ({ answers, outcome, moved } = await this.#exchange(frame, body, budget));
      } catch (error) {
        if (staleView(error)) {
          client.wakeRefresh();
          if (!resentView && !client.noResend) {
            resentView = true;
            continue;
          }
        }
        const refusal = unavailableRefusal(error);
        if (refusal !== undefined && refusal.writeOutcome === 'not_applied' && !client.noResend) {
          frameTrail.noteAnswered(error);
          if (await client.waitForResend(budget, resends)) {
            resends += 1;
            continue;
          }
        }
        const failure = this.#settleFrameFailure(error, frame, frameTrail, trail);
        if (first === undefined) throw failure;
        return { answers: keepFirstAnswers(first, failure), outcome: 'partial' };
      }
      noteAnswers(trail, answers);
      const repeated = onlyNotApplied(answers);
      if (repeated !== undefined && !moved && !client.noResend && await client.waitForResend(budget, resends)) {
        resends += 1;
        continue;
      }
      settleAnswers(answers, trail);
      if (!moved || first !== undefined || client.noResend) return { answers, outcome };
      first = answers;
      try {
        body = await this.#encodeFrame(frame, budget, deadlineMs, undefined, true);
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        return { answers: keepFirstAnswers(first, failure), outcome: 'partial' };
      }
    }
  }

  /** Sends one encoded frame to its node and decodes its answers; `moved` says some answer is a refusal a fresh header can fix. */
  async #exchange(frame: BatchFrame, body: Uint8Array, budget: CallBudget): Promise<{ answers: RingBatchAnswer[]; outcome: string; moved: boolean }> {
    const payload = await this.#client.callAt(frame.pool, OPCODE.OpRingBatch, body, frame.id, 'batch', budget, true);
    const reply = decodeRingReply(payload);
    const decoded = decodeRingAnswers(reply);
    if (decoded.length !== frame.ops.length) {
      throw new ProtocolError({
        message: `the server answered a batch of ${frame.ops.length} operations with ${decoded.length} answers. Check that the server is a hoarddb server of this version`,
        operation: 'batch', target: frame.pool.address, requestId: requestIdHex(frame.id),
      });
    }
    let moved = false;
    const answers = decoded.map((answer, position): RingBatchAnswer => {
      if ('error' in answer) {
        const init = {
          message: answer.error.message, ringCode: answer.error.code, operation: 'batch', target: frame.pool.address,
          requestId: requestIdHex(frame.id),
          ...(answer.error.detail === undefined ? {} : { detail: answer.error.detail }),
          ...(answer.error.writeOutcome === undefined ? {} : { writeOutcome: answer.error.writeOutcome }),
        };
        const refusal = ringErrorOf(init);
        if (staleHeader(refusal)) {
          moved = true;
          // Send will not describe and send again, so the next call must.
          if (this.#client.noResend) this.#client.forgetHeader((this.#ops[frame.ops[position] as number] as QueuedOperation).bucket.database, (this.#ops[frame.ops[position] as number] as QueuedOperation).bucket.name);
        }
        return failedAnswer(refusal);
      }
      const lone = answer.reply;
      return { write: writeResultOf(lone), elements: lone.elements ?? [], found: lone.found === true, lease: leaseOf(lone.lease) };
    });
    return { answers, outcome: reply.outcome ?? 'ok', moved };
  }

  /** The frame's operations, built again under a fresh header when `refresh` is set, encoded as one RING_BATCH payload. */
  async #encodeFrame(frame: BatchFrame, budget: CallBudget, deadlineMs: number, built: RingWrite[] | undefined, refresh: boolean): Promise<Uint8Array> {
    const ops: RingWrite[] = [];
    const described = new Set<RingBucket>();
    for (const place of frame.ops) {
      if (built !== undefined) {
        ops.push(built[place] as RingWrite);
        continue;
      }
      const queued = this.#ops[place] as QueuedOperation;
      const again = refresh && !described.has(queued.bucket);
      described.add(queued.bucket);
      const request = await this.#buildOne(queued.bucket, queued.build, budget, again);
      ops.push(request.write as RingWrite);
    }
    return encodeRingBatch({ prologue: { epoch: 0, stateSeq: 0, deadlineMs }, ops });
  }

  /**
   * The failure of a frame the server refused whole, or whose answers could not be had, after its sends: a
   * refusal that is not UNAVAILABLE comes back as it is; an UNAVAILABLE comes back by what every send said.
   */
  #settleFrameFailure(error: unknown, frame: BatchFrame, frameTrail: OutcomeTrail, trail: readonly OutcomeTrail[]): Error {
    const failure = error instanceof Error ? error : new Error(String(error));
    const refusal = unavailableRefusal(failure);
    if (refusal === undefined || declaredUnknownOutcome(failure)) return failure;
    frameTrail.noteAnswered(failure);
    for (const seen of trail) if (seen.word !== undefined) frameTrail.note(seen.word);
    // Only a frame every send of which said nothing was written comes back as the refusal.
    if (frameTrail.word === 'not_applied') return failure;
    return new UnknownOutcomeError(failure, frame.id);
  }
}

/** The number of nodes the frames go to. */
function distinctPools(frames: readonly BatchFrame[]): number {
  return new Set(frames.map((frame) => frame.pool)).size;
}

function unavailableRefusal(error: unknown): RingError | undefined {
  const refusal = refusalOf(error);
  return refusal?.code === 'UNAVAILABLE' ? refusal : undefined;
}

/** The claim of a success reply's write_outcome, as a word of an error frame. */
function wordOfReply(outcome: string | undefined): 'applied' | 'not_applied' | 'unknown' {
  if (outcome === 'applied' || outcome === 'applied_degraded') return 'applied';
  if (outcome === 'not_applied') return 'not_applied';
  return 'unknown';
}

/** Adds the word of each operation's answer in one send to its trail. */
function noteAnswers(trail: readonly OutcomeTrail[], answers: readonly RingBatchAnswer[]): void {
  answers.forEach((answer, position) => {
    if (answer.error !== undefined) {
      const refusal = refusalOf(answer.error);
      if (refusal?.code === 'UNAVAILABLE') (trail[position] as OutcomeTrail).note(refusal.writeOutcome ?? 'unknown');
      return;
    }
    (trail[position] as OutcomeTrail).note(wordOfReply(answer.write.outcome));
  });
}

/**
 * The first UNAVAILABLE refusal of a frame's answers when every UNAVAILABLE says not_applied: the case in
 * which the whole frame is sent again. Undefined when no operation was refused UNAVAILABLE, and when any
 * UNAVAILABLE says applied, unknown or nothing.
 */
function onlyNotApplied(answers: readonly RingBatchAnswer[]): RingError | undefined {
  let first: RingError | undefined;
  for (const answer of answers) {
    const refusal = unavailableRefusal(answer.error);
    if (refusal === undefined) continue;
    if (refusal.writeOutcome !== 'not_applied') return undefined;
    if (first === undefined) first = refusal;
  }
  return first;
}

/** Writes, on each UNAVAILABLE refusal among the answers, the least certain word of every send of its operation. */
function settleAnswers(answers: RingBatchAnswer[], trail: readonly OutcomeTrail[]): void {
  answers.forEach((answer, position) => {
    const refusal = unavailableRefusal(answer.error);
    if (refusal === undefined || refusal.writeOutcome === undefined) return;
    const word = (trail[position] as OutcomeTrail).word;
    if (word !== undefined) answer.error = withWriteOutcome(refusal, word);
  });
}

/**
 * The answers of a first exchange with the failure of the second written on the operations that were refused
 * for a stale header and so were sent again.
 */
function keepFirstAnswers(first: readonly RingBatchAnswer[], failure: Error): RingBatchAnswer[] {
  return first.map((answer): RingBatchAnswer => {
    const refusal = refusalOf(answer.error);
    if (refusal === undefined) return answer;
    if (staleHeader(refusal)) return { ...answer, error: failure };
    if (refusal.code === 'UNAVAILABLE' && refusal.writeOutcome !== undefined) return { ...answer, error: withWriteOutcome(refusal, 'unknown') };
    return answer;
  });
}
