/**
 * One transport's view of the server state stream: the state the stream
 * stage (`infra/transport/stateFeed.ts`) sequences for the HTTP and Tauri
 * transports, so both treat it the same way.
 *
 * The stream is a full state followed by deltas, each against the previous
 * emission and numbered by `seq`. Every payload is decoded here, at the
 * boundary; a payload that fails its decode is a `ProtocolError`, logged and
 * handled exactly like a dropped delta — the stream is no longer trusted and
 * the transport refetches a full state (`Resync`), never applies a guess.
 */

import { Either } from 'effect';
import type { ServerDelta, ServerState } from '../../domain/wire';
import type { TransportEvent } from './events';
import {
  adoptInitialState,
  applyDelta,
  handleStateUpdate,
  isDeltaSeqGap,
} from '../../domain/deltaProtocol';
import { decodeServerStateOrThrow, decodeStateUpdate, logProtocolError } from './wireDecode';

/** What a `state-update` payload means for the transport. */
export type SequenceStep =
  /** The new state, as the event that publishes it; `seq` is the delta's (null for a full state). */
  | Extract<TransportEvent, { _tag: 'State' }>
  /** The stream lost its sequence (a gap or an undecodable payload): refetch a full state. */
  | { readonly _tag: 'Resync' }
  /** No state to publish yet (a delta held before its snapshot). */
  | { readonly _tag: 'Ignore' };

const RESYNC: SequenceStep = { _tag: 'Resync' };
const IGNORE: SequenceStep = { _tag: 'Ignore' };

/** Where a sequenced stream stands (see `StateSequencer.position`). */
export interface StreamPosition {
  readonly seq: number | null;
  readonly diverged: boolean;
}

export class StateSequencer {
  private state: ServerState | null = null;
  private sawActivePane = false;
  private resets = 0;
  /**
   * The seq the next delta must follow: the last applied delta's, or the
   * number of the full state or adopted answer the stream is synced at. Null
   * when the sync point carried no number, so the next delta starts the count.
   */
  private lastDeltaSeq: number | null = null;
  /**
   * The stream has delivered a full state and no sequence gap since, so it is
   * the client's state (see `adoptInitialState`).
   */
  private synced = false;
  /** Retain new-stream deltas until the first snapshot answer after reconnect. */
  private awaitingReopenSnapshot = false;
  /** Retry a failed baseline read until its replacement and held deltas agree. */
  private baselineRetry = false;
  /**
   * The stream lost its sequence and no full state or adopted answer has
   * replaced the state since: a delta now would apply to the wrong state.
   */
  private diverged = false;
  /**
   * Deltas that crossed an initial snapshot, reconnect answer or gap refetch,
   * in stream order. The deltas above the answer's number apply on top of it,
   * so the stream catches up at once. A hole among them is a gap like any
   * other. Bounded, the newest kept: a snapshot that hangs under
   * heavy output must not grow the client for as long as it hangs, and an
   * answer older than the oldest held delta costs the one refetch it did
   * before deltas were held at all.
   */
  private held: ServerDelta[] = [];
  private static readonly MAX_HELD = 256;

  receive(raw: unknown): SequenceStep {
    const decoded = decodeStateUpdate(raw);
    if (Either.isLeft(decoded)) {
      logProtocolError(decoded.left);
      return this.lose();
    }
    const update = decoded.right;
    let seq: number | null = null;
    if (update.type === 'delta') {
      // The stream can take a different path from the first snapshot answer.
      // Keep its deltas even if we don't have a base to paint them on yet.
      if (!this.state && !this.diverged) {
        this.hold(update.delta);
        return IGNORE;
      }
      // Still diverged: hold the delta for the answer, and ask again, since
      // the refetch may have failed.
      if (this.diverged || isDeltaSeqGap(this.lastDeltaSeq, update.delta)) {
        this.hold(update.delta);
        return this.lose();
      }
      // A contiguous replay on reopen is usable immediately. Keep it so an
      // answer sampled before it can still be brought up to the same seq.
      if (this.awaitingReopenSnapshot) this.hold(update.delta);
      seq = update.delta.seq;
      this.lastDeltaSeq = seq;
    } else {
      // A full state is a fresh sync point, numbered when the stream numbers
      // it, so the delta right after it is checked like any other.
      this.lastDeltaSeq = update.state.seq ?? null;
      this.synced = true;
      this.diverged = false;
      this.awaitingReopenSnapshot = false;
      this.baselineRetry = false;
      this.held = [];
    }
    const next = handleStateUpdate(update, this.state);
    if (!next) return IGNORE;
    return { _tag: 'State', state: this.remember(next), seq };
  }

