import { describe, expect, it, onTestFinished } from 'vitest';
import { recorder, startApp } from '../../../test/app';
import { modelPane, modelUpdate, modelWindow } from '../../../test/model';
import { pid, wid } from '../../../test/wire';
import { placeholderPaneId, placeholderWindowId } from '../../../domain/ids';

const pane = pid('%1');
const otherPane = pid('%2');
const window = wid('@1');
const otherWindow = wid('@2');

const grid = (width: number, windowId = window, hiddenWidth = 120) =>
  modelUpdate(
    [
      modelPane(pane, window, { active: true, width: windowId === window ? width : hiddenWidth }),
      modelPane(otherPane, otherWindow, {
        active: true,
        width: windowId === otherWindow ? width : hiddenWidth,
      }),
    ],
    [
      modelWindow(window, 0, { active: windowId === window }),
      modelWindow(otherWindow, 1, { active: windowId === otherWindow }),
    ],
    { paneId: windowId === window ? pane : otherPane, windowId },
  );

/** A single tab confirmed by the server in the named session. */
const sessionGrid = (
  sessionName: string,
  paneId = otherPane,
  windowId = otherWindow,
  width = 120,
) =>
  modelUpdate(
    [modelPane(paneId, windowId, { active: true, width })],
    [modelWindow(windowId, 0, { active: true })],
    { paneId, windowId },
    { sessionName },
  );

function predictedTab(sessionName: string) {
  const predicted = sessionGrid(
    sessionName,
    placeholderPaneId('new-tab'),
    placeholderWindowId('new-tab'),
  );
  return {
    ...predicted,
    model: {
      ...predicted.model,
      committed: {
        ...predicted.model.committed,
        panes: [],
        windows: [],
        activePaneId: null,
        activeWindowId: null,
      },
    },
  };
}

function phone() {
  const tmux = recorder();
  const actor = startApp({
    context: {
      phoneLayout: true,
      phoneZoom: 1,
      reportedSize: { cols: 80, rows: 24 },
    },
    actors: { tmuxActor: tmux.logic },
  });
  actor.send({
    type: 'SET_CHAR_SIZE',
    charWidth: 4.775,
    cellGap: 0.035,
    charHeight: 13,
    gridFontSize: 7.9,
  });
  actor.send({ type: 'SET_PHONE_SCREEN_HEIGHT', height: 749 });
  actor.send(grid(120));
  const state = () => actor.getSnapshot().context;
  const requests = () => tmux.received.filter((event) => event.type === 'SET_VIEWPORT_OWNER');
  const doubleTap = (paneId = pane) => actor.send({ type: 'PHONE_TOGGLE_VIEWPORT_OWNER', paneId });
  const toggleZoom = () => actor.send({ type: 'TOGGLE_PHONE_ZOOM' });
  const answer = (at: number, error?: string) => {
    const { size, windowId, requestId } = requests()[at];
    actor.send({
      type: 'PHONE_VIEWPORT_OWNER_ANSWERED',
      requestId,
      windowId,
      cols: size?.cols ?? null,
      error,
    });
  };
  const usePhoneWidth = () => actor.send({ type: 'PHONE_SET_VIEWPORT_OWNER', claim: true });
  const switchSession = (sessionName: string) =>
    actor.send({ type: 'SWITCH_SESSION', sessionName });
  const streamReady = (sessionName: string) =>
    actor.send({ type: 'TMUX_SESSION_SWITCHED', sessionName });
  return {
    actor,
    state,
    requests,
    answer,
    doubleTap,
    toggleZoom,
    usePhoneWidth,
    switchSession,
    streamReady,
  };
}

