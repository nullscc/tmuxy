/**
 * Copy on select, as the Claude Code TUI does it: the mouse release that
 * ends a selection over terminal text puts that text on the clipboard at
 * once and says in the snackbar how many characters went — the notice is the
 * sign, the selection does not blink. The selection stays on screen; the next
 * key clears it (keyboardActor) and is processed as typed. A release that leaves the same text selected — a click
 * inside it, a drag that ends where it began — copies nothing twice.
 */

import type { AnyActorRef } from 'xstate';
import {
  focusKeyboardInput,
  getMobileInput,
  resetMobilePrediction,
  retireMobileComposition,
  touchIsPrimary,
  setKeyboardInputTarget,
  setupMobileKeyboard,
} from '../../../infra/dom/mobileKeyboard';
import { flashCopiedRange } from '../../../infra/dom/copyFlash';
import {
  hasNativeSelection,
  terminalSelection,
  terminalTextOf,
} from '../../../infra/dom/nativeSelection';
import { getLatches, pressKey } from '../../../infra/dom/keyLatch';
import { noteFocus } from '../../../infra/dom/chromeTab';
import { PANE_SURFACE } from '../../../infra/dom/terminalDom';
import { copiedMessage, copyAndSay, type CopyNotice } from '../../../infra/clipboard';
import { isModelPaneId, realId, type PaneId } from '../../../domain/ids';
import { TmuxOp } from '../../../domain/commands';
import { withoutControls } from '../../../domain/textEscapes';
import { isRealFormControl } from './keyFormatting';
import { claimTypedText } from './modalAndCopyKeys';
import type { ImageUpload } from './imageUpload';
import type { ContextView } from '../../contextView';
import { overlayPaneId, ownerIsDrawn, type KeyContext } from '../../selectors/keyboard';

/** The pane the hidden input types into: the float or dock holding the keyboard, else the active one. */
function inputPaneId(keys: KeyContext): PaneId | null {
  return overlayPaneId(keys.owner) ?? keys.activePaneId;
}

export interface ImeClipboardDeps {
  parent: AnyActorRef;
  keys: ContextView<KeyContext>;
  /** Where pasted images go; absent where there is no upload (the desktop app). */
  imageUpload?: ImageUpload;
}

