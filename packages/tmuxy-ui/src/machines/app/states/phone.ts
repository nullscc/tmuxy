/**
 * phone state — what only the phone layout has (infra/dom/phoneLayout.ts).
 *
 * Every event here is spread into the machine root. Picture zoom is local,
 * while readable width changes shared sizing. The dock reaches tmux through
 * the same sidebar ops the desktop's right column uses.
 */

export const phoneGlobalEvents = {
  TOGGLE_PHONE_ZOOM: { actions: 'phone_toggleZoom' },
  PHONE_TOGGLE_VIEWPORT_OWNER: { actions: 'phone_toggleViewportOwner' },
  SET_PHONE_MENU_OPEN: { actions: 'phone_setMenuOpen' },
  SET_PHONE_BOTTOM_VIEW: { actions: 'phone_setBottomView' },
  SET_PHONE_DOCK_SIZE: { actions: 'phone_setDockSize' },
  SET_PHONE_SCREEN_HEIGHT: { actions: ['phone_setScreenHeight', 'phone_applyArrival'] },
  PHONE_SET_VIEWPORT_OWNER: { actions: 'phone_setViewportOwner' },
  PHONE_VIEWPORT_OWNER_ANSWERED: {
    actions: ['phone_viewportOwnerAnswered', 'phone_applyViewportScale'],
  },
} as const;
