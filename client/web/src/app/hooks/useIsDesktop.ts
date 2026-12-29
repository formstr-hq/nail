import { useSyncExternalStore } from 'react'

/** Tailwind's `md` breakpoint: the width at which the composer stops being a
 *  full-screen phone sheet and becomes a docked desktop panel. */
const DESKTOP_QUERY = '(min-width: 768px)'

function subscribe(onChange: () => void) {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {}
  const mql = window.matchMedia(DESKTOP_QUERY)
  mql.addEventListener('change', onChange)
  return () => mql.removeEventListener('change', onChange)
}

function getSnapshot() {
  // No matchMedia (SSR prerender, jsdom): treat as desktop, the layout the
  // markup defaults to.
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true
  return window.matchMedia(DESKTOP_QUERY).matches
}

/** True at the `md` breakpoint and up. Used where a control has to MOVE
 *  between layouts rather than just restyle, so it renders exactly once. */
export function useIsDesktop() {
  return useSyncExternalStore(subscribe, getSnapshot, () => true)
}
