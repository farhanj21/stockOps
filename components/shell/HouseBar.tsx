'use client';

import { useState } from 'react';
import { useCurrentUser, useHouses } from '@/lib/hooks';
import { useStore } from '@/lib/store';
import { toast, useUI } from '@/lib/ui';

/**
 * Which production house is on screen. Everything in the app (stock, recipes, requests, plans,
 * batches) belongs to this one house; people with more than one can switch here.
 */
export function HouseBar() {
  const { houses, current, enabled } = useHouses();
  const switchHouse = useStore((s) => s.switchHouse);
  const [busy, setBusy] = useState(false);
  if (!enabled || !current) return null;

  async function pick(id: string) {
    if (busy || id === current?.id) return;
    setBusy(true);
    const name = await switchHouse(id);
    setBusy(false);
    if (!name) return;
    // Choices made for the house just left (products, request lines, open sheets) don't apply to this one.
    useUI.getState().set({ query: '', sheetOpen: false, poExcluded: {}, poPacks: {}, poExtra: [], planProduct: '', setupProduct: '', runId: null, batchProduct: null });
    toast(`Now working in ${name}.`);
  }

  return (
    <div className="house-bar">
      <label htmlFor="house-switch" className="eyebrow">
        Production house
      </label>
      {houses.length > 1 ? (
        <select id="house-switch" className="input" value={current.id} disabled={busy} onChange={(e) => void pick(e.target.value)}>
          {houses.map((h) => (
            <option key={h.id} value={h.id}>
              {h.name}
            </option>
          ))}
        </select>
      ) : (
        <span id="house-switch" className="pill neutral">
          {current.name}
        </span>
      )}
    </div>
  );
}

/** Shown instead of every screen to someone an Admin hasn't added to a production house yet. */
export function NoHouse() {
  const { org } = useCurrentUser();
  return (
    <div className="empty" style={{ padding: '28px 20px' }}>
      <div className="empty-t">You haven&apos;t been added to a production house yet</div>
      <div className="empty-s">{org?.name ?? 'Your organization'} works in separate production houses. Ask an Admin to add you to yours, then reopen the app.</div>
    </div>
  );
}
