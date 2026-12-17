/** Candidate confirmation must not retype a word the phone already sent. */
const {
  describeE2E,
  waitForKeyboardFocus,
  waitForShellPrompt,
  waitForTerminalText,
} = require('./helpers');
const { PHONE, phoneContext, waitForPhoneGrid } = require('./helpers/phone');

describeE2E('Phone predictive text', { context: phoneContext(PHONE) }, (ctx) => {
  test('accepting a prediction with Space leaves one word and keeps subsequent spaces and Chinese', async () => {
    await ctx.setupPage();
    const { page } = ctx;
    await waitForPhoneGrid(page);
    await page.getByRole('button', { name: 'Toggle keyboard (hold to write and send)' }).tap();
    await waitForKeyboardFocus(page);

    const cdp = await page.context().newCDPSession(page);
    const insert = (text) => cdp.send('Input.insertText', { text });
    const compose = (text, replaceLength = 0) =>
      cdp.send('Input.imeSetComposition', {
        text,
        selectionStart: text.length,
        selectionEnd: text.length,
        ...(replaceLength && { replacementStart: 0, replacementEnd: replaceLength }),
      });
    const scope = '.pane-active';

    try {
      // The reader joins the marker at runtime and prints the received bytes:
      // the command echo and wide-glyph continuation cells cannot fool it.
      await insert(`clear; python3 -c 'print("RE"+"ADY"); print("<"+input().encode().hex()+">")'`);
      await page.keyboard.press('Enter');
      await waitForTerminalText(page, 'READY', 10000, { scope });

      // Model the native keyboard's ordinary letter inputs, then the whole
      // candidate composition and its confirmation with a trailing space.
      for (const letter of 'hello') await insert(letter);
      await compose('hello', 'hello'.length);
      await insert('hello ');

      // The same word typed again really is a new word; the following
      // ordinary space is not candidate confirmation.
      for (const letter of 'hello') await insert(letter);
      await insert(' ');
      await compose('zhongwen');
      await insert('中文');
      await page.keyboard.press('Enter');

      const hex = Buffer.from('hello hello 中文', 'utf8').toString('hex');
      await waitForTerminalText(page, `<${hex}>`, 10000, { scope });
      await waitForShellPrompt(page);
    } finally {
      await cdp.detach();
    }
  }, 90000);
});
