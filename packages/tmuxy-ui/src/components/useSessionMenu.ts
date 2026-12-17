import { useCallback } from 'react';
import { useAppSelector, useAppSend } from '../machines/appHooks';
import type { SessionMenuTrigger } from '../machines/types/domain';

/** Each trigger renders the same menu only while it owns it. */
export function useSessionMenu(trigger: SessionMenuTrigger) {
  const send = useAppSend();
  const open = useAppSelector((context) => context.sessionMenu === trigger);
  const toggle = useCallback(() => send({ type: 'TOGGLE_SESSION_MENU', trigger }), [send, trigger]);
  const close = useCallback(() => send({ type: 'CLOSE_SESSION_MENU', trigger }), [send, trigger]);
  return { open, toggle, close };
}
