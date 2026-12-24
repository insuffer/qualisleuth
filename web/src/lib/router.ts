import { useCallback, useEffect, useState } from 'react';

export interface RouteInfo {
  path: string;
  segments: string[];
  query: URLSearchParams;
  raw: string;
}

export function parseHash(hash: string): RouteInfo {
  const cleaned = hash.replace(/^#/, '') || '/';
  const [pathname, search = ''] = cleaned.split('?');
  const normalized = pathname.startsWith('/') ? pathname : `/${pathname}`;
  const segments = normalized.split('/').filter(Boolean);
  return {
    path: normalized,
    segments,
    query: new URLSearchParams(search),
    raw: cleaned,
  };
}

export function navigate(to: string): void {
  const target = to.startsWith('#') ? to : `#${to.startsWith('/') ? to : `/${to}`}`;
  if (window.location.hash === target) {
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    return;
  }
  window.location.hash = target;
}

export function useRoute(): RouteInfo {
  const [route, setRoute] = useState<RouteInfo>(() => parseHash(window.location.hash));

  useEffect(() => {
    const onChange = () => setRoute(parseHash(window.location.hash));
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);

  return route;
}

export function useNavigate(): (to: string) => void {
  return useCallback((to: string) => navigate(to), []);
}
