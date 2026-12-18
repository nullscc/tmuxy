/**
 * The phone key row's modifiers: a tap
 * latches one for the next key, and a second tap while latched locks it until
 * a third. The next key — from the key row or the phone's own keyboard —
 * takes whatever is latched or locked, and a latch (not a lock) lets go.
 *
 * Module state, read by the key row through `useSyncExternalStore` and taken
 * by the keyboard actor when the next key arrives.
 */

import type { PhoneModifier } from '../../domain/actions/registry';

export type LatchState = 'off' | 'latched' | 'locked';

export type Latches = Readonly<Record<PhoneModifier, LatchState>>;

const NEXT: Record<LatchState, LatchState> = { off: 'latched', latched: 'locked', locked: 'off' };

const OFF: Latches = { ctrl: 'off', alt: 'off', shift: 'off' };
let latches = OFF;
const listeners = new Set<() => void>();

function set(next: Latches): void {
  latches = next;
  listeners.forEach((listener) => listener());
}

export function subscribeLatches(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getLatches(): Latches {
  return latches;
}

export function tapModifier(modifier: PhoneModifier): void {
  set({ ...latches, [modifier]: NEXT[latches[modifier]] });
}

/**
 * The modifiers the next key carries, or null when none is on. Taking them
 * releases a latch; a lock stays.
 */
export function takeModifiers(): { ctrlKey: boolean; altKey: boolean; shiftKey: boolean } | null {
  const ctrlKey = latches.ctrl !== 'off';
  const altKey = latches.alt !== 'off';
  const shiftKey = latches.shift !== 'off';
  if (!ctrlKey && !altKey && !shiftKey) return null;
  set({
    ctrl: latches.ctrl === 'latched' ? 'off' : latches.ctrl,
    alt: latches.alt === 'latched' ? 'off' : latches.alt,
    shift: latches.shift === 'latched' ? 'off' : latches.shift,
  });
  return { ctrlKey, altKey, shiftKey };
}

export function resetLatches(): void {
  set(OFF);
}

/**
 * Press a key the way the keyboard would, carrying whatever is latched: a
 * keydown on the window, where the keyboard actor reads every key — so the
 * prefix, the bindings and copy mode see it exactly as a typed key.
 */
export function pressKey(key: string): void {
  const modifiers = takeModifiers();
  // A physical keyboard's event.key already contains the uppercase letter.
  const resolvedKey = modifiers?.shiftKey && /^[a-z]$/.test(key) ? key.toUpperCase() : key;
  dispatchKeydown({ ...modifiers, key: resolvedKey });
}

/**
 * Press a chord as given — the prefix key from the bindings — with no latch
 * taken: it is a whole key of its own, not a key for a latched modifier to colour.
 */
export function pressChord(init: KeyboardEventInit): void {
  dispatchKeydown(init);
}

function dispatchKeydown(init: KeyboardEventInit): void {
  window.dispatchEvent(new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true }));
}
