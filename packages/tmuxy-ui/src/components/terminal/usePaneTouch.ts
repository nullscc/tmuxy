/**
 * Touch scrolling follows the wheel's three paths: arrows on an alternate
 * screen, SGR wheel events for mouse tracking, and scrollback for a shell.
 *
 * On a phone a tap focuses the pane; a second tap on the focused pane toggles
 * its keyboard. A dock tap brings the keyboard up directly. A double tap on
 * the web terminal switches widths. Menu zoom lets a finger pan; a sideways
 * slide from its outward edge still switches tabs. Holding selects a word in
 * copy mode, and dragging extends the selection.
 *
 * A second finger ends the app's gesture so the browser can pinch.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { Effect, Fiber } from 'effect';
import type { AppMachineEvent } from '../../machines/types/events';
import { sendScrollLines, takeWholeRows, scrollByRows } from './scrollUtils';
import { clientToCell, reportPosition, type ReportPosition } from './paneMouseHelpers';
import {
  focusMobileInput,
  raiseMobileKeyboard,
  toggleMobileKeyboard,
} from '../../infra/dom/mobileKeyboard';
import { haptics } from '../../infra/haptics';
import {
  HOLD_MS,
  decideIntent,
  isDoubleTap,
  isTap,
  releaseSpeed,
  scrollEdges,
  slidesPastEdge,
  type ScrollEdges,
  type TouchIntent,
  type TouchPoint,
} from '../phone/touchGesture';
import type { PaneId } from '../../domain/ids';
import { OWN_TOUCH } from '../../infra/dom/terminalDom';
import { isPinchZoomed } from '../phone/usePhoneViewport';

/** The box a zoomed phone terminal scrolls sideways in (App.tsx). */
const PHONE_ZOOM_VIEWPORT = '.phone-zoom-viewport';
const PHONE_ZOOM_FRAME = '.phone-pty';

interface ZoomGesture {
  viewport: HTMLElement;
  frame: HTMLElement;
  edges: ScrollEdges;
  scale: number;
}

function readZoomGesture(target: EventTarget | null, zoomed: boolean): ZoomGesture | null {
  const viewport =
    target instanceof Element ? target.closest<HTMLElement>(PHONE_ZOOM_VIEWPORT) : null;
  const frame = viewport?.closest<HTMLElement>(PHONE_ZOOM_FRAME);
  if (!viewport || !frame || (!zoomed && !frame.classList.contains('is-readable'))) return null;
  const scale = Number(frame.style.getPropertyValue('--phone-zoom'));
  return { viewport, frame, edges: scrollEdges(viewport), scale: scale > 1 ? scale : 1 };
}

/** What is left of the finger's travel after panning the zoomed picture. */
function panVertical(frame: HTMLElement, delta: number): number {
  const limit = Math.max(0, frame.scrollHeight - frame.clientHeight);
  const from = Math.min(limit, Math.max(0, frame.scrollTop));
  const to = Math.min(limit, Math.max(0, from - delta));
  if (from !== to) frame.scrollTop = to;
  return delta + (to - from);
}

/** Convert visible travel to terminal pixels after panning the live picture. */
function terminalScrollPixels(
  distance: number,
  zoom: ZoomGesture | null,
  scrollbackOpen: boolean,
  programScroll: boolean,
): number {
  if (!zoom) return distance;
  const pansFrame = !scrollbackOpen && (zoom.scale > 1 || !programScroll);
  return (pansFrame ? panVertical(zoom.frame, distance) : distance) / zoom.scale;
}

const nextFrame = Effect.async<number>((resume) => {
  const id = requestAnimationFrame((t) => resume(Effect.succeed(t)));
  return Effect.sync(() => cancelAnimationFrame(id));
});

interface UsePaneTouchOptions {
  paneId: PaneId;
  charWidth: number;
  charHeight: number;
  alternateOn: boolean;
  mouseAnyFlag: boolean;
  mousePixelsFlag: boolean;
  announcedCell: string;
  scrollRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLDivElement | null>;
  send: (event: AppMachineEvent) => void;
  historySize: number;
  paneHeight: number;
  /** Either scrollback view is open. */
  scrollbackOpen: boolean;
  /** tmux's copy mode, not the scroll view. */
  copyModeActive: boolean;
  phoneLayout: boolean;
  phoneZoomed: boolean;
  toggleWidthOnDoubleTap?: boolean;
  /** A completed tap on a terminal outside the phone menu also dismisses the menu. */
  dismissPhoneMenuOnTap?: boolean;
  holdsKeyboard: boolean;
  /** The phone's side pane: a tap brings the keyboard up for it, not just a focus. */
  tapRaisesKeyboard?: boolean;
  forwardScrollToParent?: boolean;
}

