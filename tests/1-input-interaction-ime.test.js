/**
 * Desktop international keyboard E2E: composed characters through the
 * browser, tmux and the shell.
 */

const {
  describeE2E,
  openSession,
  focusTerminal,
  getTerminalText,
  waitForTerminalText,
  waitForShellPrompt,
  typeInTerminal,
  typeComposedChar,
  typeComposedText,
  pressEnter,
  waitForCondition,
} = require('./helpers');
const { tmuxSideOfSession } = require('./helpers/tmux-side');

describeE2E('Scenario 2c: International Input', {}, (ctx) => {
  test('Chinese composition reaches the terminal on entry and after dismissing the palette', async () => {
    const { page } = ctx;
    // Unlike setupPage and typeInTerminal, this takes no extra click and
    // never brings the window back to the front.
    await openSession(page, ctx.session.name);
    const ime = await page.context().newCDPSession(page);
    const compose = (text) =>
      ime.send('Input.imeSetComposition', {
        text,
        selectionStart: text.length,
        selectionEnd: text.length,
      });

    const receive = async (text, preedit) => {
      await compose(preedit);
      await ime.send('Input.insertText', { text });
      // The composition was the first input on the line. Add a command in
      // front of it and have the shell show the exact bytes, independently
      // of the blank continuation cells for wide CJK glyphs.
      await page.keyboard.press('Home');
      await page.keyboard.type(
        `python3 -c 'import sys; print("<"+sys.argv[1].encode().hex()+">")' `,
      );
      await pressEnter(page);
      await waitForTerminalText(page, `<${Buffer.from(text, 'utf8').toString('hex')}>`, 10000, {
        scope: '.pane-active',
      });
    };

    try {
      await receive('中文测试', 'zhongwenceshi');
      await waitForShellPrompt(page);

      const closePalette = page.getByRole('dialog', { name: 'Command palette' });
      await page.keyboard.press(process.platform === 'darwin' ? 'Meta+K' : 'Control+Shift+K');
      await closePalette.waitFor({ state: 'visible' });
      await closePalette.getByRole('combobox').fill('split');
      await page.keyboard.press('Escape');
      await closePalette.waitFor({ state: 'hidden' });

      // Cancellation and commit use the actual focused editor, not DOM
      // events dispatched on window where they could bypass broken focus.
      await compose('cancelme');
      await compose('');
      await receive('输入正常', 'shuruzhengchang');
    } finally {
      await ime.detach();
    }
  }, 90000);

  test('dead-key, Option, AltGr and IME characters reach the shell as text', async () => {
    await ctx.setupPage();
    await focusTerminal(ctx.page);

    // Three of the four ways a keyboard produces a character arrive wearing
    // flags that read like a command chord (keyCode 229, altKey, ctrl+alt).
    // Forwarded as tmux key names they become ESC-prefixed meta sequences the
    // shell throws away — which is what made diacritics untypable.
    const stamp = Date.now();
    const marker = `<INTL${stamp}:`;
    const payload = 'áéõñçø@€日本語';

    // The shell joins the marker from separate arguments, so the typed
    // command line can never satisfy the output assertion.
    await typeInTerminal(ctx.page, `printf '<%s%s:%s>\\n' IN TL${stamp} `);
    for (const ch of 'áéõñ') await typeComposedChar(ctx.page, ch, 'dead');
    for (const ch of 'çø') await typeComposedChar(ctx.page, ch, 'option');
    for (const ch of '@€') await typeComposedChar(ctx.page, ch, 'altgr');
    await typeComposedText(ctx.page, '日本語');
    await pressEnter(ctx.page);

    // Wide CJK glyphs are rendered with the blank continuation cell tmux emits
    // beside them, so compare the whole output row with whitespace stripped.
    const scope = '.pane-active';
    const squash = (s) => s.replace(/\s+/g, '');
    const expected = `${marker}${payload}>`;
    await waitForCondition(
      ctx.page,
      async () =>
        (await getTerminalText(ctx.page, { scope }))
          .split('\n')
          .some((line) => squash(line) === expected),
      20000,
      // CI has lost this twice with nothing to go on: show what the client
      // drew and what tmux holds, a delivery fault apart from a drawing one.
      async () =>
        `the shell to print "${expected}" on its own line. Client screen: ` +
        `${JSON.stringify((await getTerminalText(ctx.page)).trim().slice(-300))}\n` +
        (await tmuxSideOfSession(ctx.page)),
    );
    await waitForTerminalText(ctx.page, marker, 20000, { scope });
  }, 90000);
});
