/**
 * The zoom: the terminal's scale in the browser — the grid, not tmux's zoom
 * — set by a double tap in the overview. A double tap in the
 * readable phone width instead gives the shared window back. App.tsx draws
 * the local zoom scrolled to the point a double tap hit. The zoom is kept
 * per device.
 * The phone menu can show the app menu, the tabs/panes
 * tree or the dock — the pinned terminal the desktop keeps in its right
 * column, the same `sidebar-right` window, created the same way on first
 * use — picked by its tabs or a sideways swipe. The dock's
 * pane is sized to the view it is drawn in (SET_PHONE_DOCK_SIZE, written to
 * the window as the desktop's drag writes a dragged width), and holds the
 * keyboard while it is in front.
 */

import {
  PHONE_DOCK_VIEW,
  PHONE_MENU_VIEW,
  phoneBottomViews,
  shownPhoneView,
} from '../../../domain/ui/phoneAreas';
import { assign, sendTo } from 'xstate';
import { act, assignCtx, type Ctx, type EnqueueAction, type Evt } from '../actionTypes';
import { selectRightSidebarPane } from '../../selectors/panesAndSidebars';
import { phoneShowsReadableGrid, releaseKeyboard } from '../helpers';
import { savePhoneZoomPref } from '../../../infra/prefs';
import { readablePhoneViewport } from '../../../infra/dom/phoneLayout';
import { isWindowId, type WindowId } from '../../../domain/ids';
import type { ViewportOwnerCall } from '../../actors/viewportOwnerCall';

/** A real width takes the place of the transform used by the overview. */
function resetPhoneScale(enqueue: EnqueueAction): void {
  savePhoneZoomPref(1);
  enqueue(assign({ phoneZoom: 1, phoneZoomAt: null }));
}

function requestPhoneWidth(
  enqueue: EnqueueAction,
  windowId: WindowId,
  size: ViewportOwnerCall['size'],
): void {
  const requestId = Symbol();
  enqueue(assign({ phoneViewportPending: requestId }));
  enqueue(sendTo('tmux', { type: 'SET_VIEWPORT_OWNER' as const, requestId, windowId, size }));
}

type Arrival = NonNullable<Ctx['phoneWidthArrival']>;

function readArrival(arrival: Arrival, event: Evt): Arrival {
  if (event.type === 'TMUX_SESSION_SWITCHED' && event.sessionName === arrival.sessionName) {
    return arrival.opened ? arrival : { ...arrival, opened: true };
  }
  if (event.type !== 'TMUX_MODEL_UPDATE') return arrival;
  // Committed state identifies the session and tab, including when its first
  // frame reaches the app before the switching promise answers.
  const server = event.model.committed;
  if (server.sessionName !== arrival.sessionName) return arrival;
  const target = arrival.destination;
  const id = target && server.windows.some((w) => w.id === target) ? target : server.activeWindowId;
  const windowId =
    id === server.activeWindowId &&
    isWindowId(id) &&
    server.windows.some((w) => w.id === id && w.windowType === 'tab') &&
    server.panes.some((p) => p.windowId === id)
      ? id
      : null;
  return windowId === arrival.windowId ? arrival : { ...arrival, windowId };
}

function claimOnArrival(context: Ctx, arrival: Arrival, enqueue: EnqueueAction): boolean {
  const { windowId } = arrival;
  if (
    !arrival.opened ||
    !context.phoneLayout ||
    !context.connected ||
    !windowId ||
    context.activeWindowId !== windowId
  )
    return false;
  const size = readablePhoneViewport(context.measuredCell, context.phoneScreenHeight);
  if (!size) return false;
  // Only one request per deliberate switch, even if the server refuses it
  // or a desktop later takes the window back.
  enqueue(assign({ phoneWidthArrival: null }));
  requestPhoneWidth(enqueue, windowId, size);
  return true;
}

