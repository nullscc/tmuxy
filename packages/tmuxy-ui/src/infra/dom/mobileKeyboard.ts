import type { PaneId } from '../../domain/ids';
/**
 * The hidden text input that desktop IMEs and touch keyboards type into.
 *
 * Ownership:
 *  - keyboardActor calls setupMobileKeyboard() at startup to register a handler for
 *    typed characters (input events). It also calls getMobileInput() to identify
 *    the element in keydown so it can skip printable chars already handled here.
 *  - usePaneTouch calls focusMobileInput(paneId) on a tap on another pane, so an
 *    open keyboard follows it, toggleMobileKeyboard() on a tap on the pane
 *    that has it, and raiseMobileKeyboard() on a tap on the phone's side pane;
 *    the key row's ⌨ key calls toggleMobileKeyboard() too.
 *
 * Key event routing:
 *  - Special keys (Backspace, Enter, arrows, Escape) fire reliable keydown events
 *    that bubble to window and are handled by keyboardActor's existing keydown listener.
 *  - Printable characters and finalized IME compositions arrive through `input` or
 *    `compositionend` events and are forwarded through the registered callback,
 *    which gives a question over the pane its say first, as a keydown would
 *    (`claimTypedText`, machines/actors/keyboard/modalAndCopyKeys.ts).
 *  - keyboardActor skips printable keydowns from this input so text is sent once.
 */

let input: HTMLInputElement | null = null;
let activePaneId: PaneId | null = null;
type TextSink = (text: string, paneId: PaneId | null) => boolean | void;
let onText: TextSink | null = null;
let handlerOwner: symbol | null = null;
let composition: { paneId: PaneId | null } | null = null;
let suppressCommit: { text: string; replay: boolean } | null = null;
let clearSuppressionTimer: number | null = null;
let keyboardTarget = '';

// Some phone keyboards emit literal letters first, then confirm that same
// word as a candidate. Remember only the bounded, contiguous word this
// editor actually sent. A null word stays ineligible until a separator.
let sentWord: string | null = '';
const MAX_PREDICTED_WORD = 64;

export function resetMobilePrediction(): void {
  sentWord = '';
}

