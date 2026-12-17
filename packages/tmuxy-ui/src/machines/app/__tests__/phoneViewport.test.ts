import { describe, expect, it } from 'vitest';
import { recorder, startApp } from '../../../test/app';
import { modelPane, modelUpdate, modelWindow } from '../../../test/model';
import { pid, wid } from '../../../test/wire';

const pane = pid('%1');
const window = wid('@1');
const otherWindow = wid('@2');

const grid = (width: number, windowId = window) =>
  modelUpdate(
    [modelPane(pane, windowId, { active: true, width, height: 24 })],
    [modelWindow(windowId, 0, { active: true })],
    { paneId: pane, windowId },
  );

function phone() {
  const tmux = recorder();
  const actor = startApp({
    context: { phoneLayout: true, reportedSize: { cols: 80, rows: 24 } },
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
  const claims = () => tmux.received.filter((event) => event.type === 'SET_VIEWPORT_OWNER');
  const answer = (at: number, error?: string) => {
    const { size, windowId, requestId } = claims()[at];
    actor.send({
      type: 'PHONE_VIEWPORT_OWNER_ANSWERED',
      requestId,
      windowId,
      cols: size?.cols ?? null,
      error,
    });
  };
  return { actor, state, claims, answer };
}

describe('phone viewport ownership', () => {
  it('only requests real narrow columns on an explicit tap, and follows the actual wide grid when reclaimed', () => {
    const { actor, state, claims, answer } = phone();
    const originalFont = state().gridFontSize;
    actor.send({ type: 'PHONE_SET_VIEWPORT_OWNER', claim: true });
    actor.send({ type: 'PHONE_SET_VIEWPORT_OWNER', claim: true });
    expect(claims()).toMatchObject([{ windowId: window, size: { cols: 45, rows: 24 } }]);

    answer(0);
    expect(state().gridFontSize).toBe(originalFont);
    actor.send(grid(45));
    expect(state().gridFontSize).toBe(14);
    expect(state().charWidth * 45).toBeLessThanOrEqual(382);
    expect([state().targetCols, state().targetRows]).toEqual([80, 24]);

    actor.send(grid(120));
    expect(state().gridFontSize).toBe(originalFont);
    expect(claims()).toHaveLength(1);

    actor.send({ type: 'PHONE_SET_VIEWPORT_OWNER', claim: true });
    answer(1);
    actor.send(grid(45));
    expect(state().gridFontSize).toBe(14);
    actor.send({ type: 'PHONE_SET_VIEWPORT_OWNER', claim: false });
    expect(claims()[2]).toMatchObject({ windowId: window, size: null });
    answer(2);
    expect(state().gridFontSize).toBe(7.9);
    actor.stop();
  });

  it('keeps a claim accepted after switching tabs, until a later claim actually replaces it', () => {
    const { actor, state, answer } = phone();
    actor.send({ type: 'PHONE_SET_VIEWPORT_OWNER', claim: true });
    actor.send(grid(45, otherWindow));
    actor.send({ type: 'SET_PHONE_SPLIT', zoom: 2, collapsed: false });
    answer(0);
    expect(state().gridFontSize).toBe(7.9);
    expect(state().phoneZoom).toBe(2);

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
    const { actor, state, claims, answer } = phone();
    actor.send({ type: 'PHONE_SET_VIEWPORT_OWNER', claim: true });
    actor.send({ type: 'TMUX_RECONNECTING' });
    actor.send({ type: 'TMUX_RECONNECTED' });
    answer(0);
    actor.send(grid(45));
    expect(state().gridFontSize).toBe(7.9);
    expect(claims()).toHaveLength(1);
    actor.stop();
  });
});
