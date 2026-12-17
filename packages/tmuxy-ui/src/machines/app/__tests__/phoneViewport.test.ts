import { describe, expect, it } from 'vitest';
import { recorder, startApp } from '../../../test/app';
import { modelPane, modelUpdate, modelWindow } from '../../../test/model';
import { pid, wid } from '../../../test/wire';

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

function phone() {
  const tmux = recorder();
  const actor = startApp({
    context: {
      phoneLayout: true,
      phoneZoom: 1,
      phoneCollapsed: false,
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
  actor.send(grid(120));
  const state = () => actor.getSnapshot().context;
  const requests = () => tmux.received.filter((event) => event.type === 'SET_VIEWPORT_OWNER');
  const doubleTap = (paneId = pane) => actor.send({ type: 'TOGGLE_PHONE_ZOOM', paneId });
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
  return { actor, state, requests, answer, doubleTap };
}

describe('phone viewport ownership', () => {
  it('gives the current window back on a double tap in the readable grid', () => {
    const { actor, state, requests, answer, doubleTap } = phone();
    doubleTap();
    expect(state().phoneZoom).toBe(2);
    expect(requests()).toHaveLength(0);

    actor.send({ type: 'PHONE_SET_VIEWPORT_OWNER', claim: true });
    doubleTap();
    expect(state().phoneZoom).toBe(2);
    expect(requests()).toHaveLength(1);
    answer(0);
    actor.send(grid(45));
    expect(state().phoneZoom).toBe(1);
    expect(state().gridFontSize).toBe(14);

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

  it('clears local zoom when the accepted phone width first appears, even if a tap preceded the new grid', () => {
    const { actor, state, requests, answer, doubleTap } = phone();
    actor.send({ type: 'PHONE_SET_VIEWPORT_OWNER', claim: true });
    answer(0);
    actor.send(grid(120));
    doubleTap();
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
    expect(requests()).toMatchObject([{ windowId: window, size: { cols: 45, rows: 24 } }]);

    answer(0);
    expect(state().gridFontSize).toBe(originalFont);
    actor.send(grid(45));
    expect(state().gridFontSize).toBe(14);
    expect(state().charWidth * 45).toBeLessThanOrEqual(382);
    expect([state().targetCols, state().targetRows]).toEqual([80, 24]);

    actor.send(grid(120));
    expect(state().gridFontSize).toBe(originalFont);
    doubleTap();
    expect(state().phoneZoom).toBe(2);
    doubleTap();
    expect(state().phoneZoom).toBe(1);
    expect(requests()).toHaveLength(1);

    actor.send({ type: 'PHONE_SET_VIEWPORT_OWNER', claim: true });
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
    const { actor, state, requests, answer, doubleTap } = phone();
    actor.send({ type: 'PHONE_SET_VIEWPORT_OWNER', claim: true });
    actor.send(grid(45, otherWindow));
    actor.send({ type: 'SET_PHONE_SPLIT', zoom: 2, collapsed: false });
    answer(0);
    expect(state().gridFontSize).toBe(7.9);
    expect(state().phoneZoom).toBe(2);

    doubleTap(otherPane);
    expect(state().phoneZoom).toBe(1);
    expect(requests()).toHaveLength(1);
    actor.send({ type: 'PHONE_SET_VIEWPORT_OWNER', claim: false });
    answer(1);
    actor.send({ type: 'PHONE_SET_VIEWPORT_OWNER', claim: true });
    answer(2, 'This window has manual sizing');
    actor.send({ type: 'SET_PHONE_SPLIT', zoom: 2, collapsed: false });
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
    const { actor, state, requests, answer, doubleTap } = phone();
    actor.send({ type: 'PHONE_SET_VIEWPORT_OWNER', claim: true });
    actor.send({ type: 'TMUX_RECONNECTING' });
    actor.send({ type: 'TMUX_RECONNECTED' });
    answer(0);
    actor.send(grid(45));
    expect(state().gridFontSize).toBe(7.9);
    doubleTap();
    expect(state().phoneZoom).toBe(2);
    expect(requests()).toHaveLength(1);
    actor.stop();
  });
});