function forwardText(text: string, target: PaneId | null): void {
  if (!text) return;
  if (onText?.(text, target) !== true || target !== activePaneId || !touchIsPrimary()) {
    resetMobilePrediction();
    return;
  }
  const tail = /[A-Za-z0-9'’-]+$/.exec(text)?.[0] ?? '';
  const word = tail === text ? (sentWord === null ? null : sentWord + tail) : tail;
  sentWord = word !== null && word.length <= MAX_PREDICTED_WORD ? word : null;
}

function replayedWordRemainder(text: string): string | null {
  if (!touchIsPrimary() || !sentWord || !/[A-Za-z]/.test(sentWord) || !text.startsWith(sentWord))
    return null;
  const remainder = text.slice(sentWord.length);
  return /^ *$/.test(remainder) ? remainder : null;
}

function takeCommitEcho(text: string): string | null {
  const committed = suppressCommit;
  if (committed === null || !text.startsWith(committed.text)) return null;
  const remainder = text.slice(committed.text.length);
  if (remainder && !(committed.replay && /^ +$/.test(remainder))) return null;
  clearCommitSuppression();
  return remainder;
}

function clearCommitSuppression(): void {
  suppressCommit = null;
  if (clearSuppressionTimer !== null) {
    window.clearTimeout(clearSuppressionTimer);
    clearSuppressionTimer = null;
  }
}

/** Separate an unfinished composition from the next editor's input stream. */
export function retireMobileComposition(): void {
  resetMobilePrediction();
  const editor = input;
  if (!editor || composition === null) return;
  const focused = document.activeElement === editor;
  // Focus changes can synchronously deliver the old editor's final events.
  input = null;
  composition = null;
  clearCommitSuppression();
  const replacement = ensureInput();
  if (focused) replacement.focus({ preventScroll: true });
  editor.remove();
}

function ensureInput(): HTMLInputElement {
  if (input) return input;

  const editor = document.createElement('input');
  input = editor;
  editor.type = 'text';
  editor.setAttribute('inputmode', 'text');
  // Focused by the app, never by Tab: the page's tab order is the chrome's.
  editor.tabIndex = -1;
  editor.autocomplete = 'off';
  editor.setAttribute('autocorrect', 'off');
  editor.setAttribute('autocapitalize', 'off');
  editor.spellcheck = false;
  editor.dataset.keyboardTarget = keyboardTarget;
  Object.assign(editor.style, {
    // iOS zooms the page into a field under 16px that takes the focus,
    // and the page could stay zoomed, the key row cut off.
    fontSize: '16px',
    position: 'fixed',
    opacity: '0',
    pointerEvents: 'none',
    width: '1px',
    height: '1px',
    top: '-100px',
    left: '-100px',
  });

  editor.addEventListener('blur', () => {
    if (input === editor) resetMobilePrediction();
  });

  editor.addEventListener('compositionstart', () => {
    if (input !== editor) return;
    composition = { paneId: activePaneId };
    clearCommitSuppression();
  });

  editor.addEventListener('compositionend', (event) => {
    if (input !== editor) return;
    const started = composition !== null;
    const target = composition?.paneId ?? activePaneId;
    composition = null;
    if (event.data && onText) {
      clearCommitSuppression();
      const remainder =
        started && target === activePaneId ? replayedWordRemainder(event.data) : null;
      forwardText(remainder ?? event.data, target);
      suppressCommit = { text: event.data, replay: remainder !== null };
      clearSuppressionTimer = window.setTimeout(clearCommitSuppression, 0);
    }
    editor.value = '';
  });

  editor.addEventListener('input', (event) => {
    if (input !== editor) return;
    const inputEvent = event as InputEvent;
    if (inputEvent.isComposing || inputEvent.inputType === 'insertCompositionText') return;

    const { data, inputType } = inputEvent;
    const replacement = inputType === 'insertReplacementText' && touchIsPrimary();
    if (data && (inputType === 'insertText' || replacement)) {
      const remainder = takeCommitEcho(data) ?? (replacement ? replayedWordRemainder(data) : null);
      // IMEs can return to ordinary input without delivering compositionend.
      if (composition !== null) retireMobileComposition();
      // A different correction is not an append. Only the separator on a
      // confirmed replay can be sent without editing the application's line.
      forwardText(remainder ?? (replacement ? '' : data), activePaneId);
    }
    editor.value = '';
  });

  document.body.appendChild(editor);
  return editor;
}

export function isTouchDevice(): boolean {
  return 'ontouchstart' in window || navigator.maxTouchPoints > 0;
}

/**
 * Touch is how this device is mainly used: a phone or a tablet, whose primary
 * pointer is coarse (the phone layout's own test, infra/dom/phoneLayout.ts). A
 * touchscreen laptop, or a desktop with a touch display or a pen, reports
 * touch points too, but its primary pointer is the mouse: there the app takes
 * the keyboard for the active pane as on any desktop.
 */
export function touchIsPrimary(): boolean {
  if (typeof window.matchMedia !== 'function') return isTouchDevice();
  return window.matchMedia('(pointer: coarse)').matches;
}

export function setupMobileKeyboard(handler: TextSink): () => void {
  const owner = Symbol();
  handlerOwner = owner;
  resetMobilePrediction();
  onText = handler;
  ensureInput();
  return () => {
    if (handlerOwner !== owner) return;
    handlerOwner = null;
    onText = null;
    activePaneId = null;
    composition = null;
    resetMobilePrediction();
    clearCommitSuppression();
    if (input) {
      input.value = '';
      input.blur();
    }
  };
}

export function getMobileInput(): HTMLInputElement | null {
  return input;
}

export function setKeyboardInputTarget(paneId: PaneId | null): void {
  if (activePaneId !== paneId) resetMobilePrediction();
  activePaneId = paneId;
}

/**
 * Say where the keyboard actor sends keys now — a pane id, or `left-sidebar`
 * when the tree holds the keyboard — as `data-keyboard-target` on this input.
 * The actor learns of a focus change by message, after the app's context has
 * it; a test that waits on this attribute knows the next key goes where it
 * means, rather than sleeping and hoping.
 */
export function markKeyboardTarget(target: string): void {
  if (keyboardTarget !== target) resetMobilePrediction();
  keyboardTarget = target;
  if (input) input.dataset.keyboardTarget = target;
}

function focusInput(paneId: PaneId): void {
  setKeyboardInputTarget(paneId);
  const inp = ensureInput();
  if (document.activeElement !== inp) {
    inp.value = '';
    inp.focus({ preventScroll: true });
  }
}

export function focusKeyboardInput(paneId: PaneId): void {
  focusInput(paneId);
}

/**
 * Note whether the hidden input has the focus now; the returned function puts
 * it back if it has lost it since. WebKit moves the focus on a touch whatever
 * a handler prevents, and a tap on a key must not change who has the keyboard.
 */
export function holdMobileKeyboard(): () => void {
  const held = input !== null && document.activeElement === input;
  return () => {
    if (held && input && document.activeElement !== input) input.focus({ preventScroll: true });
  };
}

export function isMobileKeyboardOpen(): boolean {
  return input !== null && document.activeElement === input;
}

/**
 * The key row's ⌨ key, and a tap on the pane that has the keyboard: put the
 * keyboard away if it is up, bring it up for `paneId` otherwise.
 */
export function toggleMobileKeyboard(paneId: PaneId | null): void {
  if (!isTouchDevice()) return;
  const inp = ensureInput();
  if (document.activeElement === inp) {
    inp.blur();
    activePaneId = null;
  } else if (paneId) {
    focusInput(paneId);
  }
}

export function raiseMobileKeyboard(paneId: PaneId): void {
  if (!isTouchDevice()) return;
  focusInput(paneId);
}

/**
 * Text from somewhere other than a keyboard — the mic key's dictation — typed
 * as the phone keyboard types it: into the pane the keyboard is for, or the
 * pane keys go to when it is down, through the latched ctrl and alt.
 */
export function typeText(text: string): void {
  resetMobilePrediction();
  onText?.(text, activePaneId);
}

export function focusMobileInput(paneId: PaneId): void {
  if (!isTouchDevice()) return;
  if (isMobileKeyboardOpen()) focusInput(paneId);
}