describe('phone viewport ownership', () => {
  it('double taps take and give back real phone width while menu zoom stays local', () => {
    const { actor, state, requests, answer, doubleTap, toggleZoom } = phone();
    toggleZoom();
    expect(state().phoneZoom).toBe(2);
    expect(requests()).toHaveLength(0);

    doubleTap();
    doubleTap();
    expect(state().phoneZoom).toBe(2);
    expect(requests()).toMatchObject([{ windowId: window, size: { cols: 45, rows: 33 } }]);
    answer(0);
    actor.send(grid(45));
    expect(state().phoneZoom).toBe(1);
    expect(state().gridFontSize).toBe(14);

    toggleZoom();
    expect(state().phoneZoom).toBe(2);
    expect(requests()).toHaveLength(1);
    toggleZoom();
    doubleTap();
    expect(requests()[1]).toMatchObject({ windowId: window, size: null });
    expect(state().phoneZoom).toBe(1);
    doubleTap();
    expect(requests()).toHaveLength(2);

    answer(1, 'Cannot give the window back');
    expect(state().notifications.map(({ text }) => text)).toContain('Cannot give the window back');
    expect(state().gridFontSize).toBe(14);
    expect(state().phoneZoom).toBe(1);
    doubleTap();
    expect(requests()[2]).toMatchObject({ windowId: window, size: null });
    answer(2);
    actor.send(grid(120));
    expect(state().gridFontSize).not.toBe(14);
    expect(state().phoneZoom).toBe(1);
    actor.stop();
  });

  it('clears local zoom when the accepted phone width first appears, even if zoom preceded the new grid', () => {
    const { actor, state, requests, answer, toggleZoom } = phone();
    actor.send({ type: 'PHONE_SET_VIEWPORT_OWNER', claim: true });
    answer(0);
    actor.send(grid(120));
    toggleZoom();
    expect(state().phoneZoom).toBe(2);
    expect(requests()).toHaveLength(1);

    actor.send(grid(45));
    expect(state().gridFontSize).toBe(14);
    expect(state().phoneZoom).toBe(1);
    actor.stop();
  });

  it('does not let a double tap completed in a hidden pane give back the newly visible tab', () => {
    const { actor, state, requests, answer, doubleTap } = phone();
    actor.send(grid(120, otherWindow));
    actor.send({ type: 'PHONE_SET_VIEWPORT_OWNER', claim: true });
    answer(0);
    actor.send(grid(45, otherWindow));
    // A touch that began in the overview can end after the readable tab returns.
    actor.send(grid(120, window, 45));
    actor.send(grid(45, otherWindow));

    doubleTap(pane);
    expect(requests()).toHaveLength(1);
    expect(state().phoneZoom).toBe(1);
    expect(state().gridFontSize).toBe(14);

    doubleTap(otherPane);
    expect(requests()[1]).toMatchObject({ windowId: otherWindow, size: null });
    answer(1);
    actor.send(grid(120, otherWindow));
    expect(state().phoneZoom).toBe(1);
    expect(state().gridFontSize).not.toBe(14);
    actor.stop();
  });

  it('only requests real narrow columns on an explicit tap, and follows the actual wide grid when reclaimed', () => {
    const { actor, state, requests, answer, doubleTap } = phone();
    const originalFont = state().gridFontSize;
    actor.send({ type: 'PHONE_SET_VIEWPORT_OWNER', claim: true });
    actor.send({ type: 'PHONE_SET_VIEWPORT_OWNER', claim: true });
    expect(requests()).toMatchObject([{ windowId: window, size: { cols: 45, rows: 33 } }]);

    answer(0);
    expect(state().gridFontSize).toBe(originalFont);
    actor.send(grid(45));
    expect(state().gridFontSize).toBe(14);
    expect(state().charWidth * 45).toBeLessThanOrEqual(382);
    expect([state().targetCols, state().targetRows]).toEqual([80, 24]);
    actor.send({ type: 'SET_PHONE_SCREEN_HEIGHT', height: 525 });

    actor.send(grid(120));
    expect(state().gridFontSize).toBe(originalFont);
    expect(requests()).toHaveLength(1);

    doubleTap();
    expect(state().phoneZoom).toBe(1);
    expect(requests()[1]).toMatchObject({ windowId: window, size: { cols: 45, rows: 23 } });
    answer(1);
    actor.send(grid(45));
    expect(state().gridFontSize).toBe(14);
    actor.send({ type: 'PHONE_SET_VIEWPORT_OWNER', claim: false });
    expect(requests()[2]).toMatchObject({ windowId: window, size: null });
    answer(2);
    expect(state().gridFontSize).toBe(7.9);
    actor.stop();
  });

  it('keeps a claim accepted after switching tabs, until a later claim actually replaces it', () => {
    const { actor, state, requests, answer, toggleZoom } = phone();
    toggleZoom();
    actor.send({ type: 'PHONE_SET_VIEWPORT_OWNER', claim: true });
    actor.send(grid(45, otherWindow));
    answer(0);
    expect(state().gridFontSize).toBe(7.9);
    expect(state().phoneZoom).toBe(2);

    toggleZoom();
    expect(state().phoneZoom).toBe(1);
    expect(requests()).toHaveLength(1);
    actor.send({ type: 'PHONE_SET_VIEWPORT_OWNER', claim: false });
    answer(1);
    actor.send({ type: 'PHONE_SET_VIEWPORT_OWNER', claim: true });
    answer(2, 'This window has manual sizing');
    toggleZoom();
    actor.send(grid(45));
    expect(state().gridFontSize).toBe(14);
    expect(state().phoneZoom).toBe(1);

    actor.send(grid(45, otherWindow));
    actor.send({ type: 'PHONE_SET_VIEWPORT_OWNER', claim: true });
    actor.send(grid(45));
    answer(3);
    expect(state().gridFontSize).toBe(7.9);
    actor.send(grid(45, otherWindow));
    expect(state().gridFontSize).toBe(14);
    actor.stop();
  });

  it('ignores an obsolete answer and never claims again on reconnect', () => {
    const { actor, state, requests, answer, toggleZoom } = phone();
    actor.send({ type: 'PHONE_SET_VIEWPORT_OWNER', claim: true });
    actor.send({ type: 'TMUX_RECONNECTING' });
    actor.send({ type: 'TMUX_RECONNECTED' });
    answer(0);
    actor.send(grid(45));
    expect(state().gridFontSize).toBe(7.9);
    toggleZoom();
    expect(state().phoneZoom).toBe(2);
    expect(requests()).toHaveLength(1);
    actor.stop();
  });
});