  /**
   * Where the stream stands: the number of the last delta applied (or of the
   * sync point, or null before the stream numbered anything), and whether
   * the sequence was lost. With the store holding the state at that number,
   * the client has nothing of the stream's left to apply — half of what
   * `AppProvider` means by settled.
   */
  position(): StreamPosition {
    return { seq: this.lastDeltaSeq, diverged: this.diverged };
  }

  /**
   * The state carrying the number it is at. A merged state spreads the one
   * before it, so without this a delta's result would still say the sync
   * point's number, and nothing downstream could tell whether it had applied
   * the stream's latest.
   */
  private remember(state: ServerState): ServerState {
    this.sawActivePane ||= state.panes.some((pane) => pane.tmux_id === state.active_pane_id);
    this.state = this.lastDeltaSeq === null ? state : { ...state, seq: this.lastDeltaSeq };
    return this.state;
  }

  /** Seen a usable pane in this session, even if its last update removed it. */
  hasSeenActivePane(): boolean {
    return this.sawActivePane;
  }

  /** The selected session's generation; reconnecting to it keeps the generation. */
  get generation(): number {
    return this.resets;
  }

  /**
   * Take a raw `get_initial_state` answer: decoded (throws its
   * `ProtocolError` when it does not match), then adopted or merged per
   * `adoptInitialState`. Returns the client's state.
   */
  adopt(raw: unknown): ServerState {
    const answer = decodeServerStateOrThrow(raw);
    const synced =
      this.synced ||
      (!this.awaitingReopenSnapshot &&
        !this.diverged &&
        this.lastDeltaSeq !== null &&
        answer.seq !== undefined &&
        answer.seq <= this.lastDeltaSeq);
    let state = adoptInitialState(answer, this.state, synced);
    this.diverged = false;
    this.awaitingReopenSnapshot = false;
    // A synced stream carries on from its own sequence; an adopted answer
    // starts one at the answer's own number, and the deltas the stream
    // delivered above that number while the answer was on its way apply on
    // top of it. A delta lost between the two is a gap, not something
    // applied over.
    if (!synced) {
      this.lastDeltaSeq = answer.seq ?? null;
      state = this.applyHeld(state);
    }
    if (!this.diverged) this.baselineRetry = false;
    return this.remember(state);
  }

  /**
   * The state as of now, to publish once a refetched answer has been adopted.
   * Deltas that queued up behind the refetch have applied on top of the
   * answer by then, so the answer itself would be older than what was shown.
   * A `Resync` when the deltas held during the refetch had a hole: the
   * answer is adopted, but the stream is not caught up.
   */
  current(): SequenceStep {
    if (this.diverged) return RESYNC;
    return this.state ? { _tag: 'State', state: this.state, seq: null } : IGNORE;
  }

  /** A failed startup/reopen read still needs a baseline, even on a quiet stream. */
  snapshotFailed(): boolean {
    if (!this.state || this.awaitingReopenSnapshot) {
      this.baselineRetry = true;
      this.lose();
    }
    return this.diverged;
  }

  needsBaselineRetry(): boolean {
    return this.baselineRetry;
  }

  /** A new connection opened: its answer can start a different sequence. */
  reopen(): void {
    this.synced = false;
    this.awaitingReopenSnapshot = true;
    this.baselineRetry = false;
    this.held = [];
  }

  /** Forget everything (disconnect, session switch). */
  reset(): void {
    this.resets += 1;
    this.state = null;
    this.sawActivePane = false;
    this.lastDeltaSeq = null;
    this.synced = false;
    this.awaitingReopenSnapshot = false;
    this.baselineRetry = false;
    this.diverged = false;
    this.held = [];
  }

  private hold(delta: ServerDelta): void {
    this.held.push(delta);
    if (this.held.length > StateSequencer.MAX_HELD) this.held.shift();
  }

  /**
   * Apply the held deltas above the sync point's number, in order, and keep
   * holding from the first hole. An unnumbered sync point cannot place them:
   * the next live delta starts the count, and they are dropped.
   */
  private applyHeld(state: ServerState): ServerState {
    const held = this.held;
    this.held = [];
    if (this.lastDeltaSeq === null) return state;
    for (const [i, delta] of held.entries()) {
      if (delta.seq <= this.lastDeltaSeq) continue;
      if (delta.seq !== this.lastDeltaSeq + 1) {
        this.held = held.slice(i);
        this.lose();
        return state;
      }
      state = applyDelta(state, delta);
      this.lastDeltaSeq = delta.seq;
    }
    return state;
  }

  private lose(): SequenceStep {
    this.lastDeltaSeq = null;
    this.synced = false;
    this.diverged = true;
    return RESYNC;
  }
}
