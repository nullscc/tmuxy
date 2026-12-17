import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pid } from '../../../test/wire';
import {
  pressKey,
  lastSendCommand,
  spawnKeyboardActor,
} from '../../../machines/actors/__tests__/keyboardHarness';
import {
  focusKeyboardInput,
  getMobileInput,
  markKeyboardTarget,
  retireMobileComposition,
  setKeyboardInputTarget,
  setupMobileKeyboard,
} from '../mobileKeyboard';

const cleanups: Array<() => void> = [];

function register(handler: (text: string, paneId: string | null) => boolean | void) {
  const cleanup = setupMobileKeyboard(handler);
  cleanups.push(cleanup);
  return cleanup;
}

function insertText(text: string, inputType = 'insertText') {
  const input = getMobileInput();
  expect(input).not.toBeNull();
  if (!input) return;
  input.value = text;
  input.dispatchEvent(
    new InputEvent('input', {
      bubbles: true,
      data: text,
      inputType,
    }),
  );
}

describe('mobileKeyboard handler ownership', () => {
  beforeEach(() => {
    cleanups.length = 0;
    const input = getMobileInput();
    if (input) {
      input.value = '';
      input.blur();
    }
  });

  afterEach(() => {
    for (let index = cleanups.length - 1; index >= 0; index -= 1) cleanups[index]();
  });

  it('keeps the newest handler when an older owner cleans up', () => {
    const first = vi.fn();
    const second = vi.fn();
    const cleanupFirst = register(first);
    register(second);
    focusKeyboardInput(pid('%9'));

    cleanupFirst();
    insertText('한');

    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledWith('한', pid('%9'));
  });

  it('stops forwarding and blurs the input when the current owner cleans up', () => {
    const handler = vi.fn();
    const cleanup = register(handler);
    focusKeyboardInput(pid('%3'));

    cleanup();
    insertText('x');

    expect(handler).not.toHaveBeenCalled();
    expect(document.activeElement).not.toBe(getMobileInput());
  });

  it('does not leak a previous pane target into the next owner', () => {
    const cleanupFirst = register(vi.fn());
    setKeyboardInputTarget(pid('%3'));
    cleanupFirst();
    const second = vi.fn();
    register(second);

    insertText('n');

    expect(second).toHaveBeenCalledWith('n', null);
  });
});

describe('keyboard target mark', () => {
  it('says where keys go on the input, set before or after it exists', () => {
    markKeyboardTarget('%4');
    register(() => {});
    expect(getMobileInput()?.dataset.keyboardTarget).toBe('%4');
    markKeyboardTarget('left-sidebar');
    expect(getMobileInput()?.dataset.keyboardTarget).toBe('left-sidebar');
  });
});

describe('the hidden input', () => {
  it('is 16px or more, the size iOS types into without zooming the page', () => {
    const cleanup = setupMobileKeyboard(() => {});
    const input = getMobileInput();
    expect(input).not.toBeNull();
    expect(parseFloat(getComputedStyle(input!).fontSize)).toBeGreaterThanOrEqual(16);
    cleanup();
  });
});

function commitPrediction(text: string) {
  const editor = getMobileInput();
  expect(editor).not.toBeNull();
  editor!.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
  editor!.value = text;
  editor!.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: text }));
}

describe('mobile predictive text', () => {
  const pane = pid('%3');
  const sent = vi.fn<(text: string, paneId: string | null) => boolean>(() => true);

  beforeEach(() => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(pointer: coarse)' }));
    cleanups.length = 0;
    sent.mockClear();
    register(sent);
    focusKeyboardInput(pane);
  });

  afterEach(() => {
    for (const cleanup of cleanups) cleanup();
    vi.unstubAllGlobals();
  });

  const output = () => sent.mock.calls.map(([text]) => text).join('');
  const letters = (word: string) => [...word].forEach((letter) => insertText(letter));

  it('accepts a mobile prediction without resending the typed word', () => {
    letters('hello');
    expect(output()).toBe('hello');

    commitPrediction('hello ');
    insertText('hello '); // Some browsers echo the same commit as input.
    letters('hello');
    insertText(' ');
    commitPrediction('中文');
    insertText('中文');

    expect(output()).toBe('hello hello 中文');
  });

  it('keeps a separator delivered by the input that follows a bare composition commit', () => {
    letters('hello');
    commitPrediction('hello');
    insertText('hello ');
    expect(output()).toBe('hello ');
  });

  it('keeps the separator for an explicit replacement even without compositionend', () => {
    letters('hello');
    getMobileInput()!.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    insertText('hello ', 'insertReplacementText');
    expect(output()).toBe('hello ');
  });

  it('keeps a normal multi-character insertion even when it repeats the current word', () => {
    letters('hello');
    insertText('hello ');
    expect(output()).toBe('hellohello ');
  });

  it('does not reuse the word after Ctrl+C hands control back to the shell', () => {
    const handle = spawnKeyboardActor(pane);
    try {
      focusKeyboardInput(pane);
      letters('hello');
      pressKey({ key: 'c', ctrlKey: true });
      commitPrediction('hello ');
      expect(handle.events).toContainEqual({ type: 'COPY_SELECTION' });
      expect(lastSendCommand(handle.events)).toBe("send-keys -t %3 -l -- 'hello '");
    } finally {
      handle.actor.stop();
    }
  });

  it('does not merge deliberately repeated ordinary input or a desktop composition', () => {
    letters('hello');
    letters('hello');
    insertText(' ');
    letters('hello');
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    commitPrediction('hello ');
    expect(output()).toBe('hellohello hellohello ');
  });

  it('does not reuse a word after a pane or session boundary', () => {
    letters('hello');
    setKeyboardInputTarget(pid('%4'));
    commitPrediction('hello ');
    letters('hello');
    retireMobileComposition();
    commitPrediction('hello ');

    expect(sent.mock.calls.slice(5)).toEqual([
      ['hello ', pid('%4')],
      ...[...'hello'].map((letter) => [letter, pid('%4')]),
      ['hello ', pid('%4')],
    ]);
  });

  it('does not mistake a word consumed by terminal controls for already sent text', () => {
    sent.mockReturnValueOnce(false);
    letters('hi');
    sent.mockClear();
    commitPrediction('hi ');
    expect(output()).toBe('hi ');
  });
});
