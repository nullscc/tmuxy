/**
 * PhoneLeftSide — the column left of the terminal on a phone held sideways:
 * the tabs/panes tree and the link's round trip when it is slow. The Menu
 * button in the top strip puts the phone's menu pages in the tree's place.
 */

import { memo } from 'react';
import { SidebarTree } from '../SidebarTree';
import { PhoneMenu } from './PhoneMenu';
import { LinkLatencyBadge } from '../LinkLatencyBadge';
import { useAppSelector } from '../../machines/appHooks';

export const PhoneLeftSide = memo(function PhoneLeftSide() {
  const menu = useAppSelector((ctx) => ctx.phoneMenuOpen);
  return (
    <>
      <div className="phone-side-strip">
        <LinkLatencyBadge explainOnTap />
      </div>
      {menu ? (
        <PhoneMenu />
      ) : (
        <div className="phone-tree">
          <SidebarTree focused={false} />
        </div>
      )}
    </>
  );
});
