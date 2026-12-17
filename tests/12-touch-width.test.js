/**
 * A phone can resize a newly opened tmux tab for larger type. The shell
 * wraps, a finger can read its earlier output, and the next double tap
 * restores the overview instead of magnifying the narrow terminal. A terminal
 * application that hides the cursor still keeps its input above the keyboard.
 */

const {
  PHONE,
  phoneContext,
  boxOf,
  doubleTapTerminal,
  swipe,
  openPhoneSheet,
  waitForPhoneGrid,
} = require('./helpers/phone');
const {
  showKeyboard: showSoftKeyboard,
  hideKeyboard: hideSoftKeyboard,
} = require('./helpers/keyboard-mock');
const {
  describeE2E,
  waitForCondition,
  waitForCopyMode,
  waitForSettled,
  waitForShellPrompt,
} = require('./helpers');
const { tmuxPane } = require('./helpers/tmux-read');

const LIVE = '.pane-live-screen';
const HISTORY = '[data-testid="scrollback-terminal"]';

/** The actual marker's ink box, clipped to the pane, phone terminal and screen. */
function visibleMarker(page, { marker, scope }) {
  return page.evaluate(
    ({ marker, scope }) => {
      const pane = document.querySelector('.phone-pty .pane-active .pane-scroll-container');
      const frame = pane?.closest('.phone-pty');
      const area = pane?.querySelector(scope);
      if (!frame || !area) return null;
      const clips = [pane.getBoundingClientRect(), frame.getBoundingClientRect()];
      const left = Math.max(0, ...clips.map((r) => r.left));
      const top = Math.max(0, ...clips.map((r) => r.top));
      const right = Math.min(window.innerWidth, ...clips.map((r) => r.right));
      const viewport = window.visualViewport;
      const bottom = Math.min(
        viewport ? viewport.offsetTop + viewport.height : window.innerHeight,
        ...clips.map((r) => r.bottom),
      );
      for (const row of area.querySelectorAll('.terminal-line')) {
        const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
        const from = row.textContent.indexOf(marker);
        if (from < 0) continue;
        const to = from + marker.length;
        const range = document.createRange();
        let offset = 0;
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const end = offset + node.length;
          if (from >= offset && from < end) range.setStart(node, from - offset);
          if (to <= end) {
            range.setEnd(node, to - offset);
            break;
          }
          offset = end;
        }
        const r = range.getBoundingClientRect();
        if (
          r.width > 0 &&
          r.height > 0 &&
          r.left >= left - 1 &&
          r.right <= right + 1 &&
          r.top >= top - 1 &&
          r.bottom <= bottom + 1 &&
          row.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
        ) {
          return {
            top: r.top,
            height: r.height,
            rowHeight: row.getBoundingClientRect().height,
            fontSize: parseFloat(getComputedStyle(row).fontSize),
          };
        }
      }
      return null;
    },
    { marker, scope },
  );
}

function waitForMarker(page, marker, scope = LIVE) {
  return waitForCondition(
    page,
    () => visibleMarker(page, { marker, scope }),
    10000,
    `${marker} to be fully visible in ${scope}`,
  );
}

async function showKeyboard(page, shown) {
  await page.locator('[data-key-row="⌨"]').tap();
  await waitForCondition(
    page,
    () =>
      page.evaluate(
        (expected) => (document.activeElement?.tagName === 'INPUT') === expected,
        shown,
      ),
    5000,
    `the touch keyboard to be ${shown ? 'shown' : 'hidden'}`,
  );
}

async function enterCommand(page, command) {
  await page.keyboard.insertText(command);
  await page.keyboard.press('Enter');
}

async function openFreshTab(page) {
  const originalPane = await page.evaluate(() => window.app.view().activePaneId);
  await page.getByTestId('phone-tab-strip').getByRole('button', { name: 'Create new tab' }).tap();
  const paneId = await waitForCondition(
    page,
    () =>
      page.evaluate((previous) => {
        const active = window.app.view().activePaneId;
        const screen = document.querySelector('.phone-pty .pane-active [role="log"]');
        return (
          active !== previous &&
          /^%\d+$/.test(active ?? '') &&
          screen?.closest(`[data-pane-id="${active}"]`) &&
          active
        );
      }, originalPane),
    15000,
    'the new tab to show its confirmed tmux pane',
  );
  await waitForPhoneGrid(page);
  await waitForShellPrompt(page);
  return paneId;
}

async function claimPhoneWidth(page, paneId, overviewWidth) {
  await openPhoneSheet(page);
  await page.getByTestId('phone-use-phone-width').tap();
  return waitForCondition(
    page,
    () => {
      const size = tmuxPane(paneId);
      return size.width > 0 && size.width < overviewWidth && size;
    },
    10000,
    'tmux itself to reduce the pane columns',
  );
}

