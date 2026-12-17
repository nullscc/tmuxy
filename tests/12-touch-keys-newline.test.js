/**
 * A phone's ⏎ must reach an editor as a newline chord, not the same bytes
 * as the physical Enter that submits a draft.
 */
const path = require('path');
const {
  describeE2E,
  getTerminalText,
  waitForCondition,
  waitForShellPrompt,
  waitForTerminalText,
} = require('./helpers');
const { PHONE, phoneContext, typeOnVirtualKeyboard, waitForPhoneGrid } = require('./helpers/phone');
const { tmuxOlderThan } = require('./helpers/tmux-socket');

const KEY_BYTES = path.join(__dirname, 'helpers', 'key-bytes.py');

describeE2E('Phone key row: newline', { context: phoneContext(PHONE) }, (ctx) => {
  test('tapping ⏎ sends Alt+Enter in both terminal modes; physical Enter still sends Return', async () => {
    await ctx.setupPage();
    const { page } = ctx;
    await waitForPhoneGrid(page);

    await page.getByRole('button', { name: 'Toggle keyboard (hold to write and send)' }).tap();
    const newline = page.locator('button[data-item="core.phone.key.enter"]');

    for (const [mode, bytes] of [
      ['', 'ESCCR'],
      // Through tmux 3.4, Alt+Enter keeps its classic encoding even when asked.
      ['ask', tmuxOlderThan(3, 5) ? 'ESCCR' : 'ESC[13;3u'],
    ]) {
      await typeOnVirtualKeyboard(page, `clear; python3 "${KEY_BYTES}" ${mode}`);
      await page.keyboard.press('Enter');
      await waitForCondition(
        page,
        async () => {
          const screen = await getTerminalText(page);
          return screen.includes('READY') && !screen.includes('DONE');
        },
        15000,
        'the new key reader after clear removed the previous run',
      );

      // tap() waits for a visible, unobscured button that receives pointer events.
      await newline.tap();
      await waitForTerminalText(page, `key1 [${bytes}]`);

      await page.keyboard.press('Enter');
      await waitForTerminalText(page, 'key2 [CR]');
      await page.keyboard.press('q');
      await waitForTerminalText(page, 'DONE');
      await waitForShellPrompt(page);
    }
  });
});
