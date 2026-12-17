/**
 * The phone's key row, the tab bar along the top of its menu panel and the
 * app menu, at a 390 × 844 phone's width.
 */

import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, waitFor, within } from 'storybook/test';
import { TmuxyApp } from '../lib';
import { FixtureApp, FixtureProvider } from './FixtureHarness';
import { asFixture } from './fixtures/FixtureAdapter';
import phoneTwoTabs from './fixtures/gen/phone-two-tabs.json';
import { box, ctx, openPhonePanel } from './phoneStoryHelpers';
import { mockKeyboard } from './keyboardMock';

const meta: Meta<typeof FixtureApp> = {
  title: 'Mocked App/Phone Menu',
  component: FixtureApp,
  args: {
    fixture: asFixture(phoneTwoTabs),
    start: 'main-active',
    config: { phoneLayout: true },
  },
  render: ({ fixture, start, config }) => (
    <FixtureProvider fixture={fixture} start={start} config={config} width={390} height={844}>
      <TmuxyApp />
    </FixtureProvider>
  ),
  parameters: { layout: 'fullscreen' },
};
export default meta;
type Story = StoryObj<typeof FixtureApp>;

export const AppMenuFromTheMenuTab: Story = {
  parameters: {
    docs: {
      story: { inline: false, iframeHeight: 844 },
      description: {
        story:
          'The key row is six by two, edge to edge with no gap between the keys. The top-right Menu button reveals a panel with Menu selected, next to Tree and Side pane. The panel remains above the key row when the keyboard opens.',
      },
    },
  },
  play: async ({ canvasElement }) => {
    await waitFor(
      () => {
        expect(ctx().phoneLayout).toBe(true);
        expect(box(canvasElement.querySelector('.key-row')).height).toBeGreaterThan(0);
      },
      { timeout: 8000 },
    );
    const keys = [...canvasElement.querySelectorAll<HTMLElement>('.key-row > button')];
    expect(keys.map((k) => k.dataset.keyRow)).toEqual([
      ...['esc', 'tab', 'ctrl', 'alt', 'prefix', '⌨'],
      ...['←', '↑', '↓', '→', '⏎', 'mic'],
    ]);
    expect(canvasElement.querySelector('.key-row .app-menu-button')).toBeNull();
    const boxes = keys.map(box);
    const row = box(canvasElement.querySelector('.key-row'));
    for (const [r, start] of [
      [0, 0],
      [1, 6],
    ]) {
      const line = boxes.slice(start, start + 6);
      expect(line.every((k) => Math.abs(k.top - line[0].top) < 1)).toBe(true);
      for (let k = 1; k < 6; k++) expect(line[k].left).toBeCloseTo(line[k - 1].right, 0);
      expect(line[0].left).toBeLessThanOrEqual(row.left + 1);
      expect(line[5].right).toBeGreaterThanOrEqual(row.right - 1);
      expect(r === 0 ? line[0].bottom : line[0].top).toBeCloseTo(boxes[6].top, 0);
    }

    const panel = await openPhonePanel(canvasElement);
    const tabs = [...canvasElement.querySelectorAll<HTMLElement>('.phone-tabs [role="tab"]')];
    expect(tabs.map((t) => t.textContent)).toEqual(['Menu', 'Tree', 'Side pane']);
    expect(tabs.map((t) => t.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false']);
    expect(box(tabs[0]).top).toBeGreaterThanOrEqual(box(panel).top);
    expect(box(tabs[0]).bottom).toBeLessThan(box(panel).bottom);
    for (const t of tabs) {
      const icon = box(t.querySelector('svg'));
      const name = box(t.querySelector('.phone-tab-label'));
      expect(icon.width).toBeGreaterThan(0);
      expect(name.left).toBeGreaterThanOrEqual(icon.right - 1);
      expect(Math.abs(name.top + name.height / 2 - (icon.top + icon.height / 2))).toBeLessThan(3);
    }
    expect(box(tabs[0]).right).toBeLessThanOrEqual(box(tabs[1]).left + 1);
    const underline = (t: HTMLElement) => getComputedStyle(t, '::after').content;
    expect(underline(tabs[0])).not.toBe('none');
    expect(underline(tabs[1])).toBe('none');

    const pageRows = () => [
      ...canvasElement.querySelectorAll<HTMLElement>('.phone-menu-page .phone-menu-row'),
    ];
    await waitFor(
      () => {
        expect(
          canvasElement.querySelector('[data-testid="phone-bottom"]')!.getAttribute('data-view'),
        ).toBe('menu');
        expect(canvasElement.querySelector('.phone-menu-title')!.textContent).toBe('Menu');
        expect(pageRows().map((r) => r.textContent)).toEqual(
          expect.arrayContaining(['Pane', 'Tab', 'Session', 'View']),
        );
      },
      { timeout: 4000 },
    );
    // Rows a thumb tall: 44px, Apple's minimum touch target.
    const first = box(pageRows()[0]);
    expect(first.height).toBeGreaterThanOrEqual(44);
    expect(first.width).toBeCloseTo(box(canvasElement.querySelector('.phone-menu')).width, 0);

    // A tall software keyboard gives the panel less room, but visible menu rows
    // still receive taps instead of the terminal behind them.
    const fullHeight = box(panel).height;
    const closeKeyboard = mockKeyboard(canvasElement.querySelector('.app-container')!, 380);
    const zoomRow = within(panel).getByTestId('phone-toggle-zoom');
    const viewRow = pageRows().find((r) => r.textContent === 'View')!;
    const expectRowReachable = (item: HTMLElement) => {
      const row = box(item);
      expect(row.width).toBeGreaterThan(0);
      expect(row.height).toBeGreaterThan(0);
      expect(row.bottom).toBeLessThanOrEqual(box(panel).bottom);
      expect(
        item.contains(document.elementFromPoint(row.x + row.width / 2, row.y + row.height / 2)),
      ).toBe(true);
    };
    await waitFor(() => {
      const bounds = box(panel);
      expect(bounds.height).toBeLessThan(fullHeight);
      expect(bounds.bottom).toBeLessThanOrEqual(box(canvasElement.querySelector('.key-row')).top);
      expect(bounds.bottom).toBeLessThan(
        box(canvasElement.querySelector('[data-testid="mock-keyboard"]')).top,
      );
      expectRowReachable(zoomRow);
    });
    viewRow.scrollIntoView({ block: 'nearest' });
    await waitFor(() => expectRowReachable(viewRow));
    await userEvent.click(viewRow);
    await waitFor(
      () => {
        expect(canvasElement.querySelector('.phone-menu-title')!.textContent).toBe('View');
        expect(canvasElement.querySelector('.phone-menu-back')).not.toBeNull();
        expect(pageRows().map((r) => r.textContent)).not.toContain('Session');
      },
      { timeout: 4000 },
    );
    await userEvent.click(canvasElement.querySelector('.phone-menu-back') as HTMLElement);
    await waitFor(
      () => {
        expect(canvasElement.querySelector('.phone-menu-title')!.textContent).toBe('Menu');
        expect(canvasElement.querySelector('.phone-menu-back')).toBeNull();
      },
      { timeout: 4000 },
    );
    closeKeyboard();
  },
};