function viewportWidths(page) {
  return page.getByTestId('phone-zoom-viewport').evaluate((viewport) => ({
    visible: viewport.clientWidth,
    drawn: viewport.querySelector('.phone-picture').getBoundingClientRect().width,
    scrollable: viewport.scrollWidth,
  }));
}

async function waitForRestoredOverview(page, paneId, overview, glyphHeight) {
  let last;
  return waitForCondition(
    page,
    async () => {
      const { width, height } = tmuxPane(paneId);
      const widths = await viewportWidths(page);
      const marker = await visibleMarker(page, { marker: 'BACK_TO_LIVE', scope: LIVE });
      last = { width, height, widths, marker };
      return (
        width === overview.width &&
        height === overview.height &&
        widths.visible > 0 &&
        widths.scrollable <= widths.visible + 1 &&
        marker !== null &&
        Math.abs(marker.height - glyphHeight) <= 0.5
      );
    },
    10000,
    () =>
      `the original ${overview.width}×${overview.height} grid and full overview (last: ${JSON.stringify(last)})`,
  );
}

describeE2E('Phone width takeover', { context: phoneContext(PHONE) }, (ctx) => {
  test('phone width wraps large text, a swipe reads earlier output, and release restores the overview', async () => {
    await ctx.setupPage();
    const { page } = ctx;
    await waitForPhoneGrid(page);
    const paneId = await openFreshTab(page);
    const overview = tmuxPane(paneId);

    await showKeyboard(page, true);
    await enterCommand(page, "printf '%s\\n' 'OVERVIEW_'CELL");
    const small = await waitForMarker(page, 'OVERVIEW_CELL');
    await showKeyboard(page, false);

    await doubleTapTerminal(page);
    await waitForCondition(
      page,
      async () => {
        const { visible, drawn } = await viewportWidths(page);
        return visible > 0 && drawn > visible * 1.5;
      },
      5000,
      'the double tap to magnify the picture past the viewport',
    );
    await waitForSettled(page);
    const magnified = tmuxPane(paneId);
    expect([magnified.width, magnified.height]).toEqual([overview.width, overview.height]);

    const narrow = await claimPhoneWidth(page, paneId, overview.width);

    await page.getByTestId('phone-menu-toggle').tap();
    await showKeyboard(page, true);
    const first = 'WRAP_BEGIN';
    const last = 'WRAP_END';
    const count = 64;
    const oldMarker = `past-${String(count - narrow.height).padStart(2, '0')}`;
    await enterCommand(
      page,
      `for i in $(seq 1 ${count}); do printf 'past-%02d\\n' "$i"; done; ` +
        `printf '%s%0*d%s\\n' 'WRAP_'BEGIN ${narrow.width - first.length} 0 'WRAP_'END`,
    );
    const firstLine = await waitForMarker(page, first);
    const secondLine = await waitForMarker(page, last);
    expect(secondLine.top - firstLine.top).toBeCloseTo(firstLine.rowHeight, 0);
    expect(secondLine.fontSize).toBeGreaterThanOrEqual(13);
    expect(secondLine.height).toBeGreaterThan(small.height + 3);
    const fitted = await viewportWidths(page);
    expect(fitted.scrollable).toBeLessThanOrEqual(fitted.visible + 1);
    await showKeyboard(page, false);
    const wasVisible = await visibleMarker(page, { marker: oldMarker, scope: LIVE });
    expect(wasVisible).toBeNull();

    // The start and end of the swipe stay in the part of the pane a thumb
    // can reach. Drag toward the older rows without changing the type size.
    const { x, y, distance } = await page.evaluate(() => {
      const frame = document.querySelector('.phone-pty').getBoundingClientRect();
      const pane = document.querySelector('.phone-pty .pane-active .pane-content');
      const rect = pane.getBoundingClientRect();
      const top = Math.max(0, frame.top, rect.top);
      const bottom = Math.min(window.innerHeight, frame.bottom, rect.bottom);
      return { x: rect.left + rect.width / 2, y: top + 12, distance: (bottom - top) * 0.5 };
    });
    await swipe(page, x, y, y + distance, 18);
    const historical = await waitForMarker(page, oldMarker, HISTORY);
    expect(historical.height).toBeCloseTo(secondLine.height, 0);

    await showKeyboard(page, true);
    await enterCommand(page, "printf '%s\\n' 'BACK_TO_'LIVE");
    await waitForCopyMode(page, false, 5000);
    await waitForMarker(page, 'BACK_TO_LIVE');
    await showKeyboard(page, false);

    await doubleTapTerminal(page);
    await waitForRestoredOverview(page, paneId, overview, small.height);

    await openPhoneSheet(page);
    await page.getByTestId('phone-use-phone-width').tap();
    await waitForCondition(
      page,
      () => tmuxPane(paneId).width === narrow.width,
      10000,
      'the menu to take the narrower real window again',
    );
    await page.getByTestId('phone-use-desktop-width').tap();
    await page.getByTestId('phone-menu-toggle').tap();
    await waitForRestoredOverview(page, paneId, overview, small.height);
  }, 120000);

  test('phone width keeps a hidden-cursor terminal prompt above the keyboard and the right-aligned menu reachable', async () => {
    await ctx.setupPage();
    const { page } = ctx;
    await waitForPhoneGrid(page);
    const paneId = await openFreshTab(page);
    const overview = tmuxPane(paneId);
    const narrow = await claimPhoneWidth(page, paneId, overview.width);
    const toggle = page.getByTestId('phone-menu-toggle');
    await toggle.tap();
    await showKeyboard(page, true);

    // A real full-screen program with its software prompt on the bottom row,
    // like a terminal editor with an input bar. The command echo cannot match
    // either printed marker. The application hides and parks the physical
    // cursor away from its input, which it draws itself.
    await enterCommand(
      page,
      String.raw`(set -- $(stty size); trap 'stty echo; printf "\033[?25h\033[?1049l"' EXIT; stty -echo; printf '\033[?1049h\033[?25l\033[2J\033[%s;1H%s\033[H' "$1" 'OMX_'INPUT; IFS= read -r answer; printf '\033[%s;1H\033[2K%s%s\033[H' "$1" 'ANSWER_' "$answer"; IFS= read -r done)`,
    );
    const before = await waitForMarker(page, 'OMX_INPUT');
    await showKeyboard(page, false);
    // On the phone one tap opens the keyboard; after it shrinks the viewport
    // the prompt must already be visible, before touching the screen again.
    await showKeyboard(page, true);
    const keyboardHeight = 400;
    expect(before.top + before.height).toBeGreaterThan(PHONE.height - keyboardHeight);
    await showSoftKeyboard(page, keyboardHeight);
    const raised = await waitForMarker(page, 'OMX_INPUT');
    expect(raised.top).toBeLessThan(before.top);
    expect(raised.top + raised.height).toBeLessThanOrEqual(PHONE.height - keyboardHeight + 1);
    await enterCommand(page, 'typed42');
    await waitForMarker(page, 'ANSWER_typed42');

    await openPhoneSheet(page);
    const restore = page.getByTestId('phone-use-desktop-width');
    const panel = await waitForCondition(
      page,
      () =>
        page.evaluate(() => {
          const popup = document.querySelector('[data-testid="phone-bottom"]');
          const action = document.querySelector('[data-testid="phone-use-desktop-width"]');
          const launch = document.querySelector('[data-testid="phone-menu-toggle"]');
          const strip = launch?.closest('.phone-tab-strip');
          const keyboard = document.querySelector('[data-testid="mock-keyboard"]');
          if (!popup || !action || !strip || !keyboard) return null;
          const p = popup.getBoundingClientRect();
          const r = action.getBoundingClientRect();
          const t = strip.getBoundingClientRect();
          const k = keyboard.getBoundingClientRect();
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return (
            p.width > 0 &&
            r.height > 0 &&
            p.top >= t.bottom - 1 &&
            p.top < t.bottom + t.height &&
            p.bottom <= k.top + 1 &&
            r.top >= p.top - 1 &&
            r.bottom <= p.bottom + 1 &&
            r.bottom <= k.top + 1 &&
            action.contains(hit) && {
              right: p.right,
              launcherRight: launch.getBoundingClientRect().right,
              launcherWidth: launch.getBoundingClientRect().width,
            }
          );
        }),
      10000,
      'the desktop-width action tappable in the popup at the top above the keyboard',
    );
    expect(Math.abs(panel.right - panel.launcherRight)).toBeLessThan(panel.launcherWidth);
    const same = tmuxPane(paneId);
    expect([same.width, same.height]).toEqual([narrow.width, narrow.height]);
    await restore.tap();
    await toggle.tap();
    await hideSoftKeyboard(page);
    await waitForCondition(
      page,
      () => tmuxPane(paneId).width === overview.width,
      10000,
      'desktop width to restore the overview grid from the popup',
    );
    await waitForCondition(
      page,
      async () => !(await boxOf(page, '[data-testid="phone-bottom"]')),
      10000,
      'the popup to close after the launcher is tapped',
    );
  }, 120000);
});
