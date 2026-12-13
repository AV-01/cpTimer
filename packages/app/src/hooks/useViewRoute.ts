/**
 * Each page has its own address, so it can be linked, bookmarked and reloaded,
 * and the browser's Back and Forward buttons move between pages:
 *
 *   /           the timer (home)
 *   /trainer    the trainer
 *   /insights   insights
 *   /themes     the theme store
 *
 * An open solve stays a fragment on top of any page (`#solve/<id>`, see
 * useSolveRoute). Addresses that name no page are replaced by the home page,
 * and the old `#themes` fragment by `/themes`. Paths are relative to the
 * app's base URL, so the app also works from a subfolder.
 */
import { useCallback, useEffect, useState } from 'react';
import type { View } from '../components/TopBar.js';

export const VIEW_PATHS: Record<View, string> = {
  timer: '',
  trainer: 'trainer',
  insights: 'insights',
  store: 'themes',
};

export const VIEW_TITLES: Record<View, string> = {
  timer: 'cpTimer',
  trainer: 'Trainer · cpTimer',
  insights: 'Insights · cpTimer',
  store: 'Theme store · cpTimer',
};

const base = (): string => {
  const b = import.meta.env?.BASE_URL ?? '/';
  return b.endsWith('/') ? b : `${b}/`;
};

/** The address of a page. */
export const pathFor = (view: View, root = base()): string => root + VIEW_PATHS[view];

/** The page an address names, or null when it names none (the caller sends it home). */
export function viewFromPath(pathname: string, root = base()): View | null {
  if (!pathname.startsWith(root) && `${pathname}/` !== root) return null;
  const rest = pathname.slice(root.length).replace(/\/+$/, '');
  const hit = (Object.keys(VIEW_PATHS) as View[]).find((v) => VIEW_PATHS[v] === rest);
  return hit ?? null;
}

/** Where to send an address: its page, and the address to show instead when it is not the page's own. */
export function resolve(pathname: string, hash: string, root = base()): { view: View; replace: string | null } {
  if (hash === '#themes') return { view: 'store', replace: pathFor('store', root) };
  const view = viewFromPath(pathname, root);
  if (view === null) return { view: 'timer', replace: pathFor('timer', root) + hash };
  return { view, replace: null };
}

export function useViewRoute(): [View, (v: View) => void] {
  const [view, setState] = useState<View>(() => {
    const r = resolve(location.pathname, location.hash);
    if (r.replace) history.replaceState(history.state, '', r.replace);
    return r.view;
  });
  useEffect(() => {
    const sync = () => {
      const r = resolve(location.pathname, location.hash);
      if (r.replace) history.replaceState(history.state, '', r.replace);
      setState(r.view);
    };
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, []);
  useEffect(() => {
    document.title = VIEW_TITLES[view];
  }, [view]);
  const setView = useCallback((next: View) => {
    setState(next);
    const path = pathFor(next);
    // A new history entry per page, like following a link; an open solve's fragment does not carry over.
    if (location.pathname !== path || location.hash) history.pushState(null, '', path);
  }, []);
  return [view, setView];
}
