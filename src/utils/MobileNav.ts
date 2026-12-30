import type { App } from 'obsidian';
import { Platform } from 'obsidian';

import { attempt } from './safe';

interface MobileNavbar {
  hideNavigation?: () => void;
  restoreNavigation?: () => void;
  /** Ignore scrolling until the user next touches the screen. */
  holdNavigation?: () => void;
}

function getNavbar(app: App): MobileNavbar | undefined {
  return (app as unknown as { mobileNavbar?: MobileNavbar }).mobileNavbar;
}

/**
 * Hide Obsidian's phone navigation until the user scrolls up.
 *
 * Does nothing if the user has turned off Obsidian's automatic full screen
 * setting, as scrolling would then never bring the navigation back.
 */
export function hideMobileNav(app: App): void {
  if (!Platform.isPhone || !activeDocument.body.classList.contains('auto-full-screen')) return;

  const navbar = getNavbar(app);
  if (!navbar?.restoreNavigation) return;

  attempt(() => {
    navbar.hideNavigation?.();
    // Stop our own initial scroll from revealing it again
    navbar.holdNavigation?.();
  }, 'Hide mobile navigation');
}

export function restoreMobileNav(app: App): void {
  if (!Platform.isPhone) return;
  attempt(() => getNavbar(app)?.restoreNavigation?.(), 'Restore mobile navigation');
}