/** Decay per millisecond, tuned to feel like iOS's UIScrollView. */
const DECELERATION_RATE = 0.995;

/** px/ms */
const MIN_VELOCITY = 0.03;

/** px/ms */
const MAX_VELOCITY = 5;

const VELOCITY_SAMPLES = 3;
/** A finger that stops this long before lifting has finished the drag. */
const FLICK_RELEASE_MS = 100;

const point = (touch: { clientX: number; clientY: number }, t: number): TouchPoint => ({
  x: touch.clientX,
  y: touch.clientY,
  t,
});

export function usePaneTouch(options: UsePaneTouchOptions) {
  const {
    paneId,
    charWidth,
    charHeight,
    alternateOn,
    mouseAnyFlag,
    mousePixelsFlag,
    announcedCell,
    scrollRef,
    contentRef,
    send,
    historySize,
    paneHeight,
    scrollbackOpen,
    copyModeActive,
    phoneLayout,
    phoneZoomed,
    toggleWidthOnDoubleTap = false,
    dismissPhoneMenuOnTap = false,
    holdsKeyboard,
    tapRaisesKeyboard = false,
    forwardScrollToParent,
  } = options;

  const lastTouchRef = useRef<TouchPoint | null>(null);
  const remainderRef = useRef(0);
  const momentumFiberRef = useRef<Fiber.RuntimeFiber<void, never> | null>(null);
  const openedHistoryRef = useRef(false);
  const startRef = useRef<TouchPoint | null>(null);
  const intentRef = useRef<TouchIntent>('undecided');
  const lastTapRef = useRef<TouchPoint | null>(null);
  const lastTapToggledRef = useRef(false);
  const holdTimerRef = useRef<number | null>(null);
  const zoomGestureRef = useRef<ZoomGesture | null>(null);
  // Keep a drag on the application's region under the first touch, even if
  // the finger later crosses into another region or lifts during a flick.
  const scrollOriginRef = useRef<ReportPosition | undefined>(undefined);
  // The finger on the screen started a gesture this hook is following.
  const gestureRef = useRef(false);

  const velocitySamplesRef = useRef<Array<{ t: number; y: number }>>([]);
  const slideSamplesRef = useRef<TouchPoint[]>([]);

  const cancelMomentum = useCallback(() => {
    if (momentumFiberRef.current !== null) {
      Effect.runFork(Fiber.interrupt(momentumFiberRef.current));
      momentumFiberRef.current = null;
    }
  }, []);

  const cancelHold = useCallback(() => {
    if (holdTimerRef.current !== null) {
      window.clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
  }, []);

  useEffect(
    () => () => {
      cancelMomentum();
      cancelHold();
    },
    [cancelMomentum, cancelHold],
  );

  // A command or a return to the live edge ends the scroll view's flick.
  useLayoutEffect(() => {
    if (!scrollbackOpen) cancelMomentum();
  }, [cancelMomentum, scrollbackOpen]);

  const pixelToCell = useCallback(
    (p: { x: number; y: number }) =>
      clientToCell(
        { clientX: p.x, clientY: p.y },
        scrollRef.current,
        contentRef.current,
        charWidth,
        charHeight,
      ),
    [scrollRef, contentRef, charWidth, charHeight],
  );

  // Positive deltaPixels = finger moved down = scroll up (natural scrolling).
  const processPixelDelta = useCallback(
    (distance: number, zoom: ZoomGesture | null) => {
      const programScroll = alternateOn || mouseAnyFlag;
      const deltaPixels = terminalScrollPixels(distance, zoom, scrollbackOpen, programScroll);
      if (deltaPixels === 0) return;
      if (scrollbackOpen) {
        const { rows, remainder } = takeWholeRows(-deltaPixels, charHeight, remainderRef.current);
        remainderRef.current = remainder;
        if (scrollRef.current) scrollByRows(scrollRef.current, rows, charHeight);
      } else if (programScroll) {
        const { rows: lines, remainder } = takeWholeRows(
          -deltaPixels,
          charHeight,
          remainderRef.current,
        );
        remainderRef.current = remainder;
        if (lines === 0) return;

        sendScrollLines({
          send,
          paneId,
          lines,
          alternateOn,
          mouseAnyFlag,
          at: scrollOriginRef.current,
        });
      } else if (historySize > 0 && deltaPixels > 0 && !openedHistoryRef.current) {
        // Opens the scroll view, as a wheel-up does: until then the container
        // is pinned to the bottom.
        const { rows: lines, remainder } = takeWholeRows(
          -deltaPixels,
          charHeight,
          remainderRef.current,
        );
        remainderRef.current = remainder;
        if (lines === 0) return;
        openedHistoryRef.current = true;
        send({ type: 'ENTER_SCROLL_MODE', paneId, scrollLines: lines });
      }
    },
    [send, paneId, charHeight, alternateOn, mouseAnyFlag, scrollRef, scrollbackOpen, historySize],
  );
  // A flick can open scrollback before its momentum has finished.
  const processPixelDeltaRef = useRef(processPixelDelta);
  processPixelDeltaRef.current = processPixelDelta;

  // An alternate screen or a mouse-tracking program has no scrollback behind
  // what is on the screen to select in.
  const canHold = phoneLayout && !alternateOn && !mouseAnyFlag;
  // With a view open, a sideways drag is more likely reaching for the selection.
  const canSwipe = phoneLayout && !scrollbackOpen;

  const beginHold = useCallback(
    (start: TouchPoint) => {
      intentRef.current = 'hold';
      haptics.trigger(20);
      const cell = pixelToCell(start);
      const row = Math.max(0, Math.min(cell.y, paneHeight - 1));
      if (!copyModeActive) send({ type: 'ENTER_COPY_MODE', paneId });
      send({ type: 'COPY_MODE_WORD_SELECT', paneId, row, col: cell.x });
    },
    [send, paneId, pixelToCell, paneHeight, copyModeActive],
  );

  // The finger's gesture ends unfinished: the browser took the touch (a
  // system gesture, a dialog), or a second finger made it a pinch, which is
  // the browser's zoom.
  const letGo = useCallback(() => {
    if (!gestureRef.current) return;
    gestureRef.current = false;
    cancelHold();
    if (intentRef.current === 'swipe') {
      // An ordinary release can still commit by distance with zero speed.
      send({ type: 'GESTURE_SWIPE', dx: 0 });
      send({ type: 'GESTURE_SWIPE_END', speed: 0 });
    }
    intentRef.current = 'undecided';
    startRef.current = null;
    zoomGestureRef.current = null;
  }, [cancelHold, send]);

  const handleTouchStart = useCallback(
    (e: TouchEvent) => {
      if (e.touches.length !== 1 || isPinchZoomed()) {
        cancelMomentum();
        letGo();
        return;
      }
      // A preventDefault here would suppress the click of a control drawn
      // over the pane: a question's answer, an offer, Copy and Cancel.
      if (e.target instanceof Element && e.target.closest(OWN_TOUCH)) return;

      cancelMomentum();
      cancelHold();
      gestureRef.current = true;
      intentRef.current = 'undecided';
      remainderRef.current = 0;
      openedHistoryRef.current = false;

      const touch = e.touches[0];
      const start = point(touch, e.timeStamp);
      startRef.current = start;
      lastTouchRef.current = start;
      velocitySamplesRef.current = [{ t: e.timeStamp, y: touch.clientY }];
      slideSamplesRef.current = [start];
      zoomGestureRef.current = phoneLayout ? readZoomGesture(e.target, phoneZoomed) : null;
      const grid = scrollRef.current;
      scrollOriginRef.current =
        mouseAnyFlag && grid
          ? reportPosition(
              touch,
              grid,
              null,
              charWidth,
              charHeight,
              mousePixelsFlag,
              announcedCell,
              zoomGestureRef.current?.scale,
            )
          : undefined;

      // Pinch-zoomed, a finger is left to the browser: on iOS a first finger
      // whose touchstart was cancelled takes the whole gesture from it, so a
      // pinch back out would never zoom.
      if (canHold && !phoneZoomed) {
        // Otherwise a finger resting on text is the browser's long press (its
        // own selection, or a context menu), which cancels the touch.
        e.preventDefault();
        holdTimerRef.current = window.setTimeout(() => {
          holdTimerRef.current = null;
          if (gestureRef.current && intentRef.current === 'undecided') beginHold(start);
        }, HOLD_MS);
      }
    },
    [
      cancelMomentum,
      cancelHold,
      canHold,
      phoneLayout,
      phoneZoomed,
      beginHold,
      letGo,
      mouseAnyFlag,
      scrollRef,
      charWidth,
      charHeight,
      mousePixelsFlag,
      announcedCell,
    ],
  );

  const handleTouchMove = useCallback(
    (e: TouchEvent) => {
      if (!gestureRef.current) return;
      if (e.touches.length !== 1 || isPinchZoomed()) {
        letGo();
        return;
      }
      const touch = e.touches[0];
      const now = point(touch, e.timeStamp);
      const start = startRef.current ?? now;
      const zoom = zoomGestureRef.current;

      if (intentRef.current === 'undecided') {
        const sideways = zoom !== null && zoom.scale > 1;
        const intent = decideIntent(start, now, canSwipe || sideways);
        const isHorizontalPan =
          sideways &&
          intent === 'swipe' &&
          (!canSwipe || !slidesPastEdge(zoom.edges, now.x - start.x));
        intentRef.current = isHorizontalPan ? 'pan' : intent;
        if (intentRef.current !== 'undecided') cancelHold();
      }

      switch (intentRef.current) {
        case 'undecided':
          return;
        case 'hold': {
          e.preventDefault();
          const cell = pixelToCell(now);
          send({
            type: 'COPY_MODE_CURSOR_MOVE',
            paneId,
            row: Math.max(0, Math.min(cell.y, paneHeight - 1)),
            col: cell.x,
            relative: true,
          });
          return;
        }
        case 'swipe': {
          if (e.cancelable) e.preventDefault();
          const samples = slideSamplesRef.current;
          samples.push(now);
          if (samples.length > VELOCITY_SAMPLES + 1) {
            samples.splice(0, samples.length - VELOCITY_SAMPLES - 1);
          }
          send({ type: 'GESTURE_SWIPE', dx: now.x - start.x });
          return;
        }
        case 'pan': {
          if (!zoom) return;
          if (e.cancelable) e.preventDefault();
          const { viewport } = zoom;
          const dx = now.x - (lastTouchRef.current ?? start).x;
          const limit = Math.max(0, viewport.scrollWidth - viewport.clientWidth);
          viewport.scrollLeft = Math.min(limit, Math.max(0, viewport.scrollLeft - dx));
          lastTouchRef.current = now;
          return;
        }
        case 'scroll':
          break;
      }

      if (!zoom && forwardScrollToParent && historySize === 0 && !alternateOn && !mouseAnyFlag) {
        return;
      }
      if (e.cancelable) e.preventDefault();

      const deltaY = now.y - (lastTouchRef.current ?? start).y;
      lastTouchRef.current = now;

      const samples = velocitySamplesRef.current;
      samples.push({ t: e.timeStamp, y: touch.clientY });
      if (samples.length > VELOCITY_SAMPLES + 1) {
        samples.splice(0, samples.length - VELOCITY_SAMPLES - 1);
      }

      processPixelDelta(deltaY, zoom);
    },
    [
      processPixelDelta,
      forwardScrollToParent,
      historySize,
      alternateOn,
      mouseAnyFlag,
      canSwipe,
      cancelHold,
      letGo,
      pixelToCell,
      send,
      paneId,
      paneHeight,
    ],
  );

  const handleTap = useCallback(
    (tap: TouchPoint) => {
      if (dismissPhoneMenuOnTap) {
        send({ type: 'SET_PHONE_MENU_OPEN', open: false });
        if (phoneLayout) {
          // Dismiss in place; leave an open main-terminal keyboard as it is.
          lastTapRef.current = tap;
          lastTapToggledRef.current = false;
          return;
        }
      }
      if (phoneLayout && isDoubleTap(lastTapRef.current, tap)) {
        // The first tap of the pair toggled the keyboard (a phone brings
        // its keyboard up only inside the tap's own handler, never a
        // moment later), so this one puts it back.
        if (lastTapToggledRef.current) toggleMobileKeyboard(paneId);
        lastTapRef.current = null;
        lastTapToggledRef.current = false;
        haptics.trigger(15);
        if (toggleWidthOnDoubleTap) send({ type: 'PHONE_TOGGLE_VIEWPORT_OWNER', paneId });
        return;
      }
      lastTapRef.current = tap;
      haptics.trigger(10);
      send({ type: 'SELECT_PANE', paneId });
      // It has to be now: a phone brings its keyboard up only inside the
      // tap's own handler.
      lastTapToggledRef.current = (phoneLayout || tapRaisesKeyboard) && holdsKeyboard;
      if (lastTapToggledRef.current) toggleMobileKeyboard(paneId);
      else if (tapRaisesKeyboard) raiseMobileKeyboard(paneId);
      else focusMobileInput(paneId);
    },
    [
      send,
      paneId,
      phoneLayout,
      dismissPhoneMenuOnTap,
      holdsKeyboard,
      tapRaisesKeyboard,
      toggleWidthOnDoubleTap,
    ],
  );

  const handleTouchEnd = useCallback(
    (e: TouchEvent) => {
      if (!gestureRef.current) return;
      if (e.touches.length > 0 || isPinchZoomed()) {
        letGo();
        return;
      }
      gestureRef.current = false;
      cancelHold();
      const intent = intentRef.current;
      intentRef.current = 'undecided';
      const start = startRef.current;
      startRef.current = null;
      const zoom = zoomGestureRef.current;
      zoomGestureRef.current = null;

      if (intent === 'swipe') {
        send({ type: 'GESTURE_SWIPE_END', speed: releaseSpeed(slideSamplesRef.current) });
        return;
      }
      if (intent === 'hold') return;

      if (intent === 'undecided' && start && e.changedTouches.length === 1) {
        const tap = point(e.changedTouches[0], e.timeStamp);
        if (isTap(start, tap)) {
          // Suppresses the browser's synthetic mousedown/mouseup/click: that
          // mousedown would focus the pane wrapper (tabIndex=0), taking focus
          // from the hidden mobile input and closing the keyboard.
          e.preventDefault();
          handleTap(tap);
          return;
        }
      }
      if (intent !== 'scroll') return;

      const samples = velocitySamplesRef.current;
      if (samples.length < 2) return;

      const first = samples[0];
      const last = samples[samples.length - 1];
      const dt = last.t - first.t;
      if (dt <= 0 || e.timeStamp - last.t > FLICK_RELEASE_MS) return;

      let velocity = (last.y - first.y) / dt; // px/ms
      velocity = Math.max(-MAX_VELOCITY, Math.min(MAX_VELOCITY, velocity));

      if (Math.abs(velocity) < MIN_VELOCITY) return;

      let lastFrameTime = performance.now();

      const step = (): Effect.Effect<void> =>
        nextFrame.pipe(
          Effect.flatMap((now) => {
            if (isPinchZoomed() || !scrollRef.current?.getClientRects().length) return Effect.void;
            if (zoom && Number(zoom.frame.style.getPropertyValue('--phone-zoom')) !== zoom.scale) {
              return Effect.void;
            }
            const elapsed = now - lastFrameTime;
            lastFrameTime = now;

            velocity *= Math.pow(DECELERATION_RATE, elapsed);

            if (Math.abs(velocity) < MIN_VELOCITY) {
              remainderRef.current = 0;
              return Effect.void;
            }

            processPixelDeltaRef.current(velocity * elapsed, zoom);
            return step();
          }),
        );

      momentumFiberRef.current = Effect.runFork(
        step().pipe(
          Effect.ensuring(
            Effect.sync(() => {
              momentumFiberRef.current = null;
            }),
          ),
        ),
      );
    },
    [send, scrollRef, cancelHold, letGo, handleTap],
  );

  return {
    handleTouchStart,
    handleTouchMove,
    handleTouchEnd,
    handleTouchCancel: letGo,
  };
}
