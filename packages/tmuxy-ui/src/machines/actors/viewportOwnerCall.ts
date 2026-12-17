import { Effect } from 'effect';
import type { CommandArgs } from '../../domain/backendCalls';
import type { AppRuntime } from '../../infra/runtime';
import { formatAdapterError } from '../../infra/transport/AdapterError';
import type { PhoneEvent } from '../types/phoneEvents';
import { withTransport } from './withTransport';

export type ViewportOwnerCall = {
  type: 'SET_VIEWPORT_OWNER';
  requestId: symbol;
} & CommandArgs<'set_viewport_owner'>;

type Answer = Extract<PhoneEvent, { type: 'PHONE_VIEWPORT_OWNER_ANSWERED' }>;

/**
 * An explicit gesture, separate from ordinary measured viewport reports.
 * The app matches the reply to its original window and connection.
 */
export function callViewportOwner(
  runtime: AppRuntime,
  { requestId, windowId, size }: ViewportOwnerCall,
  send: (answer: Answer) => void,
  logError: (text: string) => void,
): void {
  const answer = {
    type: 'PHONE_VIEWPORT_OWNER_ANSWERED' as const,
    requestId,
    windowId,
    cols: size?.cols ?? null,
  };
  runtime.runFork(
    withTransport((t) => t.call('set_viewport_owner', { windowId, size })).pipe(
      Effect.match({
        onSuccess: () => send(answer),
        onFailure: (error) => {
          const display = formatAdapterError(error);
          logError(`set_viewport_owner -> ${display}`);
          send({ ...answer, error: display });
        },
      }),
    ),
  );
}
