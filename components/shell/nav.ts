'use client';

import type { IconName } from '@/components/Icon';
import { useCurrentUser, type Tab } from '@/lib/hooks';
import { useModel } from '@/lib/model';
import { useUI } from '@/lib/ui';

export interface NavItem {
  tab: Tab;
  label: string;
  short: string;
  icon: IconName;
  badge?: { count: number; tone: 'danger' | 'gold' };
}

/** Tabs the current role can see, with live counts. */
export function useNavItems(): NavItem[] {
  const { perms, houseless } = useCurrentUser();
  const m = useModel();
  // Someone not yet added to a production house has nothing to open.
  const items: (NavItem | false)[] = [
    { tab: 'home', label: 'Dashboard', short: 'Home', icon: 'home' },
    !houseless && perms.viewStock && { tab: 'stock', label: 'Stock', short: 'Stock', icon: 'box', badge: { count: m.alerts.length, tone: 'danger' } },
    !houseless && perms.viewPlan && { tab: 'plan', label: 'Production', short: 'Produce', icon: 'calendar' },
    !houseless && perms.viewOrders && { tab: 'orders', label: 'Purchase Requests', short: 'Requests', icon: 'truck', badge: { count: m.suggestions.length, tone: 'gold' } },
    !houseless && perms.setup && { tab: 'setup', label: 'Setup', short: 'Setup', icon: 'sliders' },
    !houseless && perms.team && { tab: 'team', label: 'Team', short: 'Team', icon: 'users' },
  ];
  return items.filter((x): x is NavItem => !!x);
}

/** Tab links reset search and close sheets, like any other tab switch. */
export function onNavigate(tab: Tab) {
  useUI.getState().set({ query: '', sheetOpen: false, ...(tab === 'stock' ? { stockFilter: 'all' as const } : {}) });
}
