/** The phone's Shift must reach a terminal program as part of the arrow chord. */
const path = require('path');
const {
  describeE2E,
  waitForKeyboardFocus,
  waitForShellPrompt,
  waitForTerminalText,
} = require('./helpers');
const { PHONE, phoneContext, typeOnVirtualKeyboard, waitForPhoneGrid } = require('./helpers/phone');

const KEY_BYTES = path.join(__dirname, 'helpers', 'key-bytes.py');

describeE2E('Phone key row: Shift', { context: phoneContext(PHONE) }, (ctx) => {
  test('tapping and locking Shift sends modified arrows without losing keyboard focus', async () => {
    await ctx.setupPage();
    const { page } = ctx;
    await waitForPhoneGrid(page);

    const key = (name) => page.getByRole('button', { name, exact: true });
    const shift = key('Shift');
    await key('Toggle keyboard (hold to write and send)').tap();
    await waitForKeyboardFocus(page);
    await typeOnVirtualKeyboard(page, `clear; python3 "${KEY_BYTES}" ask`);
    await page.keyboard.press('Enter');
    await waitForTerminalText(page, 'READY');

    await shift.tap();
    await key('Right').tap();
    await waitForTerminalText(page, 'key1 [ESC[1;2C]');
    await key('Right').tap();
    await waitForTerminalText(page, 'key2 [ESC[C]');

    // Two taps lock Shift across multiple arrows; the next tap unlocks it.
    await shift.tap();
    await shift.tap();
    for (const [number, direction, suffix] of [
      [3, 'Left', 'D'],
      [4, 'Up', 'A'],
      [5, 'Down', 'B'],
    ]) {
      await key(direction).tap();
      await waitForTerminalText(page, `key${number} [ESC[1;2${suffix}]`);
    }
    await shift.tap();
    await key('Right').tap();
    await waitForTerminalText(page, 'key6 [ESC[C]');

    await waitForKeyboardFocus(page);
    await page.keyboard.press('q');
    await waitForTerminalText(page, 'DONE');
    await waitForShellPrompt(page);
  });
});
