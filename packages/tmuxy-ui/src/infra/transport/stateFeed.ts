/**
 * The stream stage shared by the HTTP and Tauri transports: raw
 * `state-update` payloads in, decoded and sequenced `State` events out.
 *
 * The server streams a full state then deltas, each against the previous
 * emission and numbered by `seq`. A delta that is missing, misordered or does
 * not decode would apply to the wrong state and silently diverge, so the
 * stage refetches a full state instead (`fetchState` at the last viewport
 * the client reported) — one refetch at a time — and, once the
 * sequencer has adopted it, publishes the sequencer's state in turn. Every
 * other event passes through in order.
 */

import {
  Chunk,
  Effect,
  FiberSet,
  Option,
  PubSub,
  Queue,
  Schedule,
  type Scope,
  Stream,
} from 'effect';
import type { ServerState } from '../../domain/wire';
import { formatAdapterError, type AdapterError } from './AdapterError';
import { latencyTracker } from '../latencyTracker';
import type { StateSequencer } from './stateSequencer';
import { tracer } from '../tracer';
import type { SequencedDriver } from './driver';
import { type DriverEvent, TransportEvent } from './events';
import {
  forwardDriverEvents,
  openEventPubSub,
  serviceOver,
  type TmuxTransportService,
} from './TmuxTransport';

/** A refetched full state has been adopted: publish the sequencer's state from here. */
const RESYNCED = { _tag: 'Resynced' } as const;

// Retry an unanswered snapshot on the already open stream. Hold the same
// permit across delays, so incoming deltas never turn an outage into a burst.
const SNAPSHOT_RETRY = Schedule.exponential('250 millis').pipe(
  Schedule.intersect(Schedule.recurs(3)),
);

interface SessionEvent<E> {
  readonly generation: number;
  readonly event: E;
}

/** Keep the originating session through every queue, including the paint queue. */
type FeedEvent = SessionEvent<DriverEvent | typeof RESYNCED>;
type PublishedEvent = SessionEvent<TransportEvent>;

/**
 * Sequence the raw states on `feed`. `resync` refetches a full state (already
 * adopted by `sequencer`), or None when it cannot yet. A delta that arrives
 * while the refetch is out is held by the sequencer, never published, and
 * starts no second refetch. Once the answer is adopted, a mark goes on the
 * back of `feed`: the state published there is the sequencer's at that point
 * — the answer, the held deltas above its number, and any delta queued ahead
 * of the mark — so the answer alone is never painted over something newer.
 * A hole among the held deltas leaves the sequencer diverged, and the mark
 * asks for the one more refetch that loss needs.
 */
const sequenceStateUpdates = (
  feed: Queue.Queue<FeedEvent>,
  sequencer: StateSequencer,
  resync: (generation: number) => Effect.Effect<Option.Option<ServerState>, AdapterError>,
): Effect.Effect<Stream.Stream<PublishedEvent>, never, Scope.Scope> =>
  Effect.gen(function* () {
    const fork = yield* FiberSet.makeRuntime<never>();
    let refetching: number | null = null;
    const refetch = (generation: number) => {
      if (refetching === generation) return;
      refetching = generation;
      const current = () => generation === sequencer.generation;
      fork(
        resync(generation).pipe(
          Effect.retry({
            schedule: SNAPSHOT_RETRY,
            while: (e) =>
              current() && e._tag === 'TransportError' && sequencer.needsBaselineRetry(),
          }),
          Effect.catchAll((e) =>
            Effect.gen(function* () {
              if (!current()) return Option.none();
              console.error('State snapshot recovery failed:', formatAdapterError(e));
              if (sequencer.needsBaselineRetry()) yield* Effect.sleep('1 second');
              return Option.none();
            }),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              if (refetching === generation) refetching = null;
            }),
          ),
          Effect.flatMap((answer) =>
            current() && Option.isSome(answer)
              ? Queue.offer(feed, { generation, event: RESYNCED })
              : Effect.void,
          ),
        ),
      );
    };
    const sequence = ({ generation, event }: FeedEvent): Option.Option<PublishedEvent> => {
      if (generation !== sequencer.generation) return Option.none();
      if (event._tag !== 'StateReceived' && event._tag !== 'Resynced')
        return Option.some({ generation, event });
      const step =
        event._tag === 'Resynced' ? sequencer.current() : sequencer.receive(event.payload);
      if (step._tag === 'State') return Option.some({ generation, event: step });
      if (step._tag === 'Resync') refetch(generation);
      return Option.none();
    };
    return Stream.fromQueue(feed).pipe(
      Stream.mapChunks((chunk) => Chunk.filterMap(chunk, sequence)),
    );
  });

