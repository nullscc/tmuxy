/**
 * The stream stage, behind a test Layer: a scripted driver that pushes raw
 * `state-update` payloads and answers `get_initial_state` when the test says,
 * under the real `makeSequencedTransport`. What a subscriber sees is what the
 * app sees.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect, Layer, ManagedRuntime, Scope, Stream } from 'effect';
import { EventHub } from '../../eventHub';
import { makeSequencedTransport } from '../stateFeed';
import { TmuxTransport, type TmuxTransportService } from '../TmuxTransport';
import { type DriverEvent, TransportEvent } from '../events';
import { StateSequencer } from '../stateSequencer';
import type { SequencedDriver } from '../driver';
import { bareCapabilities } from '../../../test/transport';

const state = (activePane = '%1', windows = ['@1']) => ({
  session_name: 'tmuxy',
  active_window_id: '@1',
  active_pane_id: activePane,
  panes: [],
  windows: windows.map((id, i) => ({
    id,
    index: i + 1,
    name: 'main',
    active: i === 0,
    window_type: 'tab',
  })),
  total_width: 80,
  total_height: 24,
});
const full = (activePane?: string) => ({ type: 'full', state: state(activePane) });
const delta = (seq: number, extra: Record<string, unknown> = {}) => ({
  type: 'delta',
  delta: { seq, ...extra },
});

/** A driver the test scripts: `push` a raw payload, `answer` the pending initial-state fetch. */
function scriptedDriver() {
  const events = new EventHub<DriverEvent>();
  const fetches: unknown[] = [];
  const pending: Array<{ resolve: (raw: unknown) => void; reject: (error: Error) => void }> = [];
  const driver: SequencedDriver = {
    ...bareCapabilities(),
    events,
    sequencer: new StateSequencer(),
    connect: async () => {},
    disconnect: () => {},
    switchSession: async () => {
      driver.sequencer.reset();
    },
    send: (call) => {
      if (call.cmd !== 'get_initial_state') return Promise.resolve(null);
      fetches.push(call.args);
      return new Promise((resolve, reject) => {
        pending.push({ resolve, reject });
      });
    },
  };
  return {
    driver,
    fetches,
    push: (payload: unknown) => events.emit({ _tag: 'StateReceived', payload }),
    emit: (event: TransportEvent) => events.emit(event),
    answer: (raw: unknown) => pending.shift()?.resolve(raw),
    fail: (error: Error) => pending.shift()?.reject(error),
  };
}

/** The test Layer over a scripted driver, and what its subscriber has seen. */
function openFeed(latestPerFrame = false) {
  const script = scriptedDriver();
  const layer = Layer.scoped(
    TmuxTransport,
    makeSequencedTransport(script.driver, { latestPerFrame }),
  );
  const runtime = ManagedRuntime.make(layer);
  const seen: TransportEvent[] = [];
  // Subscribed before the test pushes anything, consumed for the runtime's life.
  const subscribed = runtime.runPromise(
    Effect.gen(function* () {
      const events = yield* Scope.extend((yield* TmuxTransport).subscribe, yield* Scope.make());
      yield* Effect.forkDaemon(Stream.runForEach(events, (e) => Effect.sync(() => seen.push(e))));
    }),
  );
  const call = <A, E>(f: (t: TmuxTransportService) => Effect.Effect<A, E>) =>
    runtime.runPromise(Effect.flatMap(TmuxTransport, f));
  const states = () =>
    seen.flatMap((e) => (e._tag === 'State' ? [{ seq: e.seq, state: e.state }] : []));
  const last = () => states()[states().length - 1]?.state;
  return { ...script, runtime, seen, states, last, call, ready: subscribed };
}

