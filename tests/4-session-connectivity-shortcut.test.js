/** Desktop session navigation works with the status line completely removed. */
const fs = require('fs');
const path = require('path');
const {
  describeE2E,
  openSession,
  waitForCondition,
  waitForShellPrompt,
  waitForTerminalText,
} = require('./helpers');
const { CONFIG_DIR, CONFIG_URL, startConfigServer } = require('./helpers/config-server');
const { pressPrefixed } = require('./helpers/preview-widget');
const { tmuxExec } = require('./helpers/tmux-socket');

const pageSession = (page) =>
  page.evaluate(() => new URL(window.location.href).searchParams.get('session'));

describeE2E('Keyboard session picker with no status line', {}, (ctx) => {
  test('prefix s lists sessions, Escape returns IME to the shell, and Enter switches without a reload', async () => {
    const { page } = ctx;
    const target = `picker_target_${Date.now()}`;
    const stop = await startConfigServer();
    const switcher = page.getByRole('dialog', { name: 'Switch session', exact: true });
    const filter = switcher.getByRole('combobox', { name: 'Filter sessions' });
    const scope = '.pane-layout-item.pane-active';
    const activePane = () => page.evaluate(() => window.app.view().activePaneId);
    let ime;
    try {
      tmuxExec(`new-session -d -s ${target}`);
      await openSession(page, ctx.session.name, CONFIG_URL);
      await waitForShellPrompt(page);

      await pressPrefixed(page, 'Shift+T');
      const tree = page.locator('.sidebar-column-left');
      const treeSwitcher = page.locator('.sidebar-title-left .sidebar-title-switcher');
      await treeSwitcher.click();
      await filter.waitFor({ state: 'visible' });
      await treeSwitcher.click();
      await switcher.waitFor({ state: 'detached', timeout: 8000 });
      await pressPrefixed(page, 'Shift+T');
      await tree.waitFor({ state: 'hidden' });

      const layout = path.join(CONFIG_DIR, 'ui.toml');
      const status = page.getByTestId('tmux-status-bar');
      const sessionItem = status.locator('.statusline-session');
      await sessionItem.click();
      await filter.waitFor({ state: 'visible' });
      await sessionItem.click();
      await switcher.waitFor({ state: 'detached' });
      await sessionItem.click();
      await filter.waitFor({ state: 'visible' });
      fs.writeFileSync(layout, '[areas."status.right"]\nhide = ["core.status.session"]\n');
      await sessionItem.waitFor({ state: 'detached' });
      await switcher.waitFor({ state: 'detached' });
      await status.locator('.statusline-host').waitFor({ state: 'visible' });

      fs.writeFileSync(
        layout,
        ['left', 'center', 'right']
          .map((side) => `[areas."status.${side}"]\nitems = []\n`)
          .join('\n'),
      );
      await status.waitFor({ state: 'detached' });
      await page.evaluate(() => {
        window.pickerDocument = true;
      });
      const first = await activePane();

      const openPicker = async () => {
        await pressPrefixed(page, 's');
        await filter.waitFor({ state: 'visible', timeout: 8000 });
        await waitForCondition(
          page,
          () => filter.evaluate((input) => document.activeElement === input),
          5000,
          'the visible filter to hold the keyboard',
        );
      };
      await openPicker();
      const visibleBox = await switcher.evaluate((menu) => {
        const box = menu.getBoundingClientRect();
        const tree = document.querySelector('.sidebar-column-left')?.getBoundingClientRect();
        return (
          !(tree && tree.width > 0) &&
          box.width > 80 &&
          box.height > 40 &&
          box.left >= 0 &&
          box.top >= 0 &&
          box.right <= window.innerWidth &&
          box.bottom <= window.innerHeight
        );
      });
      expect(visibleBox).toBe(true);
      for (const key of ['Shift+Tab', 'Tab']) {
        await page.keyboard.press(key);
        await switcher.waitFor({ state: 'detached', timeout: 8000 });
        await openPicker();
      }
      await page.keyboard.type(ctx.session.name);
      await page.keyboard.press('Enter');
      await switcher.waitFor({ state: 'detached' });
      await waitForCondition(
        page,
        async () =>
          (await pageSession(page)) === ctx.session.name && (await activePane()) === first,
        5000,
        'the same session to keep its pane when picked again',
      );

      await openPicker();
      await page.locator(`${scope} [role="log"]`).click({ position: { x: 10, y: 10 } });
      await switcher.waitFor({ state: 'detached' });
      await openPicker();
      await page.keyboard.type('ignored-filter');
      await page.keyboard.press('Escape');
      await switcher.waitFor({ state: 'detached' });

      // Compose in the actual focused editor immediately, without a click;
      // the shell spells the bytes out so render-cell width can't fool this.
      ime = await page.context().newCDPSession(page);
      await ime.send('Input.imeSetComposition', {
        text: 'ceshi',
        selectionStart: 5,
        selectionEnd: 5,
      });
      await ime.send('Input.insertText', { text: '测试' });
      await page.keyboard.press('Home');
      await page.keyboard.type(
        `python3 -c 'import sys; print("<"+sys.argv[1].encode().hex()+">")' `,
      );
      await page.keyboard.press('Enter');
      await waitForTerminalText(page, '<e6b58be8af95>', 15000, { scope });

      await openPicker();
      await page.keyboard.type(target);
      const choice = switcher.locator(`[data-session-name="${target}"]`);
      await choice.waitFor({ state: 'visible' });
      await waitForCondition(
        page,
        () =>
          choice.evaluate((row) => {
            const box = row.getBoundingClientRect();
            return (
              box.height > 8 &&
              row.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
            );
          }),
        5000,
        'the target row to be visible and hit-testable',
      );
      await page.keyboard.press('Enter');
      await waitForCondition(
        page,
        async () => {
          const pane = await activePane();
          return pane && pane !== first && (await pageSession(page)) === target;
        },
        15000,
        'the other session and its new pane on the same page',
      );
      await waitForShellPrompt(page);
      await page.keyboard.insertText('echo PICKED_$((3*7))');
      await page.keyboard.press('Enter');
      await waitForTerminalText(page, 'PICKED_21', 15000, { scope });
      const sameDocument = await page.evaluate(() => window.pickerDocument === true);
      expect(sameDocument).toBe(true);
    } finally {
      try {
        await ime?.detach();
      } finally {
        try {
          await stop();
        } finally {
          try {
            tmuxExec(`kill-session -t ${target}`);
          } catch {
            // Already closed.
          }
        }
      }
    }
  }, 90000);
});
