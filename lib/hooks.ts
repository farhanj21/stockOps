'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useSyncExternalStore } from 'react';
import { SHOW_COST as SHOW_COST_OPTION } from './config';
import { isAdminRole, NO_PERMS } from './roles';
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
  return { user, role, roleId, isOwner: me?.isOwner ?? false, org: me?.org ?? null, demo: me?.demo ?? false, sampleData: me?.sampleData ?? false, perms: me?.perms ?? NO_PERMS };
}

/**
 * Production houses for the signed-in person: every house (for labels and filters), and the ones
 * they may plan and log batches in (all of them for an Admin or the owner).
 */
export function useHouses() {
  const houses = useStore((s) => s.data.houses);
  const me = useStore((s) => s.me);
  const all = !!me && (me.isOwner || isAdminRole(me.roleId));
  const mine = all ? houses : houses.filter((h) => h.memberIds.includes(me?.userId ?? ''));
  const name = (id?: string | null) => houses.find((h) => h.id === id)?.name ?? '';
  return { houses, mine, enabled: houses.length > 0, name, canUse: (id?: string | null) => !id || all || mine.some((h) => h.id === id) };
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
