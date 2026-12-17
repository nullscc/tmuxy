import { describe, expect, it } from 'vitest';
import { TmuxOp } from '../../../domain/commands';
import { recorder, startApp } from '../../../test/app';
import { fakeTransport } from '../../../test/transport';
import { runConfirmedSessionKill } from '../confirmedSessionKill';

function setupKill(send?: () => Promise<string>) {
  const store = recorder();
  const actor = startApp({
    context: { sessionName: 'work' },
    actors: { tmuxStoreActor: store.logic },
  });
  const transport = fakeTransport({ answersQueries: true, send });
  const notices = () => actor.getSnapshot().context.notifications.map(({ text }) => text);
  return { actor, transport, store, notices };
}

describe('confirmed session kill', () => {
  it('lets the native monitor accept the confirmed kill while reconnecting, without a Web listing', async () => {
    const { actor, transport, store, notices } = setupKill();
    try {
      actor.send({ type: 'TMUX_RECONNECTING' });
      await runConfirmedSessionKill(actor, transport.runtime, 'work', true);
      expect(store.ops()).toEqual([TmuxOp.KillSession({ name: null })]);
      expect(transport.invocations).toEqual([]);
      expect(notices()).toEqual([]);
    } finally {
      actor.stop();
      await transport.runtime.dispose();
    }
  });

  it('keeps the session alive and explains an unavailable Web connection', async () => {
    const { actor, transport, store, notices } = setupKill();
    try {
      actor.send({ type: 'TMUX_RECONNECTING' });
      await runConfirmedSessionKill(actor, transport.runtime, 'work', false);
      expect(notices()).toContain('The session connection is unavailable. No session was killed.');
      expect(transport.invocations).toEqual([]);
      expect(store.ops()).toEqual([]);
    } finally {
      actor.stop();
      await transport.runtime.dispose();
    }
  });

  it('keeps both sessions alive and explains a selection change during the Web listing', async () => {
    let start!: () => void;
    let finish!: (out: string) => void;
    const entered = new Promise<void>((resolve) => (start = resolve));
    const listing = new Promise<string>((resolve) => (finish = resolve));
    const { actor, transport, store, notices } = setupKill(() => {
      start();
      return listing;
    });
    try {
      const action = runConfirmedSessionKill(actor, transport.runtime, 'work', false);
      await entered;
      actor.send({ type: 'SWITCH_SESSION', sessionName: 'other' });
      finish('');
      await action;
      expect(notices()).toContain(
        'The confirmed session is no longer selected. No session was killed.',
      );
      expect(store.ops()).toEqual([]);
    } finally {
      actor.stop();
      await transport.runtime.dispose();
    }
  });
});