/**
 * Coalesce states to one per display frame, the latest winning. During a
 * full-screen redraw (neovim, …) several partial states arrive within one
 * frame; painting only the last removes the visible "painting" effect. Other
 * events pass straight through.
 */
const latestStatePerFrame = (
  self: Stream.Stream<PublishedEvent>,
  sequencer: StateSequencer,
): Stream.Stream<PublishedEvent> =>
  Stream.asyncPush<PublishedEvent>(
    (emit) =>
      Effect.gen(function* () {
        let pending: PublishedEvent | null = null;
        let frame: number | null = null;
        const paint = (): void => {
          frame = null;
          const state = pending;
          pending = null;
          if (state) emit.single(state);
        };
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (frame !== null) cancelAnimationFrame(frame);
          }),
        );
        yield* self.pipe(
          Stream.runForEachChunk((chunk) =>
            Effect.sync(() => {
              for (const update of chunk) {
                if (update.generation !== sequencer.generation) continue;
                if (update.event._tag !== 'State') {
                  emit.single(update);
                  continue;
                }
                pending = update;
                frame ??= requestAnimationFrame(paint);
              }
            }),
          ),
          Effect.forkScoped,
        );
      }),
    { bufferSize: 'unbounded' },
  );

/** The paint-bound apply: closes the oldest input's round trip (Axis-B) and joins the trace. */
function recordApplied(event: TransportEvent): void {
  if (event._tag !== 'State') return;
  latencyTracker.recordUpdate();
  tracer.event({ layer: 'adapter', name: 'apply', seq: event.seq ?? undefined });
}

/**
 * The service over a driver that streams deltas: its events go through
 * `sequenceStateUpdates` (and, on the web, `latestStatePerFrame`) before they
 * are published, and a fetched full state is adopted by the same sequencer
 * so later deltas apply to it. A refetch asks for the viewport the client
 * last reported.
 */
export const makeSequencedTransport = (
  driver: SequencedDriver,
  options: { readonly latestPerFrame: boolean },
): Effect.Effect<TmuxTransportService, never, Scope.Scope> =>
  Effect.gen(function* () {
    const { sequencer } = driver;
    const feed = yield* Queue.unbounded<FeedEvent>();
    yield* forwardDriverEvents(driver, (event) => {
      feed.unsafeOffer({ generation: sequencer.generation, event });
    });
    const pubsub = yield* openEventPubSub;
    const { service, viewport } = serviceOver(driver, pubsub, {
      prepareAdoptState: () => {
        const generation = sequencer.generation;
        return (raw) => {
          if (generation !== sequencer.generation) throw new Error('switching session');
          return sequencer.adopt(raw);
        };
      },
      streamPosition: () => sequencer.position(),
    });

    let snapshots = { generation: sequencer.generation, pending: 0 };
    const resync = (generation: number) =>
      Effect.suspend(() => {
        const size = viewport();
        return generation !== sequencer.generation ||
          (snapshots.generation === generation && snapshots.pending > 0) ||
          !sequencer.position().diverged ||
          !size?.cols ||
          !size.rows
          ? Effect.succeedNone
          : Effect.asSome(service.fetchState(size));
      });

    const sequenced = yield* sequenceStateUpdates(feed, sequencer, resync);
    yield* (options.latestPerFrame ? latestStatePerFrame(sequenced, sequencer) : sequenced).pipe(
      Stream.filter(({ generation }) => generation === sequencer.generation),
      Stream.map(({ event }) => event),
      Stream.runForEachChunk((chunk) => {
        Chunk.forEach(chunk, recordApplied);
        return PubSub.publishAll(pubsub, chunk);
      }),
      Effect.forkScoped,
    );
    return {
      ...service,
      // A failed baseline read or held hole needs a refetch even if no more
      // deltas arrive. Let other outstanding startup reads finish first.
      fetchState: (size) =>
        Effect.suspend(() => {
          const generation = sequencer.generation;
          if (snapshots.generation !== generation) snapshots = { generation, pending: 0 };
          const reads = snapshots;
          reads.pending += 1;
          const current = () => generation === sequencer.generation;
          const mark = { generation, event: RESYNCED };
          return service.fetchState(size).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                reads.pending -= 1;
              }),
            ),
            Effect.tap(() =>
              current() && sequencer.position().diverged ? Queue.offer(feed, mark) : Effect.void,
            ),
            Effect.tapError(() =>
              current() && reads.pending === 0 && sequencer.snapshotFailed()
                ? Queue.offer(feed, mark)
                : Effect.void,
            ),
          );
        }),
    };
  });
