import { describe, it, expect } from 'vitest';
import { TmuxOp } from '../../../domain/commands';
import { PaneId, WindowId } from '../../../domain/ids';
import { cellLine, modelPane, modelUpdate, modelWindow } from '../../../test/model';
import { recorder, startApp } from '../../../test/app';

const W1 = WindowId.make('@1');
const SHELL = PaneId.make('%1');

function app() {
  const store = recorder();
  const actor = startApp({ actors: { tmuxStoreActor: store.logic } });
  /** A frame of %1 showing `rows`, the cursor at the end of the last. */
  const frame = (...rows: string[]) =>
    actor.send(
      modelUpdate(
        [
          modelPane(SHELL, W1, {
            active: true,
            command: 'zsh',
            content: rows.map(cellLine),
            cursorY: rows.length - 1,
            cursorX: rows[rows.length - 1].length,
          }),
        ],
        [modelWindow(W1, 1, { active: true })],
        { paneId: SHELL, windowId: W1 },
      ),
    );
  const ctrlC = () => {
    const before = store.ops().length;
    actor.send({ type: 'COPY_SELECTION' });
    return store.ops().slice(before);
  };
  return { actor, frame, ctrlC };
}

const interrupt = TmuxOp.SendKeys({ target: SHELL, keys: 'C-c' });

describe('terminal interrupt', () => {
  it('sends every Ctrl+C to the focused terminal across repeated presses and redraws', () => {
    const { actor, frame, ctrlC } = app();
    frame('% ');
    expect(ctrlC()).toEqual([interrupt]);
    expect(ctrlC()).toEqual([interrupt]);
    frame('% ', '% ');
    expect(ctrlC()).toEqual([interrupt]);

    actor.send({ type: 'TAKE_KEYBOARD', owner: { kind: 'right', paneId: PaneId.make('%9') } });
    const sidebarInterrupt = TmuxOp.SendKeys({ target: PaneId.make('%9'), keys: 'C-c' });
    expect(ctrlC()).toEqual([sidebarInterrupt]);
    expect(ctrlC()).toEqual([sidebarInterrupt]);
    actor.stop();
  });
});
