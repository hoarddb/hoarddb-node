// SPDX-License-Identifier: Apache-2.0
//
// The one background loop of a client that holds a view, on one interval. Every redialEveryMs it dials the
// members the client cannot reach, so a node that came back is used again without a call having to fail on
// it first. Every pollEveryMs it asks whether the view changed, and it asks at once when a refusal said the
// view is old (wake), though never more often than once per redial period: a cluster that is moving slots
// answers many requests that way in the same second. The Go driver's ring/watch.go is the reference.
//
// The timer is unref'd, and that is the rule for every timer here: the Go driver's background goroutine
// does not keep a program alive, so this does not keep a process alive; a call that waits for a redial is a
// call the program is waiting on, so that timer (pool.ts) is referenced. stop() clears the timer, it does not
// only unref it.

import { NotOwnerError, StaleEpochError } from './errors.js';

/** How often a member this client marked dead or capped is dialled, to learn that it is back. */
export const DEAD_REDIAL_EVERY_MS = 5000;
/** How often the background asks whether the view changed. */
export const TOPOLOGY_POLL_EVERY_MS = 120_000;
/** A timer can fire a millisecond before `Date.now()` says the period is over; a tick that early still counts. */
const TICK_SLACK_MS = 2;

/**
 * Whether `error` says the view the request was routed with is old: the node is not the owner, or the
 * cluster's epoch moved. A lapsed lease also asks for a fetch, from the retry loop (client.ts), because the
 * cluster is electing an owner and the view may be about to change.
 */
export function staleView(error: unknown): boolean {
  return error instanceof NotOwnerError || error instanceof StaleEpochError;
}

export interface BackgroundOptions {
  redialEveryMs: number;
  pollEveryMs: number;
  /** Dials the members this client cannot reach. It must not reject: it owns its errors, and a failed round is tried again on the next tick. */
  redial: () => Promise<void>;
  /** Asks whether the view changed. It must not reject, for the same reason. */
  poll: () => Promise<void>;
}

export class Background {
  readonly #options: BackgroundOptions;
  #timer: NodeJS.Timeout | undefined;
  #started = false;
  #stopped = false;
  #running: Promise<void> | undefined;
  #again = false;
  #lastRedial = 0;
  #lastPoll = 0;
  #lastRefresh = Number.NEGATIVE_INFINITY; // so the first refusal that asks for a refresh gets one at once
  #refreshWaiting = false;

  constructor(options: BackgroundOptions) {
    this.#options = options;
  }

  /** Whether the background was ever started: a client that never holds a view never starts one. */
  get started(): boolean {
    return this.#started;
  }

  /** Whether the timer is referenced; undefined when there is no timer (not started, or stopped). */
  get timerHasRef(): boolean | undefined {
    return this.#timer?.hasRef();
  }

  /** Starts the loop. Starting twice is starting once. */
  start(): void {
    if (this.#started) return;
    this.#started = true;
    this.#lastRedial = Date.now();
    this.#lastPoll = this.#lastRedial;
    this.#timer = setInterval(() => this.#run(), Math.min(this.#options.redialEveryMs, this.#options.pollEveryMs));
    this.#timer.unref();
  }

  /** Asks the loop to fetch the view now. It never blocks: one request waiting is enough, and a client with no loop has nobody listening. */
  wake(): void {
    if (!this.#started || this.#stopped) return;
    this.#refreshWaiting = true;
    this.#run();
  }

  /** Ends the loop for good: the timer is cleared, and a round in progress is the last. Safe to call twice. */
  stop(): void {
    this.#stopped = true;
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  /** One round at a time: a tick or a wake that comes while one runs makes one more round after it. */
  #run(): void {
    if (this.#stopped) return;
    if (this.#running !== undefined) {
      this.#again = true;
      return;
    }
    this.#running = this.#round().finally(() => {
      this.#running = undefined;
      if (this.#again) {
        this.#again = false;
        this.#run();
      }
    });
  }

  async #round(): Promise<void> {
    const { redialEveryMs, pollEveryMs } = this.#options;
    const now = Date.now();
    if (now - this.#lastRedial >= redialEveryMs - TICK_SLACK_MS) {
      this.#lastRedial = now;
      await this.#options.redial();
    }
    if (this.#stopped) return;
    const early = this.#refreshWaiting && now - this.#lastRefresh >= redialEveryMs - TICK_SLACK_MS;
    if (early || now - this.#lastPoll >= pollEveryMs - TICK_SLACK_MS) {
      if (early) {
        this.#refreshWaiting = false;
        this.#lastRefresh = now;
      }
      this.#lastPoll = now;
      await this.#options.poll();
    }
  }
}
