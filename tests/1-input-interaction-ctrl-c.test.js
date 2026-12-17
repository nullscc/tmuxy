/** Ctrl+C is a terminal interrupt, even at an empty prompt and in a burst. */
const {
  createWindowKeyboard,
  describeE2E,
  getTerminalText,
  openSidebarKeyboard,
  splitPaneKeyboard,
  waitForCondition,
  waitForShellPrompt,
  waitForTerminalText,
} = require('./helpers');
const { tmuxExec } = require('./helpers/tmux-socket');

const ACTIVE = '.pane-layout-item.pane-active';
const DOCK = '[data-testid="right-sidebar-content"]';

async function enter(page, text) {
  await page.keyboard.insertText(text);
  await page.keyboard.press('Enter');
}

async function interrupt(page, count = 1) {
  await page.keyboard.down('Control');
  try {
    for (let i = 0; i < count; i += 1) await page.keyboard.press('c');
  } finally {
    await page.keyboard.up('Control');
  }
}

async function waitForPrompt(page, scope) {
  await waitForCondition(
    page,
    async () => (await getTerminalText(page, { scope })).trimEnd().endsWith('READY>'),
    15000,
    async () => '`READY>` at the cursor: ' + (await getTerminalText(page, { scope })).slice(-120),
  );
}

async function startShell(page, scope, launch) {
  await enter(page, launch);
  // A foreground-shell change is acknowledged by the new shell's actual
  // prompt, and printing from the variable later proves the same one survived.
  await enter(page, "PS1='READY> '; keep=42");
  await waitForPrompt(page, scope);
}

async function showAlive(page, scope, marker) {
  await enter(page, `echo ${marker}_$keep`);
  await waitForTerminalText(page, `${marker}_42`, 15000, { scope });
  await waitForPrompt(page, scope);
}

const paneId = (page) => page.evaluate(() => window.app?.view().activePaneId);
const foreground = (target) =>
  tmuxExec(`display-message -p -t '${target}' '#{pane_current_command}'`).trim();

// CI exercises zsh; a minimal Linux dev environment still has Dash.
const SECOND_SHELL = 'if command -v zsh >/dev/null; then exec zsh -f; else exec dash -i; fi';

describeE2E('Ctrl+C is a terminal interrupt', {}, (ctx) => {
  test('interrupts incomplete and running commands without exiting a split or a tab’s only shell', async () => {
    const { page } = ctx;
    await ctx.setupPage();
    await splitPaneKeyboard(page);
    await waitForShellPrompt(page);
    const before = await paneId(page);
    await startShell(page, ACTIVE, 'exec bash --norc --noprofile');

    await page.keyboard.insertText('false-not-a-command');
    await waitForTerminalText(page, 'false-not-a-command', 15000, { scope: ACTIVE });
    await interrupt(page);
    await showAlive(page, ACTIVE, 'LINE');

    // The old behavior closed Bash immediately at this empty prompt.
    await interrupt(page);
    await showAlive(page, ACTIVE, 'SINGLE');
    await enter(page, 'sleep 100');
    await ctx.session.waitForForeground('sleep');
    await interrupt(page, 12);
    await showAlive(page, ACTIVE, 'BURST');
    await waitForCondition(
      page,
      async () => (await paneId(page)) === before,
      5000,
      'the original split pane to survive',
    );

    await createWindowKeyboard(page);
    await waitForShellPrompt(page);
    const only = await paneId(page);
    expect(only).not.toBe(before);
    await startShell(page, ACTIVE, SECOND_SHELL);
    await interrupt(page, 12);
    await showAlive(page, ACTIVE, 'ONLY');
    await waitForCondition(
      page,
      async () => (await paneId(page)) === only,
      5000,
      'the only pane of the new tab to survive',
    );
    await page.keyboard.press('Control+d');
    await waitForCondition(
      page,
      async () => (await paneId(page)) === before,
      15000,
      'real EOF to close the tab',
    );
  }, 90000);

  test('a rapid Ctrl+C burst reaches the dock shell without stopping the foreground program in the tiled pane', async () => {
    const { page } = ctx;
    await ctx.setupPage();
    const tiled = await paneId(page);
    await enter(page, 'sleep 100');
    await ctx.session.waitForForeground('sleep');

    await openSidebarKeyboard(page, 'right');
    const log = page.locator(`${DOCK} [role="log"]`);
    await log.click();
    await startShell(page, DOCK, 'exec bash --norc --noprofile');
    const dock = `${ctx.session.name}:__sidebar-right`;
    await interrupt(page);
    await showAlive(page, DOCK, 'SINGLE');
    await enter(page, 'sleep 100');
    await waitForCondition(page, () => foreground(dock) === 'sleep', 10000, 'sleep in dock');
    await interrupt(page, 12);
    await showAlive(page, DOCK, 'BURST');
    expect(foreground(tiled)).toBe('sleep');
    await waitForCondition(
      page,
      async () => (await paneId(page)) === tiled,
      5000,
      'the tiled pane to survive',
    );

    await page.locator(`.pane-wrapper[data-pane-id="${tiled}"] [role="log"]`).click();
    await interrupt(page);
    await enter(page, 'echo TILED_$((6*7))');
    await waitForTerminalText(page, 'TILED_42', 15000, { scope: ACTIVE });
  }, 90000);
});
