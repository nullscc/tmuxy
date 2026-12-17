import type { PaneId, WindowId } from '../../domain/ids';
import type { BottomView } from './domain';

export type PhoneEvent =
  | { type: 'TOGGLE_PHONE_ZOOM' }
  /** A double tap on the visible terminal switches its shared width. */
  | { type: 'PHONE_TOGGLE_VIEWPORT_OWNER'; paneId: PaneId }
  /** The bar between the phone's terminal and its bottom view, released. */
  | { type: 'SET_PHONE_MENU_OPEN'; open: boolean }
  | { type: 'SET_PHONE_BOTTOM_VIEW'; view: BottomView }
  | { type: 'SET_PHONE_DOCK_SIZE'; cols: number; rows: number }
  | { type: 'SET_PHONE_SCREEN_HEIGHT'; height: number }
  | { type: 'PHONE_SET_VIEWPORT_OWNER'; claim: boolean }
  | {
      type: 'PHONE_VIEWPORT_OWNER_ANSWERED';
      requestId: symbol;
      windowId: WindowId;
      cols: number | null;
      error?: string;
    };
