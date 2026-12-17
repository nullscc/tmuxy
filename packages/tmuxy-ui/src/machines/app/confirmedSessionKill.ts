import { Effect, Exit } from 'effect';
import { TmuxOp } from '../../domain/commands';
import type { AppRuntime } from '../../infra/runtime';
import { querySessionTree } from '../actors/serversActor';
import type { AppMachineActor } from './appMachine';

/** Dispatch a confirmed kill for the session named in the dialog. */
export async function runConfirmedSessionKill(
  actor: AppMachineActor,
  runtime: AppRuntime,
  target: string,
  native: boolean,
): Promise<void> {
  const notice = (reason: string) =>
    actor.send({ type: 'NOTIFY', text: `${reason} No session was killed.` });
  const canKill = () => {
    const snapshot = actor.getSnapshot();
    if (snapshot.context.sessionName !== target) {
      notice('The confirmed session is no longer selected.');
      return false;
    }
    if (snapshot.context.connected || (native && snapshot.matches('reconnecting'))) return true;
    notice('The session connection is unavailable.');
    return false;
  };
  const kill = (name: string | null) =>
    actor.send({ type: 'DISPATCH_OP', op: TmuxOp.KillSession({ name }) });

  if (!canKill()) return;
  if (native) return kill(null);

  // The detached picker cannot list through the monitor we are about to kill.
  // Snapshot the live choices before dispatch, even if no sidebar was opened.
  const result = await runtime.runPromiseExit(querySessionTree.pipe(Effect.timeout('5 seconds')));
  if (!canKill()) return;
  if (Exit.isFailure(result)) return notice('Could not list running sessions.');
  actor.send({ type: 'SESSIONS_UPDATED', sessions: result.value });
  kill(target);
}
