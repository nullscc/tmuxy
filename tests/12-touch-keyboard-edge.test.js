const { describeE2E, waitForCondition } = require('./helpers');
const { PHONE, phoneContext, waitForPhoneGrid } = require('./helpers/phone');
const { hideKeyboard, showKeyboard } = require('./helpers/keyboard-mock');

describeE2E(
  'Phone keyboard meets the direction toolbar',
  { context: phoneContext(PHONE) },
  (ctx) => {
    test('the bottom of the keys stays visible and tappable with or without the keyboard', async () => {
      await ctx.setupPage();
      const { page } = ctx;
      await waitForPhoneGrid(page);

      const cdp = await page.context().newCDPSession(page);
      const keyboardKey = page.locator('[data-key-row="⌨"]');
      const keyboardFocused = () =>
        page.locator('input[data-keyboard-target]').evaluate((el) => document.activeElement === el);
      const keyboardHeight = 280;

      function waitForKeysAt(edge, state, inset = 0) {
        let last;
        return waitForCondition(
          page,
          async () => {
            last = await page.evaluate(
              ({ edge, inset }) => {
                const row = document.querySelector('.key-row');
                const rowBox = row.getBoundingClientRect();
                if (Math.abs(rowBox.bottom - edge) >= 1) return { bottom: rowBox.bottom };
                const bottomKeys = [...row.querySelectorAll('button')].filter(
                  (key) => Math.abs(key.getBoundingClientRect().bottom - edge) < 1,
                );
                let arrow;
                for (const key of bottomKeys) {
                  const box = key.getBoundingClientRect();
                  const x = box.left + box.width / 2;
                  const y = box.bottom - 2;
                  const hit = document.elementFromPoint(x, y);
                  if (
                    box.width <= 0 ||
                    box.height <= 2 ||
                    box.left < 0 ||
                    box.right > window.innerWidth ||
                    !key.contains(hit)
                  ) {
                    return { key: key.getAttribute('aria-label'), hit: hit?.className, x, y };
                  }
                  if (key.matches('[data-arrow]')) arrow = { x, y };
                }
                if (inset > 0) {
                  const y = edge + inset / 2;
                  for (const key of bottomKeys) {
                    const box = key.getBoundingClientRect();
                    const x = box.left + box.width / 2;
                    const control = document
                      .elementFromPoint(x, y)
                      ?.closest('button,input,a[href],[role="button"]');
                    if (control) return { unsafe: control.getAttribute('aria-label'), x, y };
                  }
                }
                return { arrow, bottomKeys: bottomKeys.length };
              },
              { edge, inset },
            );
            return last.arrow;
          },
          5000,
          () => `the bottom keys to be tappable at y=${edge} (${state}): ${JSON.stringify(last)}`,
        );
      }

      async function exercise(display) {
        for (const inset of [0, 24]) {
          await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { bottom: inset } });
          const restingEdge = PHONE.height - inset;
          const scenario = `${display}, ${inset}px home inset`;
          await waitForKeysAt(restingEdge, `${scenario}, keyboard down`, inset);

          for (const mode of ['layout', 'visual']) {
            const setKeyboardHeight = (height) =>
              mode === 'layout'
                ? page.setViewportSize({ width: PHONE.width, height: PHONE.height - height })
                : height > 0
                  ? showKeyboard(page, height)
                  : hideKeyboard(page);

            await keyboardKey.tap();
            await waitForCondition(page, keyboardFocused, 5000, 'the terminal keyboard to open');
            await setKeyboardHeight(keyboardHeight);
            const state = `${scenario}, resizes-${mode}`;
            const arrow = await waitForKeysAt(PHONE.height - keyboardHeight, `${state}, up`);
            await page.touchscreen.tap(arrow.x, arrow.y);
            await waitForCondition(
              page,
              keyboardFocused,
              5000,
              'the terminal keyboard to stay open after the edge tap',
            );

            // Blur first: restore the inset only when dismissal finishes.
            await keyboardKey.tap();
            await waitForCondition(
              page,
              async () => !(await keyboardFocused()),
              5000,
              'the terminal keyboard to close',
            );
            await setKeyboardHeight(keyboardHeight / 2);
            await waitForKeysAt(PHONE.height - keyboardHeight / 2, `${state}, dismissing`);
            await setKeyboardHeight(0);
            await waitForKeysAt(restingEdge, `${state}, down again`, inset);
          }
        }
      }

      try {
        await exercise('browser');
        // Headless Chromium runs in a tab. Activate the installed app's real
        // stylesheet rules to exercise the standalone edge in the same test.
        await page.evaluate(() => {
          const installed = [...document.styleSheets]
            .flatMap((sheet) => [...sheet.cssRules])
            .find((rule) => rule.conditionText === '(display-mode: standalone)');
          installed.media.mediaText = 'all';
        });
        await exercise('standalone CSS');
      } finally {
        await cdp.detach();
      }
    });
  },
);
