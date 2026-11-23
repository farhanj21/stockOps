import type { Metadata } from 'next';
import { Orders } from '@/components/screens/Orders';
import { RequirePerm } from '@/components/screens/RequirePerm';

export const metadata: Metadata = { title: 'Purchase Requests' };

export default function OrdersPage() {
  return (
    <RequirePerm perm="viewOrders">
      <Orders />
    </RequirePerm>
  );
}