describe('phone width across sessions', () => {
  it.each(['stream', 'model'] as const)(
    'claims only after the new session is ready and confirmed (arrived first: %s)',
    (first) => {
      const { actor, answer, requests, state, streamReady, switchSession, usePhoneWidth } = phone();
      onTestFinished(() => {
        actor.stop();
      });
      usePhoneWidth();
      answer(0);
      const work = sessionGrid('work');
      switchSession('work');

      actor.send(grid(120)); // a late frame from the session we just left
      actor.send(predictedTab('work'));
      if (first === 'stream') {
        streamReady('work');
        actor.send(grid(120));
        actor.send(predictedTab('work'));
      } else {
        actor.send(work);
        streamReady('main'); // a stale acknowledgement must not arm this visit
      }
      expect(requests()).toHaveLength(1);
      if (first === 'stream') actor.send(work);
      else streamReady('work');
      expect(requests()[1]).toMatchObject({ windowId: otherWindow, size: { cols: 45, rows: 33 } });

      actor.send(work);
      expect(requests()).toHaveLength(2);
      answer(1);
      actor.send(sessionGrid('work', otherPane, otherWindow, 45));
      expect(state().gridFontSize).toBe(14);
      actor.send(work); // native tmux widened the window while we watched
      expect(state().gridFontSize).toBeLessThan(14);
      expect(requests()).toHaveLength(2);
    },
  );

  it('does not retry a protected window but still honors phone width on the next visit', () => {
    const { actor, answer, requests, state, streamReady, switchSession, usePhoneWidth } = phone();
    onTestFinished(() => {
      actor.stop();
    });
    usePhoneWidth();
    answer(0);
    switchSession('fixed');
    streamReady('fixed');
    const fixed = sessionGrid('fixed');
    actor.send(fixed);
    expect(requests()[1]).toMatchObject({ windowId: otherWindow, size: { cols: 45 } });
    answer(1, 'This window has manual sizing');
    actor.send(fixed);
    actor.send(fixed);
    expect(state().gridFontSize).toBeLessThan(14);
    expect(requests()).toHaveLength(2);

    switchSession('main');
    streamReady('main');
    actor.send(grid(120));
    expect(requests()[2]).toMatchObject({ windowId: window, size: { cols: 45 } });
    answer(2);
    actor.send(grid(45));
    expect(state().gridFontSize).toBe(14);
    expect(requests()).toHaveLength(3);
  });

  it('ignores a claim answered after the phone switched away again', () => {
    const { actor, answer, requests, state, streamReady, switchSession, usePhoneWidth } = phone();
    onTestFinished(() => {
      actor.stop();
    });
    usePhoneWidth();
    answer(0);
    switchSession('work');
    streamReady('work');
    actor.send(sessionGrid('work'));
    switchSession('main');
    streamReady('main');
    actor.send(grid(120));
    expect(requests().slice(1)).toMatchObject([{ windowId: otherWindow }, { windowId: window }]);

    answer(1, 'The old stream closed');
    expect(state().notifications.map(({ text }) => text)).not.toContain('The old stream closed');
    answer(2);
    actor.send(grid(45));
    expect(state().gridFontSize).toBe(14);
    expect(requests()).toHaveLength(3);
  });

  it('stops taking phone width on session switches as soon as desktop width is chosen', () => {
    const { actor, answer, requests, state, streamReady, switchSession, usePhoneWidth } = phone();
    onTestFinished(() => {
      actor.stop();
    });
    usePhoneWidth();
    answer(0);
    actor.send(grid(45));
    actor.send({ type: 'PHONE_SET_VIEWPORT_OWNER', claim: false });
    expect(requests()[1]).toMatchObject({ windowId: window, size: null });
    switchSession('work');
    streamReady('work');
    actor.send(sessionGrid('work'));
    // A release can finish after the stream switch; the choice is already made.
    answer(1);
    expect(state().gridFontSize).toBeLessThan(14);
    expect(requests()).toHaveLength(2);
  });
});
