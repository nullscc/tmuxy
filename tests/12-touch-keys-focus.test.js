/**
 * A tap on the phone key row never changes who has the keyboard
 * (components/phone/KeyRow.tsx): the hidden input keeps the focus through
 * ctrl, tab and an arrow, and a key typed after them reaches the pane with
 * the latch applied. WebKit moves the focus on a touch whatever a handler
 * prevents, so the row puts it back; the layout itself is tests/12-touch.test.js.
 */

const {
  PHONE,
  phoneContext,
  typeOnVirtualKeyboard,
  keyRowCentre,
  waitForPhoneGrid,
} = require('./helpers/phone');
const { describeE2E, waitForCondition, waitForShellPrompt } = require('./helpers');
const { tmuxExec } = require('./helpers/tmux-socket');
const { waitForMonitorGone } = require('./helpers/monitor');

describeE2E(
  'Phone width (390px) with a touchscreen: the key row leaves the keyboard where it is',
  { context: phoneContext(PHONE) },
  (ctx) => {
    test('individual letters and Enter reach tmux after interrupted mobile composition and a session switch', async () => {
      const next = `tmuxy_input_resume_${Date.now()}`;
      tmuxExec(`new-session -d -s ${next}`);
      try {
        await ctx.setupPage();
        const { page } = ctx;
        const input = page.locator('input[data-keyboard-target]');
        const activePane = () => page.evaluate(() => window.app.view().activePaneId);
        const phrase = 'use phone width';
        await waitForPhoneGrid(page);

        async function openKeyboard() {
          const focused = () => input.evaluate((el) => el === document.activeElement);
          if (!(await focused())) await page.locator('[data-key-row="⌨"]').tap();
          await waitForCondition(
            page,
            focused,
            5000,
            'the terminal input to own the phone keyboard',
          );
        }

        // Simulate the IME starting and forgetting the final compositionend.
        // Text after this boundary uses the real focused editor and browser input.
        const abandonComposition = () =>
          input.evaluate((el) => {
            el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
            el.dispatchEvent(
              new InputEvent('input', {
                bubbles: true,
                data: 'preedit',
                inputType: 'insertCompositionText',
                isComposing: true,
              }),
            );
          });

        async function typeAndSeeOutput() {
          for (const letter of phrase) await page.keyboard.insertText(letter);
          await page.keyboard.insertText("'");
          await page.keyboard.press('Enter');
          await waitForCondition(
            page,
            () =>
              page.evaluate((expected) => {
                const frame = document.querySelector('.phone-pty').getBoundingClientRect();
                return [...document.querySelectorAll('.pane-active .terminal-line')].some(
                  (line) => {
                    if (line.textContent.trim() !== expected) return false;
                    const r = line.getBoundingClientRect();
                    const x = Math.max(r.left, frame.left) + 5;
                    const y = r.top + r.height / 2;
                    return (
                      r.width > 0 &&
                      r.height > 0 &&
                      r.top >= frame.top &&
                      r.bottom <= Math.min(frame.bottom, window.innerHeight) &&
                      line.contains(document.elementFromPoint(x, y))
                    );
                  },
                );
              }, `<${phrase}>`),
            8000,
            'the shell to print the exact line from the individual phone keystrokes',
          );
        }

        await openKeyboard();
        await page.keyboard.insertText("printf '<%s>\\n' '");
        await abandonComposition();
        await typeAndSeeOutput();

        const oldPane = await activePane();
        await abandonComposition();
        await page.locator('.phone-pty .statusline-session').tap();
        await page.locator(`[data-session-name="${next}"]`).tap();
        await waitForCondition(
          page,
          async () => {
            const pane = await activePane();
            return pane !== null && pane !== oldPane;
          },
          10000,
          'the other session to put a different shell on screen',
        );
        await waitForShellPrompt(page);
        await openKeyboard();
        await page.keyboard.insertText("printf '<%s>\\n' '");
        await typeAndSeeOutput();
      } finally {
        try {
          ctx.session.runAsOperator(`kill-session -t ${next}`);
        } catch {
          // The session may have finished already.
        }
        await waitForMonitorGone(next);
      }
    });

    test('ctrl, tab and an arrow keep the focus on the input, and the latch lands on the next typed key', async () => {
      await ctx.setupPage();
      await waitForPhoneGrid(ctx.page);

      const tap = async (label) => {
        const at = await keyRowCentre(ctx.page, label);
        await ctx.page.touchscreen.tap(at.x, at.y);
      };
      const focusedTag = () => ctx.page.evaluate(() => document.activeElement?.tagName);
      const screenLines = () =>
        ctx.page.evaluate(() =>
          [...document.querySelectorAll('.pane-active .terminal-line')]
            .map((l) => l.textContent.trimEnd())
            .filter((t) => t.length > 0),
        );
      // Chromium keeps the focus where it is; WebKit moves it to the touched
      // button unless the touch was stopped at touchstart. Do what WebKit does.
      await ctx.page.evaluate(() => {
        window.addEventListener('touchstart', (e) => {
          if (!e.defaultPrevented) e.target.closest('button')?.focus();
        });
      });

      await tap('⌨');
      await waitForCondition(
        ctx.page,
        async () => (await focusedTag()) === 'INPUT',
        5000,
        'the ⌨ key to open the keyboard',
      );

      // A short prompt, so a typed line never wraps.
      await typeOnVirtualKeyboard(ctx.page, "PS1='$ '");
      await ctx.page.keyboard.press('Enter');
      await waitForCondition(
        ctx.page,
        async () => (await screenLines()).at(-1) === '$',
        5000,
        'the short prompt',
      );
      await typeOnVirtualKeyboard(ctx.page, 'echo LATCH_KEPT');
      await waitForCondition(
        ctx.page,
        async () => (await screenLines()).at(-1) === '$ echo LATCH_KEPT',
        5000,
        'the typed text on the prompt line',
      );

      // ctrl latched, locked, let go; then tab and an arrow: each leaves the
      // keyboard on the input, and the typed text is where it was.
      for (const label of ['ctrl', 'ctrl', 'ctrl', 'tab', '↓']) {
        await tap(label);
        expect(await focusedTag()).toBe('INPUT');
      }
      expect((await screenLines()).at(-1)).toBe('$ echo LATCH_KEPT');

      // A latched ctrl takes the next typed key: ctrl+u clears the line.
      await tap('ctrl');
      expect(await focusedTag()).toBe('INPUT');
      await typeOnVirtualKeyboard(ctx.page, 'u');
      await waitForCondition(
        ctx.page,
        async () => (await screenLines()).at(-1) === '$',
        5000,
        'ctrl+u to clear the line',
      );
    }, 120000);
  },
);
