import { expect, userEvent, waitFor, within } from 'storybook/test';
import { appContext } from './storyApp';
export const ctx = appContext;

export const box = (el: Element | null) => {
  if (!el) throw new Error('missing element');
  return el.getBoundingClientRect();
};

/** Open the upright menu from its tab strip and verify it fits the visible screen. */
export async function openPhonePanel(root: HTMLElement) {
  const menu = within(root).getByRole('button', { name: /^Menu$/ });
  await userEvent.click(menu);
  const panel = within(root).getByRole('region', { name: 'Phone menu panel' });
  await waitFor(() => {
    expect(menu.getAttribute('aria-expanded')).toBe('true');
    const bounds = box(panel);
    const screen = box(root.querySelector('.phone-screen'));
    expect(bounds.height).toBeGreaterThan(0);
    expect(bounds.width).toBeLessThanOrEqual(360);
    expect(bounds.height).toBeLessThanOrEqual(440);
    expect(bounds.top).toBeGreaterThanOrEqual(screen.top);
    expect(bounds.top - screen.top).toBeLessThan(10);
    expect(bounds.right).toBeLessThanOrEqual(screen.right);
    expect(screen.right - bounds.right).toBeLessThan(10);
    expect(bounds.bottom).toBeLessThanOrEqual(screen.bottom + 0.5);
  });
  return panel;
}

/** Toggle the terminal picture's zoom from the menu, upright or sideways. */
export async function toggleTerminalZoom(root: HTMLElement) {
  const canvas = within(root);
  const menu = canvas.getByTestId('phone-menu-toggle');
  await userEvent.click(menu);
  const item = await canvas.findByTestId('phone-toggle-zoom');
  await waitFor(() => {
    const { left, top, width, height } = box(item);
    expect(width).toBeGreaterThan(0);
    expect(height).toBeGreaterThan(0);
    expect(item.contains(document.elementFromPoint(left + width / 2, top + height / 2))).toBe(true);
  });
  await userEvent.click(item);
  await userEvent.click(menu);
}

/** One finger on `el`: a touch sequence, as the browser would dispatch it. */
export function touch(
  el: Element,
  type: 'touchstart' | 'touchmove' | 'touchend',
  x: number,
  y: number,
) {
  const point = new Touch({ identifier: 1, target: el, clientX: x, clientY: y });
  const touches = type === 'touchend' ? [] : [point];
  el.dispatchEvent(
    new TouchEvent(type, {
      bubbles: true,
      cancelable: true,
      touches,
      changedTouches: [point],
      targetTouches: touches,
    }),
  );
}

/**
 * One finger across `el` in real time: `steps` moves `stepMs` apart, so the
 * release speed the app measures is the gesture's own, not however many
 * milliseconds a runner happened to put between events dispatched at once.
 */
export async function swipeTimed(
  el: Element,
  y: number,
  fromX: number,
  toX: number,
  { steps = 6, stepMs = 16 } = {},
) {
  touch(el, 'touchstart', fromX, y);
  for (let i = 1; i <= steps; i++) {
    await new Promise((r) => setTimeout(r, stepMs));
    touch(el, 'touchmove', fromX + ((toX - fromX) * i) / steps, y);
  }
  await new Promise((r) => setTimeout(r, stepMs));
  touch(el, 'touchend', toX, y);
}

/**
 * Wait for the phone's grid to be the one it keeps: the fonts loaded, and the
 * terminal's row height the same on two looks 100ms apart. The first layout
 * is drawn with the fallback font's cell (rows of 13px, say) and redrawn
 * once the font is in (12px), a few milliseconds later on a dev machine and
 * later on a loaded runner. A story that measures the first and acts on the
 * second is off by the difference on every row. tests/helpers/phone.js
 * waitForPhoneGrid is the E2E's own.
 */
export async function phoneGridSettled(root: Element) {
  let seen: string | null = null;
  await waitFor(
    () => {
      const pty = root.querySelector('.phone-pty');
      expect(document.fonts.status).toBe('loaded');
      expect(pty).not.toBeNull();
      const row = getComputedStyle(pty!).getPropertyValue('--line-height-terminal').trim();
      const before = seen;
      seen = row;
      expect(row).not.toBe('');
      expect(row).toBe(before);
    },
    { timeout: 8000, interval: 100 },
  );
}
