import { renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { AppMachineEvent } from '../../../machines/types/events';
import { pid } from '../../../test/wire';
import { usePaneNativeListeners } from '../terminalPaneScrollHooks';
import { usePaneTouch } from '../usePaneTouch';

const paneId = pid('%1');

function touchPane({
  readable = false,
  zoomed = !readable,
  mouseTracking = false,
  pixels = false,
}: { readable?: boolean; zoomed?: boolean; mouseTracking?: boolean; pixels?: boolean } = {}) {
  const frame = document.createElement('div');
  frame.className = readable ? 'phone-pty is-readable' : 'phone-pty';
  frame.style.setProperty('--phone-zoom', zoomed ? '2' : '1');
  Object.defineProperties(frame, {
    clientHeight: { value: 300 },
    scrollHeight: { value: mouseTracking ? 300 : 600 },
  });
  const viewport = document.createElement('div');
  viewport.className = 'phone-zoom-viewport';
  Object.defineProperties(viewport, {
    clientWidth: { value: 400 },
    scrollWidth: { value: 800 },
  });
  const pane = document.createElement('div');
  const history = document.createElement('div');
  frame.append(viewport);
  viewport.append(pane);
  pane.append(history);
  vi.spyOn(history, 'getBoundingClientRect').mockReturnValue(new DOMRect(40, 50, 400, 240));
  const send = vi.fn<(event: AppMachineEvent) => void>();
  const { rerender } = renderHook(
    ({ scrollbackOpen }) => {
      const listeners = usePaneTouch({
        paneId,
        charWidth: 5,
        charHeight: 10,
        alternateOn: mouseTracking,
        mouseAnyFlag: mouseTracking,
        mousePixelsFlag: pixels,
        announcedCell: '8x16',
        scrollRef: { current: history },
        contentRef: { current: null },
        send,
        historySize: 50,
        paneHeight: 24,
        scrollbackOpen,
        copyModeActive: false,
        phoneLayout: true,
        phoneZoomed: zoomed,
        holdsKeyboard: false,
      });
      usePaneNativeListeners({
        wrapperRef: { current: pane },
        handleWheel: () => {},
        ...listeners,
      });
    },
    { initialProps: { scrollbackOpen: false } },
  );
  const touch = (type: string, x: number, y: number, count = 1, timeStamp?: number) => {
    const touches = Array.from({ length: count }, () => ({ clientX: x, clientY: y }) as Touch);
    const event = new TouchEvent(type, { touches, bubbles: true, cancelable: true });
    if (timeStamp !== undefined) Object.defineProperty(event, 'timeStamp', { value: timeStamp });
    pane.dispatchEvent(event);
    return event;
  };
  return { frame, viewport, history, send, touch, rerender };
}

describe('touch on a mouse-tracking alternate screen', () => {
  it.each([
    { zoomed: false, scale: 1, pixels: false, at: { x: 7, y: 6 } },
    { zoomed: true, scale: 2, pixels: false, at: { x: 7, y: 6 } },
    { zoomed: true, scale: 2, pixels: true, at: { x: 50, y: 85 } },
  ])(
    'sends both wheel directions at the finger’s starting point (scale $scale, pixels $pixels)',
    ({ zoomed, scale, pixels, at }) => {
      const { send, touch } = touchPane({ zoomed, mouseTracking: true, pixels });
      const x = 40 + 31 * scale;
      const y = 50 + 53 * scale;
      touch('touchstart', x, y);
      touch('touchmove', x, y + 20 * scale);
      touch('touchmove', x, y);
      expect(send.mock.calls).toEqual(
        [64, 65].map((button) => [
          {
            type: 'DISPATCH_OP',
            op: {
              _tag: 'SendMouse',
              paneId,
              reports: Array.from({ length: 2 }, () => ({ button, ...at, release: false })),
            },
          },
        ]),
      );
    },
  );
});

describe('touch on a zoomed terminal', () => {
  it('pans to the top, hands leftover movement to history at the zoomed row height, and scrolls the open history', () => {
    const { frame, history, send, touch, rerender } = touchPane();
    frame.scrollTop = 25;
    touch('touchstart', 100, 100);
    touch('touchmove', 100, 115);
    expect(frame.scrollTop).toBe(10);
    expect(send).not.toHaveBeenCalled();

    touch('touchmove', 100, 165);
    expect(frame.scrollTop).toBe(0);
    expect(send.mock.calls).toEqual([[{ type: 'ENTER_SCROLL_MODE', paneId, scrollLines: -2 }]]);

    rerender({ scrollbackOpen: true });
    history.scrollTop = 200;
    touch('touchmove', 100, 135);
    expect(history.scrollTop).toBe(210);
    expect(frame.scrollTop).toBe(0);
  });

  it('keeps the vertical gesture going into history when the large, unzoomed grid is clipped', () => {
    const { frame, history, send, touch, rerender } = touchPane({ readable: true });
    frame.scrollTop = 25;
    touch('touchstart', 100, 100);
    touch('touchmove', 100, 150);
    expect(frame.scrollTop).toBe(0);
    expect(send.mock.calls).toEqual([[{ type: 'ENTER_SCROLL_MODE', paneId, scrollLines: -2 }]]);

    rerender({ scrollbackOpen: true });
    history.scrollTop = 200;
    touch('touchmove', 100, 180);
    expect(history.scrollTop).toBe(170);
    expect(frame.scrollTop).toBe(0);
    touch('touchcancel', 100, 180, 0);
  });

  it('pans horizontally within the picture, and a fresh outward drag at its edge switches tabs', () => {
    const { viewport, send, touch } = touchPane();
    viewport.scrollLeft = 30;
    touch('touchstart', 100, 100);
    touch('touchmove', 150, 100);
    expect(viewport.scrollLeft).toBe(0);
    expect(send).not.toHaveBeenCalled();

    touch('touchstart', 100, 100);
    touch('touchmove', 150, 100);
    expect(send.mock.calls).toEqual([[{ type: 'GESTURE_SWIPE', dx: 50 }]]);
  });

  it.each([
    { where: 'inside', event: 'touchstart', touches: 2 },
    { where: 'outside', event: 'touchend', touches: 1 },
  ])(
    'cancels an outward tab slide when a second finger lands $where the pane',
    ({ event, touches }) => {
      const { frame, send, touch } = touchPane();
      frame.scrollTop = 25;
      expect(touch('touchstart', 100, 100).defaultPrevented).toBe(false);
      touch('touchmove', 310, 100);
      // A second finger outside this pane only becomes visible to this
      // listener when the original finger lifts and the other remains down.
      expect(touch(event, 100, 100, touches).defaultPrevented).toBe(false);
      expect(touch('touchmove', 100, 180, 2).defaultPrevented).toBe(false);
      expect(frame.scrollTop).toBe(25);
      expect(send.mock.calls).toEqual([
        [{ type: 'GESTURE_SWIPE', dx: 210 }],
        [{ type: 'GESTURE_SWIPE', dx: 0 }],
        [{ type: 'GESTURE_SWIPE_END', speed: 0 }],
      ]);
    },
  );

  it('leaves touch events to the browser while the page is pinch zoomed', () => {
    vi.stubGlobal('visualViewport', { scale: 1.5 });
    try {
      const { frame, send, touch } = touchPane();
      frame.scrollTop = 25;
      expect(touch('touchstart', 100, 100).defaultPrevented).toBe(false);
      expect(touch('touchmove', 100, 180).defaultPrevented).toBe(false);
      expect(frame.scrollTop).toBe(25);
      expect(send).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(['hidden', 'closed'])(
    'continues a flick in newly opened history until it is %s',
    async (end) => {
      const { history, send, touch, rerender } = touchPane();
      const boxes = vi
        .spyOn(history, 'getClientRects')
        .mockReturnValue({ length: 1 } as DOMRectList);
      let frame: FrameRequestCallback | undefined;
      vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
        frame = callback;
        return 1;
      });
      vi.stubGlobal('cancelAnimationFrame', () => {
        frame = undefined;
      });
      try {
        touch('touchstart', 100, 100, 1, 0);
        touch('touchmove', 100, 160, 1, 20);
        touch('touchend', 100, 160, 0, 21);
        expect(send.mock.calls).toEqual([[{ type: 'ENTER_SCROLL_MODE', paneId, scrollLines: -3 }]]);

        rerender({ scrollbackOpen: true });
        history.scrollTop = 200;
        const now = performance.now();
        expect(frame).toBeDefined();
        frame?.(now + 20);
        await waitFor(() => expect(history.scrollTop).toBeLessThan(200));
        expect(send).toHaveBeenCalledTimes(1);

        const last = history.scrollTop;
        if (end === 'hidden') {
          boxes.mockReturnValue({ length: 0 } as DOMRectList);
          frame?.(now + 40);
          await waitFor(() => expect(boxes).toHaveBeenCalledTimes(2));
        } else {
          rerender({ scrollbackOpen: false });
          await waitFor(() => expect(frame).toBeUndefined());
        }
        expect(history.scrollTop).toBe(last);
        expect(send).toHaveBeenCalledTimes(1);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it('leaves the frame in place when the finger pauses before lifting', () => {
    const { frame, touch } = touchPane();
    const requestFrame = vi.fn();
    vi.stubGlobal('requestAnimationFrame', requestFrame);
    try {
      frame.scrollTop = 100;
      touch('touchstart', 100, 100, 1, 0);
      touch('touchmove', 100, 140, 1, 20);
      touch('touchend', 100, 140, 0, 500);
      expect(frame.scrollTop).toBe(60);
      expect(requestFrame).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
