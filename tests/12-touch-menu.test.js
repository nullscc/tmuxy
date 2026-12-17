/**
 * The phone's menu opens on demand below its top-right button. Its app menu,
 * tree and side pane are picked by the tab bar or a sideways swipe. The
 * app menu opens first, with each submenu a page of its own.
 */

const {
  PHONE,
  phoneContext,
  expectOnScreen,
  swipeSideways,
  boxOf,
  keyRowCentre,
  openPhoneSheet,
  waitForPhoneGrid,
} = require('./helpers/phone');
const { showKeyboard, hideKeyboard } = require('./helpers/keyboard-mock');
const {
  describeE2E,
  getTerminalText,
  waitForCondition,
  waitForShellPrompt,
  waitForTerminalText,
} = require('./helpers');
const { settled } = require('./helpers/wait');

/** What the panel shows: which view, the menu's title and rows, the tree's tabs. */
const bottomState = (page) =>
  page.evaluate(() => {
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      return (
        r.width > 0 &&
        r.height > 0 &&
        r.left >= -1 &&
        r.right <= innerWidth + 1 &&
        el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
      );
    };
    const bottom = document.querySelector('[data-testid="phone-bottom"]');
    return {
      view: bottom?.dataset.view ?? null,
      sliding: bottom?.dataset.sliding ?? null,
      selected: document.querySelector('.phone-tabs [aria-selected="true"]')?.dataset.view ?? null,
      title: document.querySelector('.phone-menu-title')?.textContent ?? null,
      back: document.querySelector('.phone-menu-back')?.getAttribute('aria-label') ?? null,
      rows: [...document.querySelectorAll('.phone-menu-page .phone-menu-row')]
        .filter(visible)
        .map((r) => r.textContent.trim()),
      tabs: document.querySelectorAll('.phone-tree .sidebar-tree-tab').length,
    };
  });

/** Tap the centre of the first visible element matching `selector` whose text is `text`. */
async function tapText(page, selector, text) {
  const point = await page.evaluate(
    ({ s, t }) => {
      const el = [...document.querySelectorAll(s)].find((e) => e.textContent.trim() === t);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    },
    { s: selector, t: text },
  );
  if (!point) throw new Error(`nothing to tap: ${selector} "${text}"`);
  await page.touchscreen.tap(point.x, point.y);
}

/** Geometry and actual hit targets of the open and closed layout. */
const disclosureState = (page) =>
  page.evaluate(() => {
    const button = document.querySelector('[data-testid="phone-menu-toggle"]');
    const strip = button?.closest('.phone-tab-strip');
    const add = strip?.querySelector('.tab-add');
    const terminal = document.querySelector('.phone-pty');
    const pageBelowStrip = document.querySelector('[data-testid="phone-top"]');
    const menuRow = document.querySelector('.phone-menu-page button');
    const box = (el) => el?.getBoundingClientRect().toJSON() ?? null;
    const hit = (el) => {
      const r = box(el);
      return (
        !!r &&
        r.width > 0 &&
        r.height > 0 &&
        el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
      );
    };
    return {
      add: box(add),
      button: box(button),
      buttonHit: hit(button),
      expanded: button?.getAttribute('aria-expanded'),
      overviewButton: box(strip?.querySelector('[data-testid="tab-overview-toggle"]')),
      menuRow: hit(menuRow),
      panel: box(document.querySelector('[data-testid="phone-bottom"]')),
      strip: box(strip),
      terminal: box(terminal),
      pageBelowStrip: box(pageBelowStrip),
    };
  });

/** Type through the focused input and check the keyboard leaves it tappable. */
async function typeAboveSoftKeyboard(page, field, text) {
  await field.tap();
  await showKeyboard(page, 280);
  await page.keyboard.insertText(text);
  await waitForCondition(
    page,
    () =>
      field.evaluate((input, value) => {
        const r = input.getBoundingClientRect();
        const keyboard = document.querySelector('[data-testid="mock-keyboard"]');
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return (
          document.activeElement === input &&
          input.value === value &&
          parseFloat(getComputedStyle(input).fontSize) >= 16 &&
          r.width > 0 &&
          r.height > 0 &&
          r.top >= 0 &&
          r.bottom <= keyboard?.getBoundingClientRect().top &&
          hit === input
        );
      }, text),
    10000,
    'the typed input in focus and visible above the soft keyboard with phone-safe type',
  );
}

