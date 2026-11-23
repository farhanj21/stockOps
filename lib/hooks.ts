'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useSyncExternalStore } from 'react';
import { SHOW_COST as SHOW_COST_OPTION } from './config';
import { NO_PERMS } from './roles';
import { useStore } from './store';
import type { User } from './types';
import { useUI, type UIState } from './ui';

export type Tab = 'home' | 'stock' | 'plan' | 'orders' | 'setup' | 'team';

export const TAB_PATH: Record<Tab, string> = {
  home: '/',
  stock: '/stock',
  plan: '/plan',
  orders: '/orders',
  setup: '/setup',
  team: '/team',
};

export function tabOf(pathname: string): Tab {
  const seg = pathname.split('/')[1];
  return (Object.keys(TAB_PATH) as Tab[]).find((t) => t === seg) ?? 'home';
}

/** Signed-in user, their active role and what that role may do (the server enforces the same rules). */
export function useCurrentUser() {
  const me = useStore((s) => s.me);
  const users = useStore((s) => s.data.users);
  const role = me?.role ?? '';
  const roleId = me?.roleId ?? '';
  const user: User = users.find((u) => u.id === me?.userId) ?? { id: me?.userId ?? '', name: '—', username: '', email: '', roleId, role, isOwner: false };
  return {
    user,
    role,
    roleId,
    isOwner: me?.isOwner ?? false,
    /** Owner or Admin role: sets up production houses and works in all of them. */
    isAdmin: me?.isAdmin ?? false,
    org: me?.org ?? null,
    demo: me?.demo ?? false,
    sampleData: me?.sampleData ?? false,
    perms: me?.perms ?? NO_PERMS,
    /** The organization has production houses, but this person hasn't been added to one. */
    houseless: me?.houseless ?? false,
  };
}

/**
 * Production houses for the signed-in person: the ones they may work in (every house for an Admin)
 * and the one they are in now. Everything on screen belongs to the current house.
 */
export function useHouses() {
  const houses = useStore((s) => s.data.houses);
  const houseId = useStore((s) => s.me?.houseId ?? null);
  const current = houses.find((h) => h.id === houseId) ?? null;
  return { houses, current, enabled: houses.length > 0 };
}

/** Rs costs are shown only when the display option is on and the person's role has "See costs". */
export function useShowCost() {
  const costs = useStore((s) => s.me?.perms.costs ?? false);
  return SHOW_COST_OPTION && costs;
}

/** Matches the desktop breakpoint in the stylesheets. */
const WIDE_QUERY = '(min-width: 960px)';

function subscribeWide(cb: () => void) {
  const mq = window.matchMedia(WIDE_QUERY);
  mq.addEventListener('change', cb);
  return () => mq.removeEventListener('change', cb);
}

export function useIsWide() {
  return useSyncExternalStore(subscribeWide, () => window.matchMedia(WIDE_QUERY).matches, () => false);
}

/** Switch tab, clearing search and closing any open sheet, optionally presetting screen state. */
export function useGo() {
  const router = useRouter();
  return useCallback(
    (tab: Tab, extra?: Partial<UIState>) => {
      useUI.getState().set({ query: '', sheetOpen: false, ...extra });
      router.push(TAB_PATH[tab]);
    },
    [router],
  );
}
