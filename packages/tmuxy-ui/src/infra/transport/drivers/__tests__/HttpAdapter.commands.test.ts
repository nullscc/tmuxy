import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Cause, Effect, Exit, ManagedRuntime, Option, Schedule, Stream } from 'effect';
import { HttpTransportLive } from '../../layers';
import { TmuxTransport, type TmuxTransportService } from '../../TmuxTransport';
import { makeSequencedTransport } from '../../stateFeed';
import { backendCall } from '../../../../domain/backendCalls';
import { wireSession } from '../../../../test/wire';
import { HttpAdapter } from '../HttpAdapter';
import { installMockEventSource, MockEventSource, openStreams, stream } from './mockEventSource';
import type { ServerState } from '../../../../domain/wire';

describe('HttpAdapter commands and recovery', () => {
  let restoreEventSource: () => void;

  beforeEach(() => {
    restoreEventSource = installMockEventSource();
  });

  afterEach(() => {
    restoreEventSource();
    vi.unstubAllGlobals();
  });

  it('reopens one stream after a drop without orphaning, and dedupes concurrent connect()', async () => {
    // Near-zero backoff so the supervised fiber reopens promptly under vitest.
    const adapter = new HttpAdapter({ reconnectSchedule: Schedule.spaced('1 millis') });
    const first = adapter.connect();
    (await stream(0)).emit('connection-info', { data: { connection_id: 1 } });
    await first;

    const es1 = MockEventSource.instances[0];
    es1.onerror?.(new Event('error'));
    expect(es1.closed).toBe(true);
    expect(adapter.isConnected()).toBe(false);

    // Callers during the reconnect window don't spawn rival streams — the fiber
    // owns reopening; they just wait for the next connected transition.
    const a = adapter.connect();
    const b = adapter.connect();

    const es2 = await stream(1);
    expect(openStreams().length).toBe(1);

    es2.emit('connection-info', { data: { connection_id: 2 } });
    await Promise.all([a, b]);
    expect(adapter.isConnected()).toBe(true);
    expect(openStreams().length).toBe(1);
    adapter.disconnect();
  });

  it('a tmux-error event reaches onError listeners and leaves the stream open', async () => {
    // The wire name matters: a server event named `error` also fires
    // EventSource.onerror, and every reported error would bounce the connection.
    const adapter = new HttpAdapter();
    const seen: string[] = [];
    adapter.events.subscribe((e) => {
      if (e._tag === 'Error') seen.push(e.message);
    });
    const p = adapter.connect();
    const es = await stream(0);
    es.emit('connection-info', { data: { connection_id: 1 } });
    await p;

    es.emit('tmux-error', { data: { message: "can't find window: @999" } });
    expect(seen).toEqual(["can't find window: @999"]);
    expect(adapter.isConnected()).toBe(true);
    expect(es.closed).toBe(false);
    expect(openStreams().length).toBe(1);
    adapter.disconnect();
  });

  it('a fatal first event rejects connect() instead of hanging', async () => {
    const adapter = new HttpAdapter();
    const p = adapter.connect();
    (await stream(0)).emit('fatal', { data: { message: 'tmux gone' } });
    await expect(p).rejects.toThrow('tmux gone');
    // A later connect() is refused (fatal), not wedged on the cached promise.
    await expect(adapter.connect()).rejects.toThrow(/fatal/i);
  });

  it('switchSession clears a prior fatal so the new session can connect', async () => {
    const adapter = new HttpAdapter();
    const p = adapter.connect();
    (await stream(0)).emit('fatal', { data: { message: 'dead session' } });
    await expect(p).rejects.toThrow('dead session');

    // A fatal that survived switchSession made connect() reject forever, so
    // recovering by switching to a live session needed a page reload.
    const switchP = adapter.switchSession('other');
    const newEs = await stream(1);
    expect(newEs.url).toContain('session=other');
    newEs.emit('connection-info', { data: { connection_id: 5 } });
    await switchP;
    expect(adapter.isConnected()).toBe(true);
    adapter.disconnect();
  });

  it('ignores a refusal still being read for the session it has left', async () => {
    const adapter = new HttpAdapter({ reconnectSchedule: Schedule.spaced('1 hours') });
    let resolveRefusal: (reason: string) => void = () => {};
    const refusal = new Promise<string>((resolve) => {
      resolveRefusal = resolve;
    });
    let markReading: (signal: AbortSignal | null | undefined) => void = () => {};
    const reading = new Promise<AbortSignal | null | undefined>((resolve) => {
      markReading = resolve;
    });
    const fatal: string[] = [];
    adapter.events.subscribe((e) => {
      if (e._tag === 'Fatal') fatal.push(e.message);
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, options: RequestInit) => ({
        status: 503,
        text: () => {
          markReading(options.signal);
          return refusal;
        },
      })),
    );

    const first = adapter.connect();
    const failedFirst = expect(first).rejects.toThrow('switching session');
    const old = await stream(0);
    old.onerror?.(new Event('error'));
    const oldSignal = await reading;

    const attaching = adapter.switchSession('other');
    const next = await stream(1);
    expect(next.url).toContain('session=other');
    next.emit('connection-info', { data: { connection_id: 5 } });
    await attaching;
    await failedFirst;
    old.emit('fatal', { data: { message: 'stale frame from the closed stream' } });
    // Let the old 503 body and its already pending promise continuations settle.
    resolveRefusal('the old session is busy');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(fatal).toEqual([]);
    expect(oldSignal?.aborted).toBe(true);
    expect(openStreams()).toEqual([next]);
    adapter.disconnect();
  });

  it('lets the explicit switch alone report success after its new stream has retried', async () => {
    const adapter = new HttpAdapter({ reconnectSchedule: Schedule.spaced('1 millis') });
    const reconnecting: boolean[] = [];
    adapter.events.subscribe((e) => {
      if (e._tag === 'Reconnection') reconnecting.push(e.reconnecting);
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ status: 502 }));
    try {
      const first = adapter.connect();
      (await stream(0)).emit('connection-info', { data: { connection_id: 1 } });
      await first;

      const attaching = adapter.switchSession('other');
      (await stream(1)).onerror?.(new Event('error'));
      const newStream = await stream(2);
      newStream.emit('connection-info', { data: { connection_id: 2 } });
      await attaching;
      expect(reconnecting).toEqual([]);

      // After the switch, an ordinary drop still reports its recovery.
      newStream.onerror?.(new Event('error'));
      (await stream(3)).emit('connection-info', { data: { connection_id: 3 } });
      expect(reconnecting).toEqual([true, false]);
    } finally {
      adapter.disconnect();
    }
  });

  it('drops both numbered calls queued for the old session instead of posting them to the new one', async () => {
    const adapter = new HttpAdapter({ reconnectSchedule: Schedule.spaced('1 hours') });
    const posts: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        posts.push(JSON.parse(String(init.body)).args.command);
        return { ok: true, json: () => Promise.resolve({ result: null }) };
      }),
    );
    const send = (command: string) =>
      adapter.send(backendCall('run_tmux_command', { command }), undefined, true);
    try {
      const first = adapter.connect();
      const old = await stream(0);
      old.emit('connection-info', { data: { connection_id: 1 } });
      await first;
      old.onerror?.(new Event('error'));
      const queued = Promise.allSettled([
        send('display-message old-first'),
        send('display-message old-second'),
      ]);
      // The first numbered turn is now waiting for A; the second waits on it.
      await Promise.resolve();

      const switching = adapter.switchSession('other');
      (await stream(1)).emit('connection-info', { data: { connection_id: 2 } });
      await switching;
      await send('display-message new');
      expect(posts).toEqual(['display-message new']);
      expect((await queued).map((result) => result.status)).toEqual(['rejected', 'rejected']);
    } finally {
      adapter.disconnect();
    }
  });

  it('does not post an old read across the switch even when its connection was online', async () => {
    const adapter = new HttpAdapter();
    const post = vi.fn(async () => ({ ok: true, json: () => Promise.resolve({ result: 'B' }) }));
    vi.stubGlobal('fetch', post);
    try {
      const first = adapter.connect();
      (await stream(0)).emit('connection-info', { data: { connection_id: 1 } });
      await first;
      const oldRead = expect(
        adapter.send(backendCall('query_tmux', { command: 'list-panes' })),
      ).rejects.toThrow('switching session');
      const switching = adapter.switchSession('other');
      (await stream(1)).emit('connection-info', { data: { connection_id: 2 } });
      await switching;
      await oldRead;
      expect(post).not.toHaveBeenCalled();
    } finally {
      adapter.disconnect();
    }
  });

  it('parks the ended session on a later 404 without trying to create it again', async () => {
    const adapter = new HttpAdapter({ reconnectSchedule: Schedule.spaced('1 hours') });
    const calls: Array<{ session: string | null; method: string }> = [];
    const detached = vi.fn();
    const reconnecting: boolean[] = [];
    adapter.events.subscribe((e) => {
      if (e._tag === 'Detached') detached();
      if (e._tag === 'Reconnection') reconnecting.push(e.reconnecting);
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, options: RequestInit) => {
        calls.push({
          session: new URL(url).searchParams.get('session'),
          method: options.method ?? 'GET',
        });
        return options.method === 'POST' ? { ok: true } : { status: 404 };
      }),
    );
    try {
      const first = adapter.connect();
      const old = await stream(0);
      old.emit('connection-info', { data: { connection_id: 1 } });
      await first;
      adapter.sequencer.adopt(wireSession());
      old.emit('detached', { data: { reason: null } });
      old.onerror?.(new Event('error'));
      adapter.reconnectNow();
      (await stream(1)).onerror?.(new Event('error'));

      await vi.waitFor(() => expect(detached).toHaveBeenCalledTimes(2));
      expect(reconnecting).toEqual([]);
      expect(calls.map(({ method }) => method)).toEqual(['GET']);
      expect(openStreams()).toEqual([]);

      // All this was about the old name. Explicitly picking a different
      // missing name still creates it, then the attach reaches its greeting.
      const attaching = adapter.switchSession('other');
      (await stream(2)).onerror?.(new Event('error'));
      const next = await stream(3);
      expect(next.url).toContain('session=other');
      next.emit('connection-info', { data: { connection_id: 2 } });
      await attaching;
      expect(calls.slice(1)).toEqual([
        { session: 'other', method: 'GET' },
        { session: 'other', method: 'POST' },
      ]);
    } finally {
      adapter.disconnect();
    }
  });

  it('keeps the picker during retries after an exit, and restores the terminal if the name is still live', async () => {
    const adapter = new HttpAdapter({ reconnectSchedule: Schedule.spaced('1 hours') });
    const reconnecting: boolean[] = [];
    adapter.events.subscribe((e) => {
      if (e._tag === 'Reconnection') reconnecting.push(e.reconnecting);
    });
    try {
      const first = adapter.connect();
      const old = await stream(0);
      old.emit('connection-info', { data: { connection_id: 1 } });
      await first;
      adapter.sequencer.adopt(wireSession());
      old.emit('detached', { data: { reason: null } });
      old.onerror?.(new Event('error'));
      adapter.reconnectNow();
      const next = await stream(1);
      expect(reconnecting).toEqual([]);
      next.emit('connection-info', { data: { connection_id: 2 } });
      expect(reconnecting).toEqual([false]);
    } finally {
      adapter.disconnect();
    }
  });

  it('a call surfaces the HTTP status when an error response body is not JSON', async () => {
    const adapter = new HttpAdapter();
    const c = adapter.connect();
    (await stream(0)).emit('connection-info', { data: { connection_id: 1 } });
    await c;

    // A reverse-proxy 502 HTML page: response.json() throws. The adapter must
    // surface the HTTP status, not the JSON SyntaxError.
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 502,
        json: () => Promise.reject(new SyntaxError('Unexpected token < in JSON')),
      }),
    );
    await expect(adapter.send({ cmd: 'get_themes_list', args: {} })).rejects.toThrow('HTTP 502');
    adapter.disconnect();
  });

  it("a query tmux refused rejects as a TmuxError carrying tmux's message", async () => {
    const adapter = new HttpAdapter();
    const c = adapter.connect();
    (await stream(0)).emit('connection-info', { data: { connection_id: 1 } });
    await c;

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        json: () => Promise.resolve({ error: "can't find pane: %9", kind: 'tmux' }),
      }),
    );
    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        Effect.flatMap(makeSequencedTransport(adapter, { latestPerFrame: false }), (t) =>
          t.query('display -p -t %9 "#{pane_id}"'),
        ),
      ),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.failureOption(exit.cause);
      expect(Option.getOrNull(failure)).toMatchObject({
        _tag: 'TmuxError',
        command: 'display -p -t %9 "#{pane_id}"',
        stderr: "can't find pane: %9",
      });
    }
    adapter.disconnect();
  });

  it('retries at once when the browser comes back online, not at the next backoff tick', async () => {
    // A long backoff, so only the hint can explain a prompt second attempt.
    const adapter = new HttpAdapter({ reconnectSchedule: Schedule.spaced('1 hours') });
    const connecting = adapter.connect();
    (await stream(0)).onerror?.(new Event('error'));
    expect(MockEventSource.instances.length).toBe(1);

    window.dispatchEvent(new Event('online'));
    (await stream(1)).emit('connection-info', { data: { connection_id: 2 } });
    await connecting;
    expect(adapter.isConnected()).toBe(true);
    expect(openStreams().length).toBe(1);

    // Connected: a hint has nothing to do, and must not bounce the stream.
    window.dispatchEvent(new Event('online'));
    adapter.reconnectNow();
    expect(MockEventSource.instances.length).toBe(2);
    adapter.disconnect();
  });

  it('a server that is merely unavailable keeps being retried, with no verdict', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ status: 502, text: () => Promise.resolve('') }),
    );
    const adapter = new HttpAdapter({ reconnectSchedule: Schedule.spaced('1 millis') });
    const fatals: string[] = [];
    adapter.events.subscribe((e) => {
      if (e._tag === 'Fatal') fatals.push(e.message);
    });
    const connecting = adapter.connect();

    (await stream(0)).onerror?.(new Event('error'));
    (await stream(1)).emit('connection-info', { data: { connection_id: 7 } });
    await connecting;
    expect(adapter.isConnected()).toBe(true);
    expect(fatals).toHaveLength(0);
    adapter.disconnect();
  });

  it('a state update that does not decode is a gap: the adapter refetches a full state', async () => {
    let answer: (value: unknown) => void = () => {};
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
      ),
    );
    const runtime = ManagedRuntime.make(HttpTransportLive);
    let last = null as ServerState | null;
    runtime.runFork(
      Effect.scoped(
        Effect.flatMap(
          Effect.flatMap(TmuxTransport, (t) => t.subscribe),
          Stream.runForEach((e) =>
            Effect.sync(() => {
              if (e._tag === 'State') last = e.state;
            }),
          ),
        ),
      ),
    );
    const call = <A, E>(f: (t: TmuxTransportService) => Effect.Effect<A, E>) =>
      runtime.runPromise(Effect.flatMap(TmuxTransport, f));

    const connected = call((t) => t.connect);
    const es = await stream(0);
    es.emit('connection-info', { data: { connection_id: 1 } });
    await connected;

    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const prompt = [[{ c: '$' }]];
    const baseState = {
      session_name: 's',
      active_window_id: '@1',
      active_pane_id: '%1',
      panes: [
        {
          id: 1,
          tmux_id: '%1',
          window_id: '@1',
          content: prompt,
          cursor_x: 0,
          cursor_y: 0,
          width: 80,
          height: 24,
          x: 0,
          y: 0,
          active: true,
          command: 'bash',
          title: '',
          border_title: '',
          in_mode: false,
          copy_cursor_x: 0,
          copy_cursor_y: 0,
        },
      ],
      windows: [{ id: '@1', index: 1, name: 's', active: true, window_type: 'tab' }],
      total_width: 80,
      total_height: 24,
    };
    const initial = call((t) => t.fetchState({ cols: 80, rows: 24 }));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    answer({ ok: true, json: async () => ({ result: baseState }) });
    await initial;
    es.emit('state-update', { data: { type: 'full', state: baseState } });
    // A pane id in the wrong form: nothing past the boundary may see it.
    es.emit('state-update', {
      data: { type: 'delta', delta: { seq: 1, active_pane_id: 'not-a-pane' } },
    });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('state-update'), expect.anything());
    answer({
      ok: true,
      json: async () => ({
        result: {
          ...baseState,
          windows: [
            ...baseState.windows,
            { id: '@7', index: 2, name: 's', active: false, window_type: 'tab' },
          ],
        },
      }),
    });

    await vi.waitFor(() => expect(last?.windows.map((w) => w.id)).toEqual(['@1', '@7']));
    expect(last?.active_pane_id).not.toBe('not-a-pane');
    errors.mockRestore();
    await runtime.dispose();
  });
});