describeE2E(
  'Phone width (390px) with a touchscreen: the menu',
  { context: phoneContext(PHONE) },
  (ctx) => {
    test('the phone menu opens below the top-right button without reflowing the terminal, closes on a second tap or an outside tap, and starts closed after reload', async () => {
      await ctx.setupPage();
      const { page } = ctx;
      await waitForPhoneGrid(page);
      const toggle = page.getByRole('button', { name: 'Menu', exact: true });
      let state = null;
      const waitForPanel = async (shown) => {
        await waitForCondition(
          page,
          async () => {
            state = await disclosureState(page);
            return (
              state.buttonHit &&
              state.expanded === String(shown) &&
              (shown ? state.panel?.height > 0 && state.menuRow : !state.panel && !state.menuRow)
            );
          },
          10000,
          () => `the menu panel ${shown ? 'open' : 'closed'} (last: ${JSON.stringify(state)})`,
        );
        return state;
      };
      const closed = await waitForPanel(false);
      expectOnScreen(closed.button, 'the Menu button');
      expectOnScreen(closed.add, 'the + button');
      expect(closed.overviewButton).toBeNull();
      expect(closed.button.left).toBeGreaterThanOrEqual(closed.add.right - 1);
      expect(closed.button.bottom).toBeLessThanOrEqual(closed.strip.bottom + 1);
      expect(closed.button.right).toBeGreaterThan(PHONE.width - 20);
      expect(closed.pageBelowStrip.bottom).toBeCloseTo(PHONE.height, 0);

      await toggle.tap();
      const opened = await waitForPanel(true);
      expectOnScreen(opened.panel, 'the revealed panel');
      expect(opened.panel.top).toBeGreaterThanOrEqual(opened.strip.bottom - 1);
      expect(opened.panel.top - opened.strip.bottom).toBeLessThan(opened.strip.height);
      expect(Math.abs(opened.panel.right - opened.button.right)).toBeLessThan(opened.button.width);
      expect(opened.panel.bottom).toBeLessThanOrEqual(PHONE.height + 1);
      expect(opened.terminal).toEqual(closed.terminal);

      await toggle.tap();
      await waitForPanel(false);

      await toggle.tap();
      const reopened = await waitForPanel(true);
      // Tap a blank part of the terminal to the left of the overlay, not a control inside it.
      const point = await page.evaluate((panel) => {
        const x = panel.left / 2;
        const y = panel.top + 48;
        return document.elementFromPoint(x, y)?.closest('.phone-pty') ? { x, y } : null;
      }, reopened.panel);
      expect(point).not.toBeNull();
      await page.touchscreen.tap(point.x, point.y);
      const dismissed = await waitForPanel(false);
      expect(dismissed.pageBelowStrip.bottom).toBeCloseTo(PHONE.height, 0);

      await toggle.tap();
      await waitForPanel(true);
      await page.reload();
      await waitForPhoneGrid(page);
      await waitForPanel(false);
    });

    test('the menu stays reachable while the keyboard is up, and drafts in its profile and palette inputs do not reach the shell', async () => {
      await ctx.setupPage();
      const { page } = ctx;
      await waitForPhoneGrid(page);
      await waitForShellPrompt(page);
      const toggle = page.getByTestId('phone-menu-toggle');
      const menuItem = (name) => page.getByRole('menuitem', { name, exact: true });
      const openTerminalKeyboard = async () => {
        if (
          !(await page.evaluate(() =>
            document.activeElement?.matches('input[data-keyboard-target]'),
          ))
        ) {
          const { x, y } = await keyRowCentre(page, '⌨');
          await page.touchscreen.tap(x, y);
        }
        await page.waitForFunction(() =>
          document.activeElement?.matches('input[data-keyboard-target]'),
        );
      };
      await openTerminalKeyboard();
      await showKeyboard(page, 280);
      await openPhoneSheet(page);
      await toggle.tap();
      await page.getByTestId('phone-bottom').waitFor({ state: 'hidden' });
      await hideKeyboard(page);

      await openPhoneSheet(page);
      await menuItem('View').tap();
      await menuItem('Profiles').tap();
      await menuItem('New Profile…').tap();
      const profileName = page.getByRole('textbox', { name: 'Name', exact: true });
      await profileName.fill('');
      await typeAboveSoftKeyboard(page, profileName, '配置草稿 ProfileDraftNoLeak');
      await page.getByRole('button', { name: 'Cancel', exact: true }).tap();
      await profileName.waitFor({ state: 'hidden' });
      await toggle.tap();
      await page.getByTestId('phone-bottom').waitFor({ state: 'hidden' });
      await hideKeyboard(page);

      await openPhoneSheet(page);
      await menuItem('View').tap();
      await menuItem('Command Palette…').tap();
      await page.getByTestId('phone-bottom').waitFor({ state: 'hidden' });
      const search = page.getByRole('combobox', { name: 'Search actions and places' });
      await typeAboveSoftKeyboard(page, search, '菜单草稿 PaletteDraftNoLeak');
      await page.keyboard.press('Escape');
      await search.waitFor({ state: 'hidden' });
      await page.getByTestId('phone-bottom').waitFor({ state: 'hidden' });
      await hideKeyboard(page);
      await openTerminalKeyboard();
      await page.keyboard.insertText("printf '%s\\n' MENU_INPUT_OK");
      await page.keyboard.press('Enter');
      await waitForTerminalText(page, 'MENU_INPUT_OK', 10000, { notOnLineWith: 'printf' });
      expect(await settled(() => getTerminalText(page))).not.toContain('DraftNoLeak');
    }, 120000);

    test('the tab bar and a slide pick the menu, the tree or the side pane; a submenu is a page with the way back, and its item runs', async () => {
      await ctx.setupPage();
      await waitForPhoneGrid(ctx.page);
      const page = ctx.page;
      let state = null;
      const until = (check, what) =>
        waitForCondition(
          page,
          async () => check((state = await bottomState(page))),
          10000,
          () => `${what} (last: ${JSON.stringify(state)})`,
        );

      // 1. Open the sheet and select the tree, its tab lit in the bar along the top.
      await openPhoneSheet(page, 'Tree');
      await until((s) => s.view === 'tree' && s.selected === 'tree' && s.tabs >= 1, 'the tree');
      const tabsBefore = state.tabs;
      expectOnScreen(await boxOf(page, '.phone-tabs'), 'the tab bar');

      // 2. The Menu tab: the app menu's top page, its submenus as rows.
      await tapText(page, '.phone-tab', 'Menu');
      await until(
        (s) => s.view === 'menu' && s.selected === 'menu' && s.title === 'Menu',
        'the menu in front',
      );
      expect(state.back).toBeNull();
      for (const row of ['Pane', 'Tab', 'Session', 'View']) expect(state.rows).toContain(row);
      const menu = await boxOf(page, '.phone-menu');
      expectOnScreen(menu, 'the menu');
      expect(menu.top).toBeGreaterThanOrEqual((await boxOf(page, '.phone-tabs')).bottom - 1);

      // 3. Tab: a page of its own, titled for it, with the way back to the menu.
      await tapText(page, '.phone-menu-row', 'Tab');
      await until((s) => s.title === 'Tab' && s.rows.includes('New Tab'), 'the Tab page');
      expect(state.back).toBe('Back to Menu');
      expect(state.rows).not.toContain('Session');

      // 4. Its item does what the desktop's does: a new tab, and the page stays.
      await tapText(page, '.phone-menu-row', 'New Tab');
      await waitForCondition(
        page,
        () =>
          page.evaluate(
            (n) => window.app.view().windows.filter((w) => w.kind === 'tab').length === n,
            tabsBefore + 1,
          ),
        10000,
        'New Tab to open a tab',
      );
      await until((s) => s.title === 'Tab', 'the Tab page to stay');

      // 5. Back: the top page again.
      await page.touchscreen.tap(
        ...(await page.evaluate(() => {
          const r = document.querySelector('.phone-menu-back').getBoundingClientRect();
          return [r.left + r.width / 2, r.top + r.height / 2];
        })),
      );
      await until((s) => s.title === 'Menu' && s.back === null, 'the way back to the top page');

      // 6. The Tree tab brings the tree back in front, listing the new tab.
      await tapText(page, '.phone-tab', 'Tree');
      await until((s) => s.view === 'tree' && s.selected === 'tree', 'the Tree tab');
      await until((s) => s.tabs === tabsBefore + 1, 'the tree to list the new tab');

      // 7. A slide: right from the tree is the menu, right again from the menu,
      //    the left end, goes nowhere, and left from the menu is the tree. Last,
      //    because Chrome can draw no click for a tap that lands a moment after
      //    a swipe, so no tap here follows one.
      const stage = await boxOf(page, '.phone-bottom-stage');
      const y = stage.top + stage.height / 2;
      const left = stage.left + stage.width * 0.15;
      const right = stage.left + stage.width * 0.85;
      await swipeSideways(page, y, left, right);
      await until(
        (s) => s.view === 'menu' && s.selected === 'menu' && !s.sliding,
        'the slide to the menu',
      );
      await swipeSideways(page, y, left, right);
      await until((s) => s.view === 'menu' && !s.sliding, 'the menu to stay at the left end');
      await swipeSideways(page, y, right, left);
      await until(
        (s) => s.view === 'tree' && s.selected === 'tree' && !s.sliding,
        'the slide back to the tree',
      );
    }, 120000);
  },
);