export const phoneActions = {
  phone_toggleZoom: act(({ context, event, enqueue }) => {
    if (event.type !== 'TOGGLE_PHONE_ZOOM' || context.phoneViewportPending !== null) return;
    // A touch can finish on the old pane after another tab has come forward.
    const pane = context.panes.find((p) => p.tmuxId === event.paneId);
    if (!pane || pane.windowId !== context.activeWindowId) return;
    if (phoneShowsReadableGrid(context)) {
      enqueue.raise({ type: 'PHONE_SET_VIEWPORT_OWNER', claim: false });
      return;
    }
    const zoom = context.phoneZoom > 1 ? 1 : 2;
    savePhoneZoomPref(zoom);
    enqueue(
      assign({
        phoneZoom: zoom,
        phoneZoomAt: zoom > 1 ? { x: event.x ?? null, y: event.y ?? null } : null,
      }),
    );
  }),

  phone_setMenuOpen: act(({ event, context, enqueue }) => {
    if (event.type !== 'SET_PHONE_MENU_OPEN' || event.open === context.phoneMenuOpen) return;
    if (event.open) {
      if (!context.phoneLayout) return;
      const view = shownPhoneView(phoneBottomViews(context.uiLayout), PHONE_MENU_VIEW);
      if (!context.phoneLandscape && !view) return;
      enqueue(assign({ phoneMenuOpen: true }));
      if (!context.phoneLandscape && view) {
        enqueue.raise({ type: 'SET_PHONE_BOTTOM_VIEW', view: view.id });
      }
      return;
    }
    enqueue(assign({ phoneMenuOpen: false, phoneBottomView: PHONE_MENU_VIEW }));
    // The portrait dock no longer has an input surface when its panel closes.
    if (!context.phoneLandscape) releaseKeyboard(enqueue, 'right');
  }),

  phone_setScreenHeight: assignCtx(({ event }) =>
    event.type === 'SET_PHONE_SCREEN_HEIGHT' ? { phoneScreenHeight: event.height } : {},
  ),

  phone_followSession: act(({ context, event, enqueue }) => {
    if (event.type !== 'SWITCH_SESSION') return;
    const destination = context.pendingGoTo;
    enqueue(
      assign({
        phoneWidthArrival: context.phoneWidthPreferred
          ? {
              sessionName: event.sessionName,
              opened: false,
              windowId: null,
              destination:
                destination?.sessionName === event.sessionName ? destination.windowId : null,
            }
          : null,
      }),
    );
  }),

  phone_applyArrival: act(({ context, event, enqueue }) => {
    const previous = context.phoneWidthArrival;
    if (!previous) return;
    const next = readArrival(previous, event);
    if (!claimOnArrival(context, next, enqueue) && next !== previous) {
      enqueue(assign({ phoneWidthArrival: next }));
    }
  }),

  phone_setViewportOwner: act(({ context, event, enqueue }) => {
    if (
      event.type !== 'PHONE_SET_VIEWPORT_OWNER' ||
      !context.connected ||
      !context.phoneLayout ||
      context.phoneViewportPending !== null ||
      !isWindowId(context.activeWindowId)
    ) {
      return;
    }
    const size = event.claim
      ? readablePhoneViewport(context.measuredCell, context.phoneScreenHeight)
      : null;
    if (event.claim && size === null) return;
    enqueue(assign({ phoneWidthPreferred: event.claim, phoneWidthArrival: null }));
    requestPhoneWidth(enqueue, context.activeWindowId, size);
  }),

  phone_viewportOwnerAnswered: act(({ context, event, enqueue }) => {
    if (
      event.type !== 'PHONE_VIEWPORT_OWNER_ANSWERED' ||
      context.phoneViewportPending !== event.requestId
    ) {
      return;
    }
    enqueue(assign({ phoneViewportPending: null }));
    const active = event.windowId === context.activeWindowId;
    if (event.error !== undefined) {
      if (active) enqueue.raise({ type: 'NOTIFY', text: event.error });
      return;
    }
    const previous = context.phoneViewport;
    const phoneViewport =
      event.cols !== null
        ? { windowId: event.windowId, cols: event.cols, resetZoomOnReadable: true }
        : previous?.windowId === event.windowId
          ? null
          : previous;
    if (active) resetPhoneScale(enqueue);
    if (phoneViewport === previous) return;
    enqueue(assign({ phoneViewport }));
    // A different window's successful claim also gives this stream's prior one back.
    if (active || previous?.windowId === context.activeWindowId) {
      enqueue.raise({ type: 'REFIT_GRID' });
    }
  }),

  phone_applyViewportScale: act(({ context, enqueue }) => {
    const width = context.phoneViewport;
    // The request can be answered before the resized grid is drawn, or
    // while another tab is current. Clear local zoom once it does appear.
    if (!width?.resetZoomOnReadable || !phoneShowsReadableGrid(context)) return;
    enqueue(assign({ phoneViewport: { ...width, resetZoomOnReadable: false } }));
    if (context.phoneZoom > 1) resetPhoneScale(enqueue);
  }),

  phone_resetViewport: act(({ context, enqueue }) => {
    if (context.phoneViewport === null && context.phoneViewportPending === null) return;
    enqueue(assign({ phoneViewport: null, phoneViewportPending: null }));
    enqueue.raise({ type: 'REFIT_GRID' });
  }),

  phone_cancelArrival: assignCtx({ phoneWidthArrival: null }),

  phone_setBottomView: act(({ context, event, enqueue }) => {
    if (event.type !== 'SET_PHONE_BOTTOM_VIEW') return;
    if (event.view === context.phoneBottomView) return;
    enqueue(assign({ phoneBottomView: event.view }));
    if (event.view !== PHONE_DOCK_VIEW) {
      releaseKeyboard(enqueue, 'right');
      return;
    }
    enqueue.raise(
      selectRightSidebarPane(context)
        ? { type: 'FOCUS_SIDEBAR' as const, side: 'right' as const }
        : { type: 'START_SIDEBAR' as const, side: 'right' as const },
    );
  }),

  /** The dock's view was measured: the dock's pane is sized to it (sidebars_syncDockSize). */
  phone_setDockSize: act(({ context, event, enqueue }) => {
    if (event.type !== 'SET_PHONE_DOCK_SIZE') return;
    if (event.cols < 1 || event.rows < 1) return;
    const view = context.phoneDockView;
    if (view && view.cols === event.cols && view.rows === event.rows) return;
    enqueue(assign({ phoneDockView: { cols: event.cols, rows: event.rows } }));
    enqueue.raise({ type: 'SYNC_DOCK_SIZE' as const });
  }),
};
