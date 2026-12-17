/**
 * The zoom: the terminal's scale in the browser — the grid, not tmux's zoom
 * — set by the bar under the keys (PhoneDivider), which also folds the
 * terminal away, or by a double tap in the overview. A double tap in the
 * readable phone width instead gives the shared window back. App.tsx draws
 * the local zoom scrolled to the point a double tap hit. The split is kept
 * per device.
 * The bottom view: under the keys a phone shows the app menu, the tabs/panes
 * tree or the dock — the pinned terminal the desktop keeps in its right
 * column, the same `sidebar-right` window, created the same way on first
 * use — picked by the tab bar under them or a sideways swipe. The dock's
 * pane is sized to the view it is drawn in (SET_PHONE_DOCK_SIZE, written to
 * the window as the desktop's drag writes a dragged width), and holds the
 * keyboard while it is in front.
 */

import { PHONE_DOCK_VIEW } from '../../../domain/ui/phoneAreas';
import { assign, sendTo } from 'xstate';
import { act, type EnqueueAction } from '../actionTypes';
import { selectRightSidebarPane } from '../../selectors/panesAndSidebars';
import { phoneShowsReadableGrid, releaseKeyboard } from '../helpers';
import { DEFAULT_SPLIT, toggleZoom } from '../../../domain/phoneSplit';
import { savePhoneSplitPref } from '../../../infra/prefs';
import { readablePhoneGrid } from '../../../infra/dom/phoneLayout';

/** A real width takes the place of the transform used by the overview. */
function resetPhoneScale(enqueue: EnqueueAction): void {
  savePhoneSplitPref(DEFAULT_SPLIT);
  enqueue(assign({ phoneZoom: 1, phoneCollapsed: false, phoneZoomAt: null }));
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
    const split = toggleZoom({ zoom: context.phoneZoom, collapsed: context.phoneCollapsed });
    savePhoneSplitPref(split);
    enqueue(
      assign({
        phoneZoom: split.zoom,
        phoneCollapsed: split.collapsed,
        phoneZoomAt: split.zoom > 1 ? { x: event.x ?? null, y: event.y ?? null } : null,
      }),
    );
  }),

  phone_setSplit: act(({ event, enqueue }) => {
    if (event.type !== 'SET_PHONE_SPLIT') return;
    const split = { zoom: Math.max(1, event.zoom), collapsed: event.collapsed };
    savePhoneSplitPref(split);
    enqueue(assign({ phoneZoom: split.zoom, phoneCollapsed: split.collapsed, phoneZoomAt: null }));
  }),

  phone_setViewportOwner: act(({ context, event, enqueue }) => {
    if (
      event.type !== 'PHONE_SET_VIEWPORT_OWNER' ||
      !context.connected ||
      !context.phoneLayout ||
      context.phoneViewportPending !== null ||
      !context.activeWindowId
    ) {
      return;
    }
    const size = event.claim ? readablePhoneGrid(context.measuredCell)?.size : null;
    if (size === undefined) return;
    const requestId = Symbol();
    enqueue(assign({ phoneViewportPending: requestId }));
    enqueue(
      sendTo('tmux', {
        type: 'SET_VIEWPORT_OWNER' as const,
        requestId,
        windowId: context.activeWindowId,
        size,
      }),
    );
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
    if (context.phoneZoom > 1 || context.phoneCollapsed) resetPhoneScale(enqueue);
  }),

  phone_resetViewport: act(({ context, enqueue }) => {
    if (context.phoneViewport === null && context.phoneViewportPending === null) return;
    enqueue(assign({ phoneViewport: null, phoneViewportPending: null }));
    enqueue.raise({ type: 'REFIT_GRID' });
  }),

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
