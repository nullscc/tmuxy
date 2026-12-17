/**
 * Session & Connectivity E2E Tests (the last pane closing)
 *
 * When the last pane of the attached session exits, the session is gone and
 * tmux closes the app's client. The app shows its detached overlay, which must
 * not offer the session that just ended, and must offer a new one: before the
 * fix it listed the dead session as current and had no way to start another.
 */

const {
  clickMenuItem,
  describeE2E,
  focusPage,
  openSession,
  typeInTerminal,
  pressEnter,
  waitForPaneCount,
  waitForShellPrompt,
  waitForTerminalText,
  splitPaneKeyboard,
  waitForCondition,
} = require('./helpers');
const { tmuxExec } = require('./helpers/tmux-socket');
const { waitForMonitorGone } = require('./helpers/monitor');

/** The sessions tmux has, the app's hidden ones (`__tmuxy_stash`) aside. */
const tmuxSessions = () => {
  let out = '';
  try {
    out = tmuxExec("list-sessions -F '#{session_name}'");
  } catch {
    // No session at all: tmux says so on stderr.
  }
  return out
    .split('\n')
    .map((line) => line.trim())
    .filter((name) => name && !name.startsWith('__tmuxy'));
};

/** The detached overlay's options, top to bottom, each with whether it is drawn. */
const overlayOptions = (page) =>
  page.evaluate(() => {
    const overlay = document.querySelector('.connection-overlay-detached');
    if (!overlay) return null;
    const box = overlay.querySelector('.connection-overlay-card').getBoundingClientRect();
    return {
      shown: box.width > 0 && box.height > 0,
      text: overlay.querySelector('.connection-overlay-text')?.textContent ?? '',
      options: [...overlay.querySelectorAll('[role="option"]')].map((el) => {
        const r = el.getBoundingClientRect();
        return {
          label: el.textContent.trim(),
          selected: el.getAttribute('aria-selected') === 'true',
          visible: r.width > 0 && r.height > 0,
        };
      }),
    };
  });

describeE2E('Scenario: the last pane closes', {}, (ctx) => {
  test.each(['cold', 'warm'])(
    'Kill Session lets the same page enter an existing %s session and run a command',
    async (target) => {
      const { page } = ctx;
      const ended = ctx.session.name;
      const survivor = `tmuxy_survivor_${Date.now()}`;
      const survivorPane = tmuxExec(
        `new-session -d -P -F '#{pane_id}' -s ${survivor} -x 120 -y 40`,
      ).trim();
      let watcher;
      try {
        if (target === 'warm') {
          watcher = await ctx.browser.newPage();
          await openSession(watcher, survivor);
        }
        await ctx.setupPage();
        const documentStart = await page.evaluate(() => performance.timeOrigin);

        // A fresh page with closed sidebars goes straight to Kill Session.
        // No other session picker has populated its list.
        const survivorOption = `[role="option"][data-session-name="${survivor}"]`;

        await clickMenuItem(page, ['Session', 'Kill Session']);
        await page.getByRole('button', { name: 'Kill Session', exact: true }).click();
        const overlay = page.locator('.connection-overlay-detached');
        await overlay
          .getByText('The session ended.', { exact: true })
          .waitFor({ state: 'visible' });
        await overlay.locator(survivorOption).click();

        await overlay.waitFor({ state: 'hidden', timeout: 15000 });
        const scope = `[data-pane-id="${survivorPane}"]`;
        await page.locator(`${scope} [role="log"]`).waitFor({ state: 'visible' });
        await waitForShellPrompt(page);
        // Raw keyboard input: no helper that clicks a pane or raises the
        // window, either of which could conceal a broken keyboard handoff.
        await page.keyboard.type('echo recovered-$((40+2))');
        await pressEnter(page);
        await waitForTerminalText(page, 'recovered-42', 15000, { scope });
        const currentDocument = await page.evaluate(() => performance.timeOrigin);
        expect(currentDocument).toBe(documentStart);
        expect(tmuxSessions()).not.toContain(ended);
      } finally {
        await watcher?.close();
        tmuxExec(`kill-session -t ${survivor}`);
        await waitForMonitorGone(survivor);
      }
    },
    120000,
  );

  test('the overlay offers a new session first and not the one that ended; Enter starts it', async () => {
    const { page } = ctx;
    await ctx.setupPage();
    await focusPage(page);
    await waitForShellPrompt(page);
    const ended = ctx.session.name;
    const before = tmuxSessions().filter((name) => name !== ended);
    let fresh = null;
    await splitPaneKeyboard(page, 'horizontal');
    await waitForPaneCount(page, 2);
    await waitForShellPrompt(page);

    // Both panes exit, the way a user closes them.
    await typeInTerminal(page, 'exit');
    await pressEnter(page);
    await waitForPaneCount(page, 1);
    await typeInTerminal(page, 'exit');
    await pressEnter(page);

    let seen = null;
    await waitForCondition(
      page,
      async () => {
        seen = await overlayOptions(page);
        return !!seen?.shown && seen.options.length > 0;
      },
      15000,
      'the detached overlay to be drawn',
    );
    expect(tmuxSessions()).not.toContain(ended);
    expect(seen.text).toBe('The session ended.');
    expect(seen.options[0]).toMatchObject({ label: 'New session', visible: true, selected: true });
    expect(seen.options.map((o) => o.label).join('\n')).not.toContain(ended);

    // Enter takes the highlighted option.
    await page.keyboard.press('Enter');
    await waitForCondition(
      page,
      async () => {
        const drawn = await page.evaluate(() => {
          const log = document.querySelector('[data-pane-id] [role="log"]');
          const box = log?.getBoundingClientRect();
          return (
            !document.querySelector('.connection-overlay') &&
            !!box &&
            box.width > 50 &&
            box.height > 50
          );
        });
        fresh = await page.evaluate(() =>
          new URL(window.location.href).searchParams.get('session'),
        );
        return drawn;
      },
      15000,
      'a pane of the new session to be drawn',
    );
    // The teardown kills the session the page is on now, and waits for its
    // monitor to go.
    if (fresh) ctx.session.name = fresh;
    expect(fresh).not.toBe(ended);
    expect(tmuxSessions().filter((name) => !before.includes(name))).toEqual([fresh]);

    await waitForShellPrompt(page);
    await typeInTerminal(page, 'echo ok-$((40+2))');
    await pressEnter(page);
    await waitForTerminalText(page, 'ok-42');
  });
});
