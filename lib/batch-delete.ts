'use client';

import { deleteBatch } from '@/app/actions';
import { plural, qu } from './format';
import { useStore } from './store';
import type { Batch } from './types';
import { confirmDialog } from './ui';

/**
 * Admin deletes a batch: confirm, delete, then show a note listing every material that went back
 * into in-hand stock. Resolves true once the batch is gone.
 */
export async function deleteBatchWithNote(b: Pick<Batch, 'id' | 'batchNo'>): Promise<boolean> {
  const ok = await confirmDialog({
    title: `Delete batch ${b.batchNo}?`,
    body: "The batch record is removed from batches and reports, and the materials it used go back into in-hand stock. This can't be undone.",
    confirmLabel: 'Delete batch',
    danger: true,
  });
  if (!ok) return false;
  const res = await useStore.getState().send(() => deleteBatch(b.id));
  if (!res) return false;
  await confirmDialog(
    res.returned.length
      ? {
          title: `Batch ${res.batchNo} deleted`,
          body: `${plural(res.returned.length, 'material')} returned to in-hand stock. Each one is recorded in the stock history against batch ${res.batchNo}.`,
          lines: res.returned.map((r) => [r.name, `+${qu(r.qty, r.unit)}`]),
          info: true,
        }
      : {
          title: `Batch ${res.batchNo} deleted`,
          body: 'This batch had no stock deduction on record (it was logged before deductions were tracked, or its number was changed back then), so in-hand stock was not changed. Adjust stock by hand if needed.',
          info: true,
        },
  );
  return true;
}
