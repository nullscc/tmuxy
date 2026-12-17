import type { PaneId, WindowId } from '../../domain/ids';
import type { BottomView } from './domain';

export type PhoneEvent =
  /** A double tap from a terminal pane, with a point for local zoom. */
  | { type: 'TOGGLE_PHONE_ZOOM'; paneId: PaneId; x?: number; y?: number }
  /** The bar between the phone's terminal and its bottom view, released. */
  | { type: 'SET_PHONE_SPLIT'; zoom: number; collapsed: boolean }
  | { type: 'SET_PHONE_BOTTOM_VIEW'; view: BottomView }
  | { type: 'SET_PHONE_DOCK_SIZE'; cols: number; rows: number }
  | { type: 'PHONE_SET_VIEWPORT_OWNER'; claim: boolean }
  | {
      type: 'PHONE_VIEWPORT_OWNER_ANSWERED';
      requestId: symbol;
      windowId: WindowId;
      cols: number | null;
      error?: string;
    };
