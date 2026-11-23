import type { Metadata } from 'next';
import { RequirePerm } from '@/components/screens/RequirePerm';
import { Stock } from '@/components/screens/Stock';

export const metadata: Metadata = { title: 'Stock' };

export default function StockPage() {
  return (
    <RequirePerm perm="viewStock">
      <Stock />
    </RequirePerm>
  );
}