describe('the state feed stage', () => {
  let errors: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => errors.mockRestore());

  it('publishes a full state then deltas in sequence, other events in their place', async () => {
    const feed = openFeed();
    await feed.ready;
    feed.push(full());
    feed.emit(TransportEvent.Log({ kind: 'info', message: 'between' }));
    feed.push(delta(1, { active_pane_id: '%2' }));
    feed.push(delta(2, { active_pane_id: '%3' }));

    await vi.waitFor(() => expect(feed.seen).toHaveLength(4));
    expect(feed.seen.map((e) => e._tag)).toEqual(['State', 'Log', 'State', 'State']);
    expect(feed.states().map((s) => [s.seq, s.state.active_pane_id])).toEqual([
      [null, '%1'],
      [1, '%2'],
      [2, '%3'],
    ]);
    await feed.runtime.dispose();
  });

  it('a gap refetches one full state at the last viewport and publishes it', async () => {
    const feed = openFeed();
    await feed.ready;
    // The viewport the client reported, which the refetch asks for again.
    void feed.call((t) => t.setClientSize({ cols: 120, rows: 40 }));
    feed.push(full());
    feed.push(delta(1));
    feed.push(delta(3));
    // Deltas while the refetch is out would apply to the wrong state: none is
    // published, and none asks for a second refetch.
    feed.push(delta(4, { active_pane_id: '%7' }));
    feed.push(delta(5));
    await vi.waitFor(() => expect(feed.fetches).toHaveLength(1));
    expect(feed.fetches[0]).toEqual({ cols: 120, rows: 40 });

    feed.answer(state('%1', ['@1', '@5']));
    await vi.waitFor(() => expect(feed.last()?.windows.map((w) => w.id)).toEqual(['@1', '@5']));
    expect(feed.states().map((s) => s.seq)).toEqual([null, 1, null]);
    expect(feed.states().some((s) => s.state.active_pane_id === '%7')).toBe(false);
    expect(feed.fetches).toHaveLength(1);
    await feed.runtime.dispose();
  });

  it('a payload that does not decode is a gap: logged, never published, refetched', async () => {
    const feed = openFeed();
    await feed.ready;
    void feed.call((t) => t.setClientSize({ cols: 80, rows: 24 }));
    feed.push(full());
    feed.push(delta(1, { active_pane_id: 'not-a-pane' }));
    await vi.waitFor(() => expect(feed.fetches).toHaveLength(1));
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('state-update'), expect.anything());

    feed.answer(state('%4'));
    await vi.waitFor(() => expect(feed.last()?.active_pane_id).toBe('%4'));
    expect(feed.states().some((s) => s.state.active_pane_id === 'not-a-pane')).toBe(false);
    await feed.runtime.dispose();
  });

  it('with no viewport reported yet, a gap waits for the next full state', async () => {
    const feed = openFeed();
    await feed.ready;
    feed.push(full());
    feed.push(delta(2));
    feed.push(full('%9'));
    await vi.waitFor(() => expect(feed.last()?.active_pane_id).toBe('%9'));
    expect(feed.fetches).toHaveLength(0);
    await feed.runtime.dispose();
  });

  it('a hole during the first snapshot refetches even if no more deltas arrive', async () => {
    const feed = openFeed();
    await feed.ready;
    const initial = feed.call((t) => t.fetchState({ cols: 120, rows: 40 }));
    await vi.waitFor(() => expect(feed.fetches).toHaveLength(1));

    // The first HTTP snapshot was captured at seq 5. Only the final delta
    // reaches this stream while the answer is pending. Let the subscriber
    // acknowledge the queue has processed it before delivering the answer.
    feed.push(delta(7, { active_pane_id: '%7' }));
    feed.emit(TransportEvent.Log({ kind: 'info', message: 'after the delta' }));
    await vi.waitFor(() => expect(feed.seen).toHaveLength(1));
    feed.answer({ ...state('%5'), seq: 5 });
    await initial;

    await vi.waitFor(() => expect(feed.fetches).toHaveLength(2));
    feed.answer({ ...state('%7'), seq: 7 });
    await vi.waitFor(() => expect(feed.last()?.active_pane_id).toBe('%7'));
    expect(feed.states().map(({ state: published }) => published.seq)).toEqual([7]);
    await feed.runtime.dispose();
  });

  it('recovers the last row of a warm stream after its first snapshot POSTs fail', async () => {
    const feed = openFeed();
    await feed.ready;
    try {
      const fetchState = (t: TmuxTransportService) =>
        Effect.either(t.fetchState({ cols: 120, rows: 40 }));
      const first = feed.call(fetchState);
      const second = feed.call(fetchState);
      await vi.waitFor(() => expect(feed.fetches).toHaveLength(2));
      feed.push(delta(6, { active_pane_id: '%6' }));
      feed.fail(new Error('HTTP 502'));
      expect((await first)._tag).toBe('Left');
      expect(feed.fetches).toHaveLength(2);
      feed.fail(new Error('HTTP 502'));
      expect((await second)._tag).toBe('Left');

      // The SSE stays open, but the terminal stops writing. The recovery
      // still has to publish the held delta above the late snapshot.
      await vi.waitFor(() => expect(feed.fetches).toHaveLength(3));
      feed.fail(new Error('HTTP 502'));
      await vi.waitFor(() => expect(feed.fetches).toHaveLength(4));
      feed.answer({ ...state('%5'), seq: 5 });

      await vi.waitFor(() => expect(feed.last()?.active_pane_id).toBe('%6'));
      expect(feed.states().map(({ state: published }) => published.seq)).toEqual([6]);
      expect(feed.fetches).toHaveLength(4);
    } finally {
      await feed.runtime.dispose();
    }
  });

  it('keeps an established stream live when a redundant snapshot fails', async () => {
    const feed = openFeed();
    await feed.ready;
    try {
      const read = feed.call((t) => Effect.either(t.fetchState({ cols: 120, rows: 40 })));
      await vi.waitFor(() => expect(feed.fetches).toHaveLength(1));
      feed.push({ type: 'full', state: { ...state(), seq: 5 } });
      await vi.waitFor(() => expect(feed.last()?.seq).toBe(5));
      feed.fail(new Error('HTTP 502'));
      expect((await read)._tag).toBe('Left');
      feed.push(delta(6, { active_pane_id: '%6' }));
      await vi.waitFor(() => expect(feed.last()?.active_pane_id).toBe('%6'));
      expect(feed.fetches).toHaveLength(1);
    } finally {
      await feed.runtime.dispose();
    }
  });

  it('does not let an old snapshot failure start a hidden fetch for the session just chosen', async () => {
    const feed = openFeed();
    await feed.ready;
    try {
      const a = feed.call((t) => Effect.either(t.fetchState({ cols: 120, rows: 40 })));
      await vi.waitFor(() => expect(feed.fetches).toHaveLength(1));
      await feed.call((t) => t.switchSession('other'));

      // The HTTP driver rejects a pending A response once its session changed.
      feed.fail(new Error('switching session'));
      expect((await a)._tag).toBe('Left');
      expect(feed.driver.sequencer.position().diverged).toBe(false);

      const b = feed.call((t) => t.fetchState({ cols: 120, rows: 40 }));
      await vi.waitFor(() => expect(feed.fetches).toHaveLength(2));
      feed.answer(state('%2'));
      expect((await b).active_pane_id).toBe('%2');
      expect(feed.fetches).toHaveLength(2);
    } finally {
      await feed.runtime.dispose();
    }
  });

  it('drops the old session held for paint even after the new session answers its initial state', async () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (paint: FrameRequestCallback) => frames.push(paint));
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    const feed = openFeed(true);
    await feed.ready;
    try {
      feed.push(full('%1'));
      await vi.waitFor(() => expect(frames).toHaveLength(1));
      await feed.call((t) => t.switchSession('other'));
      const b = feed.call((t) => t.fetchState({ cols: 120, rows: 40 }));
      await vi.waitFor(() => expect(feed.fetches).toHaveLength(1));
      feed.answer(state('%2'));
      expect((await b).active_pane_id).toBe('%2');

      frames.shift()?.(0);
      feed.emit(TransportEvent.Log({ kind: 'info', message: 'after paint' }));
      await vi.waitFor(() => expect(feed.seen.some((e) => e._tag === 'Log')).toBe(true));
      expect(feed.states()).toEqual([]);

      feed.push(full('%2'));
      await vi.waitFor(() => expect(frames).toHaveLength(1));
      frames.shift()?.(0);
      await vi.waitFor(() => expect(feed.last()?.active_pane_id).toBe('%2'));
    } finally {
      await feed.runtime.dispose();
      vi.unstubAllGlobals();
    }
  });

  it('can repair a gap for the chosen session while a read for the previous one is still pending', async () => {
    const feed = openFeed();
    await feed.ready;
    try {
      const previous = feed.call((t) => Effect.either(t.fetchState({ cols: 120, rows: 40 })));
      await vi.waitFor(() => expect(feed.fetches).toHaveLength(1));
      await feed.call((t) => t.switchSession('other'));
      feed.push({ type: 'full', state: { ...state('%5'), seq: 5 } });
      feed.push(delta(7, { active_pane_id: '%7' }));
      await vi.waitFor(() => expect(feed.fetches).toHaveLength(2));

      // Even an answer that arrives successfully cannot replace B with A.
      feed.answer({ ...state('%2'), seq: 2 });
      expect((await previous)._tag).toBe('Left');
      feed.answer({ ...state('%7'), seq: 7 });
      await vi.waitFor(() => expect(feed.last()?.active_pane_id).toBe('%7'));
      expect(feed.states().map(({ state: published }) => published.seq)).toEqual([5, 7]);
    } finally {
      await feed.runtime.dispose();
    }
  });
});