export function setupImeClipboardAndFocusListeners(deps: ImeClipboardDeps) {
  let isComposing = false;
  let compositionTarget: string | null = null;
  let primaryPointerDown = false;
  let focusFrame: number | null = null;
  let stopped = false;
  let sessionName = deps.keys.get().sessionName;

  /** No element holds the focus: the body, the root, or nothing at all. */
  const nothingFocused = () => {
    const active = document.activeElement;
    return active === null || active === document.body || active === document.documentElement;
  };

  /**
   * The page got the focus with no pane asked for it: a reload, a switch back
   * to the tab, a return to the window. The browser restores whatever element
   * it last had, which may be the body or a chrome control after a re-render
   * dropped the hidden input — and a keystroke from there is typed into
   * nothing. Unless a form control, a frame, a menu or the tree holds the
   * focus, the hidden input takes it for the active pane.
   */
  const reclaimKeyboard = () => {
    const keys = deps.keys.get();
    if (!keys.enabled || ownerIsDrawn(keys.owner) || keys.paletteOpen || keys.sessionMenuOpen)
      return;
    if (touchIsPrimary() || primaryPointerDown || hasNativeSelection()) return;
    const active = document.activeElement as HTMLElement | null;
    if (active === getMobileInput()) return;
    if (
      isRealFormControl(active) ||
      active?.isContentEditable ||
      active?.closest('iframe, [role="menu"]')
    )
      return;
    const paneId = realId(inputPaneId(keys));
    if (paneId === null) return;
    focusKeyboardInput(paneId);
  };
  const handleVisible = () => {
    if (document.visibilityState === 'visible') reclaimKeyboard();
  };

  // React can still be removing the old editor when keyboard ownership
  // changes. Check after it settles; another control receiving focus wins.
  const reclaimAfterRender = () => {
    if (focusFrame !== null) return;
    focusFrame = window.requestAnimationFrame(() => {
      focusFrame = null;
      if (nothingFocused()) reclaimKeyboard();
    });
  };

  const syncKeyboardInputTarget = () => {
    const keys = deps.keys.get();
    setKeyboardInputTarget(inputPaneId(keys));
    if (keys.sessionName !== sessionName) {
      sessionName = keys.sessionName;
      // A pane change can retain an IME commit's original pane, but a new
      // session cannot use the previous session's unfinished composition.
      retireMobileComposition();
    }
    if (!keys.enabled || keys.paletteOpen || keys.sessionMenuOpen || touchIsPrimary()) return;
    if (nothingFocused()) reclaimKeyboard();
    else if (isRealFormControl(document.activeElement)) reclaimAfterRender();
  };

  const handleFocusOut = (event: FocusEvent) => {
    if (!event.relatedTarget && !touchIsPrimary() && isRealFormControl(event.target)) {
      // Let the browser finish the focus change, but reclaim before another
      // input event: a composition can start before the next frame.
      queueMicrotask(() => {
        if (!stopped && nothingFocused()) reclaimKeyboard();
      });
    }
  };

  const cleanupKeyboardInput = setupMobileKeyboard((typed, paneId) => {
    const keys = deps.keys.get();
    if (!keys.enabled || keys.sessionMenuOpen || ownerIsDrawn(keys.owner)) return false;
    let text = claimTypedText(typed, deps.parent, keys);
    if (!text) return false;
    const { ctrl, alt } = getLatches();
    const latched = ctrl !== 'off' || alt !== 'off';
    if (latched) {
      const [first, ...rest] = [...text];
      if (first) pressKey(first);
      text = rest.join('');
      if (!text) return false;
    }
    const textTarget =
      paneId === null ? deps.keys.get().target : (realId(paneId) ?? deps.keys.get().sessionName);
    deps.parent.send({ type: 'DISPATCH_OP', op: TmuxOp.SendText({ target: textTarget, text }) });
    return text === typed && !latched && !keys.ask;
  });

  const handleCompositionStart = (event: CompositionEvent) => {
    // The hidden editor handles its own composition. For its keydowns the
    // browser's isComposing flag is enough; a missing end event must not
    // suspend Enter and other terminal keys indefinitely.
    if (
      event.target === getMobileInput() ||
      isRealFormControl(event.target) ||
      deps.keys.get().sessionMenuOpen
    ) {
      isComposing = false;
      compositionTarget = null;
      return;
    }
    isComposing = true;
    compositionTarget = deps.keys.get().target;
  };

  const handleCompositionEnd = (event: CompositionEvent) => {
    isComposing = false;
    if (isRealFormControl(event.target)) {
      compositionTarget = null;
      return;
    }
    const target = compositionTarget ?? deps.keys.get().target;
    compositionTarget = null;
    if (!deps.keys.get().enabled || deps.keys.get().sessionMenuOpen) return;
    if (event.target === getMobileInput()) return;

    const composedText = claimTypedText(event.data ?? '', deps.parent, deps.keys.get());
    if (!composedText) return;
    deps.parent.send({
      type: 'DISPATCH_OP',
      op: TmuxOp.SendText({ target, text: composedText }),
    });
  };

  const handlePaste = (event: ClipboardEvent) => {
    const keys = deps.keys.get();
    if (!keys.enabled) return;
    if (isRealFormControl(event.target)) return;
    event.preventDefault();
    resetMobilePrediction();
    if (keys.sessionMenuOpen) return;
    // Filtered here as well as in the command: a clipboard of nothing but
    // controls is no paste at all, rather than an empty command.
    const text = withoutControls(event.clipboardData?.getData('text/plain') ?? '');
    if (text) {
      pasteText(keys.target, text);
      return;
    }
    if (!event.clipboardData) return;
    const target = realId(keys.focusPaneId);
    if (event.clipboardData.files.length > 0)
      deps.imageUpload?.send(event.clipboardData.files, target, 'paste');
    else deps.imageUpload?.sendClipboard(target);
  };

  const pasteText = (target: string, text: string) => {
    deps.parent.send({ type: 'DISPATCH_OP', op: TmuxOp.PasteText({ target, text }) });
  };
  const say = (notice: CopyNotice) => deps.parent.send({ type: 'NOTIFY', ...notice });

  /**
   * The browser's own copy of a selection over terminal text (Cmd+C, the Edit
   * menu): the text as the terminal holds it, the copied cells blink, and the
   * same "Copied N characters" every other copy says.
   */
  const handleCopy = (event: ClipboardEvent) => {
    // A copy the app made (copyAndSay) has already put its own text on the event.
    if (event.defaultPrevented || !event.clipboardData) return;
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return;
    const range = selection.getRangeAt(0);
    const text = terminalTextOf(range);
    if (text === null) return;
    event.preventDefault();
    event.clipboardData.setData('text/plain', text);
    flashCopiedRange(range);
    say({ kind: 'info', text: copiedMessage(text) });
  };

  /** Copy a selection by key (copy mode's `y`, Cmd+C) and say how much went. */
  const copySelection = (text: string) => void copyAndSay(text, null, say);

  // What the last release copied, so the same selection is not copied again
  // until it has gone and come back.
  let copiedOnSelect: string | null = null;
  const copyOnSelect = () => {
    if (!deps.keys.get().enabled || touchIsPrimary()) return;
    const selected = terminalSelection();
    if (!selected) {
      copiedOnSelect = null;
      return;
    }
    if (selected.text === copiedOnSelect) return;
    const { text } = selected;
    copiedOnSelect = text;
    void copyAndSay(text, null, say).then((copied) => {
      // Nothing was copied, so the same selection released again tries again.
      if (!copied && copiedOnSelect === text) copiedOnSelect = null;
    });
  };
  const handleMouseUp = (event: MouseEvent) => {
    if (event.button !== 0) return;
    copyOnSelect();
  };
  // The selection going — a key cleared it, a click collapsed it — frees the
  // same text to be copied again when it is selected again.
  const handleSelectionChange = () => {
    if (copiedOnSelect !== null && !hasNativeSelection()) copiedOnSelect = null;
  };

  const restoreKeyboardFocus = (byPointer: boolean) => {
    if (touchIsPrimary() || hasNativeSelection()) return;
    const active = document.activeElement as HTMLElement | null;
    if (byPointer && active?.matches?.('[role="tab"], [role="tablist"]')) {
      const paneId = realId(deps.keys.get().activePaneId);
      if (paneId === null) return;
      focusKeyboardInput(paneId);
      return;
    }
    const pane = active?.closest?.(
      byPointer ? '[data-pane-id][tabindex]' : PANE_SURFACE,
    ) as HTMLElement | null;
    if (!pane || pane !== active) return;
    const paneId = realId(isModelPaneId(pane.dataset.paneId) ? pane.dataset.paneId : null);
    if (paneId === null) return;
    focusKeyboardInput(paneId);
  };

  const handlePointerDown = (event: PointerEvent) => {
    if (event.button === 0) primaryPointerDown = true;
  };
  const handlePointerCancel = () => {
    primaryPointerDown = false;
  };
  const handleFocusIn = (event: FocusEvent) => {
    noteFocus(event.target, primaryPointerDown);
    if (!primaryPointerDown) restoreKeyboardFocus(false);
  };
  const handlePointerUp = () => {
    primaryPointerDown = false;
    restoreKeyboardFocus(true);
  };

  window.addEventListener('pointerdown', handlePointerDown, true);
  window.addEventListener('pointercancel', handlePointerCancel);
  window.addEventListener('pointerup', handlePointerUp);
  window.addEventListener('focusin', handleFocusIn);
  window.addEventListener('focusout', handleFocusOut);
  window.addEventListener('focus', reclaimKeyboard);
  document.addEventListener('visibilitychange', handleVisible);
  window.addEventListener('compositionstart', handleCompositionStart);
  window.addEventListener('compositionend', handleCompositionEnd);
  window.addEventListener('paste', handlePaste);
  window.addEventListener('copy', handleCopy);
  window.addEventListener('mouseup', handleMouseUp);
  document.addEventListener('selectionchange', handleSelectionChange);

  const cleanup = () => {
    stopped = true;
    if (focusFrame !== null) window.cancelAnimationFrame(focusFrame);
    cleanupKeyboardInput();
    window.removeEventListener('focusin', handleFocusIn);
    window.removeEventListener('focusout', handleFocusOut);
    window.removeEventListener('focus', reclaimKeyboard);
    document.removeEventListener('visibilitychange', handleVisible);
    window.removeEventListener('pointerup', handlePointerUp);
    window.removeEventListener('pointerdown', handlePointerDown, true);
    window.removeEventListener('pointercancel', handlePointerCancel);
    window.removeEventListener('compositionstart', handleCompositionStart);
    window.removeEventListener('compositionend', handleCompositionEnd);
    window.removeEventListener('paste', handlePaste);
    window.removeEventListener('copy', handleCopy);
    window.removeEventListener('mouseup', handleMouseUp);
    document.removeEventListener('selectionchange', handleSelectionChange);
  };

  return {
    isComposing: () => isComposing,
    copySelection,
    /** A key cleared the selection: the same text copies again when selected again. */
    noteSelectionCleared: () => {
      copiedOnSelect = null;
    },
    syncKeyboardInputTarget,
    cleanup,
  };
}
