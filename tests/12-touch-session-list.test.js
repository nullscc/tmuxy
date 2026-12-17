/** The phone can reach the real session picker without its status line or a modifier key. */
const { describeE2E, waitForCondition } = require('./helpers');
const { PHONE, phoneContext, openPhoneSheet, waitForPhoneGrid } = require('./helpers/phone');
const { tmuxExec } = require('./helpers/tmux-socket');
const { waitForMonitorGone } = require('./helpers/monitor');

async function waitForTappable(page, locator, description) {
  await locator.waitFor({ state: 'visible' });
  await waitForCondition(
    page,
    () =>
      locator.evaluate((element) => {
        const box = element.getBoundingClientRect();
        const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
        return (
          box.width > 0 &&
          box.height > 0 &&
          box.left >= 0 &&
          box.top >= 0 &&
          box.right <= window.innerWidth &&
          box.bottom <= window.innerHeight &&
          element.contains(hit)
        );
      }),
    10000,
    description,
  );
}

describeE2E('Session switching on a phone', { context: phoneContext(PHONE) }, (ctx) => {
  test('Menu → Session → List opens the filterable picker and switches without a reload', async () => {
    const target = `phone_picker_${Date.now()}`;
    tmuxExec(`new-session -d -s ${target} -n PickerDestination`);
    try {
      await ctx.setupPage();
      const { page } = ctx;
      await waitForPhoneGrid(page);
      await page.evaluate(() => {
        window.phonePickerDocument = true;
      });
      const picker = page.getByRole('dialog', { name: 'Switch session', exact: true });
      const filter = picker.getByRole('combobox', { name: 'Filter sessions' });
      const sessionRow = (name) => picker.locator(`[role="option"][data-session-name="${name}"]`);
      const status = page.locator('.phone-pty .statusline-session');

      const waitForPickerWithoutSearch = async () => {
        await waitForTappable(page, filter, 'the picker filter within the phone screen');
        const editableFocused = await page.evaluate(() =>
          document.activeElement?.matches('input, textarea, [contenteditable="true"]'),
        );
        expect(editableFocused).toBe(false);
      };

      await status.tap();
      await waitForPickerWithoutSearch();
      await page.keyboard.press('Escape');
      await picker.waitFor({ state: 'hidden' });

      await openPhoneSheet(page);
      await page.getByRole('menuitem', { name: 'Session', exact: true }).tap();
      const list = page.getByRole('menuitem', { name: 'List', exact: true });
      const icon = list.locator('svg[data-icon]');
      await waitForTappable(page, list, 'the List row within the phone menu');
      await icon.waitFor({ state: 'visible', timeout: 5000 });
      const listIcon = await icon.boundingBox();
      const newIcon = await page
        .getByRole('menuitem', { name: 'New Session' })
        .locator('svg')
        .boundingBox();
      expect(listIcon.width).toBeGreaterThan(0);
      expect(listIcon.height).toBeGreaterThan(0);
      expect(newIcon).not.toBeNull();
      expect(listIcon.x).toBeCloseTo(newIcon.x, 0);
      await list.tap();
      await page.getByTestId('phone-bottom').waitFor({ state: 'hidden' });
      await waitForPickerWithoutSearch();
      await waitForTappable(page, sessionRow(ctx.session.name), 'the starting session in the list');

      await filter.tap();
      await waitForCondition(
        page,
        () => filter.evaluate((input) => document.activeElement === input),
        5000,
        'the filter to take focus only after tapping it',
      );
      await page.keyboard.insertText(target);
      await sessionRow(ctx.session.name).waitFor({ state: 'detached' });
      await waitForTappable(page, sessionRow(target), 'the filtered destination session');
      await sessionRow(target).tap();
      await picker.waitFor({ state: 'hidden' });

      const destination = page.getByText('PickerDestination', { exact: true });
      await waitForTappable(page, destination, 'the destination session’s tab');
      await waitForCondition(
        page,
        () =>
          page.evaluate(
            (name) =>
              window.phonePickerDocument === true &&
              new URL(location.href).searchParams.get('session') === name,
            target,
          ),
        10000,
        'the new session on the original page',
      );

      // The existing status-line entry point still opens the same picker.
      await status.tap();
      await waitForTappable(
        page,
        sessionRow(ctx.session.name),
        'the original session in the picker',
      );
      await sessionRow(ctx.session.name).tap();
      await picker.waitFor({ state: 'hidden' });
      await destination.waitFor({ state: 'hidden' });
    } finally {
      try {
        ctx.session.runAsOperator(`kill-session -t ${target}`);
      } catch {
        // The session may have gone during teardown.
      }
      await waitForMonitorGone(target);
    }
  }, 120000);
});
