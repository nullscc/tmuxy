/**
 * The phone's tab strip, at the top of the screen over the terminal, upright
 * and held sideways: the desktop's tabs and the buttons at their right end
 * (StatusBar.tsx), the whole width. A phone has no sidebars, so neither
 * their toggles nor their titles. The rightmost button opens the phone menu.
 */

import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { useAppSelector, useAppSend } from '../../machines/appHooks';
import { selectPhoneBottomViews, selectPhoneLandscape } from '../../machines/selectors/layout';
import { TabStripActions } from '../StatusBar';
import { WindowTabs } from '../WindowTabs';
import { MenuGlyph } from '../menus/AppMenu';

export const PHONE_MENU_PANEL_ID = 'phone-menu-panel';

export function PhoneTabStrip({
  panelRef,
  ready,
}: {
  panelRef: RefObject<HTMLDivElement | null>;
  ready: boolean;
}) {
  const send = useAppSend();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const focusMenuOnOpen = useRef(false);
  const open = useAppSelector((ctx) => ctx.phoneMenuOpen);
  const landscape = useAppSelector(selectPhoneLandscape);
  const views = useAppSelector(selectPhoneBottomViews);

  useLayoutEffect(() => {
    if (!open || !focusMenuOnOpen.current) return;
    focusMenuOnOpen.current = false;
    panelRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus();
  }, [open, panelRef]);

  useEffect(() => {
    if (!open) return;
    const dismissOutside = ({ target }: MouseEvent) => {
      if (!(target instanceof Element)) return;
      if (buttonRef.current?.contains(target) || panelRef.current?.contains(target)) return;
      // Keep the keyboard controls and portaled dialogs interactive while the panel is open.
      if (target.closest('.key-row, .modal-overlay-centered, .compose-sheet-backdrop')) return;
      send({ type: 'SET_PHONE_MENU_OPEN', open: false });
    };
    // Click, rather than a touch start, leaves drags and browser gestures alone.
    document.addEventListener('click', dismissOutside, true);
    return () => document.removeEventListener('click', dismissOutside, true);
  }, [open, panelRef, send]);

  const menu = (
    <button
      ref={buttonRef}
      type="button"
      className={`app-menu-button phone-menu-toggle${open ? ' is-open' : ''}`}
      aria-label="Menu"
      aria-expanded={open}
      aria-controls={open ? PHONE_MENU_PANEL_ID : undefined}
      data-testid="phone-menu-toggle"
      disabled={!open && (!ready || (!landscape && views.length === 0))}
      onClick={(event) => {
        focusMenuOnOpen.current = !open && event.detail === 0;
        send({ type: 'SET_PHONE_MENU_OPEN', open: !open });
      }}
    >
      <MenuGlyph />
    </button>
  );

  return (
    <div className="statusbar phone-tab-strip" data-testid="phone-tab-strip">
      <div className="statusbar-inner">
        <WindowTabs />
        <TabStripActions phoneMenu={menu} />
      </div>
    </div>
  );
}
