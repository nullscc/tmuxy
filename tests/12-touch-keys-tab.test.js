/** A toolbar tap must deliver a plain horizontal tab to the program in tmux. */
const path = require('path');
const { describeE2E, waitForShellPrompt, waitForTerminalText } = require('./helpers');
const { PHONE, phoneContext, typeOnVirtualKeyboard, waitForPhoneGrid } = require('./helpers/phone');

const KEY_BYTES = path.join(__dirname, 'helpers', 'key-bytes.py');

describeE2E('Phone key row: Tab', { context: phoneContext(PHONE) }, (ctx) => {
  test('tapping Tab sends HT (0x09), distinct from Return, even in an extended-key TUI', async () => {
    await ctx.setupPage();
    const { page } = ctx;
    await waitForPhoneGrid(page);

    await page.getByRole('button', { name: 'Toggle keyboard (hold to write and send)' }).tap();
    await typeOnVirtualKeyboard(page, `clear; python3 "${KEY_BYTES}" ask`);
    await page.keyboard.press('Enter');
    await waitForTerminalText(page, 'READY');

    await page.locator('button[data-item="core.phone.key.tab"]').tap();
    await waitForTerminalText(page, 'key1 [TAB]');
    await page.keyboard.press('Enter');
    await waitForTerminalText(page, 'key2 [CR]');

    await page.keyboard.press('q');
    await waitForTerminalText(page, 'DONE');
    await waitForShellPrompt(page);
  });
});
