'use client';

import React from 'react';
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet';
import { WorkspaceNavigation } from './WorkspaceNavigation';

const mobileTrigger = '[aria-controls="workspace-mobile-navigation"]';
const desktopRail = '#workspace-primary-navigation-content';

export function restoreNavigationFocus(blurred?: HTMLElement) {
  const mobile = window.matchMedia('(max-width: 767px)');
  // Crossing the breakpoint blurs the hidden navigation before the resize event.
  if (blurred && !blurred.closest(mobile.matches ? desktopRail : mobileTrigger)) return;
  window.requestAnimationFrame(() => {
    // A route change may already have focused its destination heading.
    if (document.activeElement !== document.body) return;
    const target = mobile.matches ? mobileTrigger : `${desktopRail} a[aria-current="page"]`;
    document.querySelector<HTMLElement>(target)?.focus();
  });
}

export function WorkspaceMobileNavigation({
  onOpenChange,
  onSignOut,
  open,
  pathname,
  signOutDisabled,
}: {
  onOpenChange: (open: boolean) => void;
  onSignOut: () => void;
  open: boolean;
  pathname: string;
  signOutDisabled: boolean;
}) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        aria-label="Workspace navigation"
        className="rounded-r-[18px] border-0 bg-workspace-sidebar p-0 text-workspace-sidebar-text"
        id="workspace-mobile-navigation"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          restoreNavigationFocus();
        }}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          window.requestAnimationFrame(() => {
            document
              .querySelector<HTMLElement>('#workspace-mobile-navigation-content a[href]')
              ?.focus();
          });
        }}
        side="left"
      >
        <SheetTitle className="sr-only">Workspace navigation</SheetTitle>
        <WorkspaceNavigation
          allowCollapse={false}
          collapsed={false}
          navigationId="workspace-mobile-navigation-content"
          onCollapsedChange={() => undefined}
          onNavigate={() => onOpenChange(false)}
          onSignOut={onSignOut}
          pathname={pathname}
          signOutDisabled={signOutDisabled}
        />
      </SheetContent>
    </Sheet>
  );
}
