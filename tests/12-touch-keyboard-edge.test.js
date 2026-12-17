const { describeE2E, waitForCondition } = require('./helpers');
const { PHONE, phoneContext, waitForPhoneGrid } = require('./helpers/phone');
const { hideKeyboard, showKeyboard } = require('./helpers/keyboard-mock');

describeE2E(
  'Phone keyboard meets the direction toolbar',
  { context: phoneContext(PHONE) },
  (ctx) => {
    test('the bottom of the keys stays visible and tappable until the keyboard goes away', async () => {
      await ctx.setupPage();
      const { page } = ctx;
      await waitForPhoneGrid(page);

      // Use the installed app's actual edge-band styles and give Chromium the
      // home indicator inset a phone reports. Headless Chromium runs in a tab.
      const inset = 24;
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { bottom: inset } });
      await cdp.detach();
      await page.evaluate(() => {
        const installed = [...document.styleSheets]
          .flatMap((sheet) => [...sheet.cssRules])
          .find((rule) => rule.conditionText === '(display-mode: standalone)');
        installed.media.mediaText = 'all';
      });

      const keyboardKey = page.locator('[data-key-row="⌨"]');
      const keyboardFocused = () =>
        page.locator('input[data-keyboard-target]').evaluate((el) => document.activeElement === el);
      const keyboardHeight = 280;
      const edge = PHONE.height - keyboardHeight;

      async function waitForHomeIndicator() {
        await waitForCondition(
          page,
          () =>
            page.evaluate(
              ({ height, inset }) => {
                const keys = document.querySelector('.key-row').getBoundingClientRect();
                const band = document.querySelector('.edge-band-bottom');
                return (
                  Math.abs(keys.bottom - (height - inset)) < 1 &&
                  document.elementFromPoint(keys.width / 2, height - 2) === band
                );
              },
              { height: PHONE.height, inset },
            ),
          5000,
          'the home indicator band below the toolbar',
        );
      }

      function waitForKeysAt(edge, mode) {
        return waitForCondition(
          page,
          () =>
            page.evaluate((edge) => {
              const row = document.querySelector('.key-row');
              if (Math.abs(row.getBoundingClientRect().bottom - edge) >= 1) return false;
              const bottomKeys = [...row.querySelectorAll('button')].filter(
                (key) => Math.abs(key.getBoundingClientRect().bottom - edge) < 1,
              );
              if (!bottomKeys.length) return false;
              let arrow;
              for (const key of bottomKeys) {
                const box = key.getBoundingClientRect();
                const x = box.left + box.width / 2;
                const y = box.bottom - 2;
                if (
                  box.width <= 0 ||
                  box.height <= 2 ||
                  box.left < 0 ||
                  box.right > window.innerWidth ||
                  !key.contains(document.elementFromPoint(x, y))
                ) {
                  return false;
                }
                if (key.matches('[data-arrow]')) arrow = { x, y };
              }
              return arrow;
            }, edge),
          5000,
          `every bottom key to touch the keyboard edge and receive taps (resizes-${mode})`,
        );
      }

      await waitForHomeIndicator();
      for (const mode of ['layout', 'visual']) {
        await keyboardKey.tap();
        await waitForCondition(page, keyboardFocused, 5000, 'the terminal keyboard to open');
        if (mode === 'layout') await page.setViewportSize({ width: PHONE.width, height: edge });
        else await showKeyboard(page, keyboardHeight);

        const arrow = await waitForKeysAt(edge, mode);
        await page.touchscreen.tap(arrow.x, arrow.y);
        await waitForCondition(
          page,
          keyboardFocused,
          5000,
          'the keyboard to stay open after the tap',
        );

        // Blur first: the inset is restored when the viewport returns, not at
        // the start of the native keyboard's dismissal animation.
        await keyboardKey.tap();
        await waitForCondition(
          page,
          async () => !(await keyboardFocused()),
          5000,
          'the terminal keyboard to close',
        );
        const halfway = PHONE.height - keyboardHeight / 2;
        if (mode === 'layout') await page.setViewportSize({ width: PHONE.width, height: halfway });
        else await showKeyboard(page, keyboardHeight / 2);
        await waitForKeysAt(halfway, mode);

        if (mode === 'layout') await page.setViewportSize(PHONE);
        else await hideKeyboard(page);
        await waitForHomeIndicator();
      }
    });
  },
);
