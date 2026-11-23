import type { Metadata } from 'next';
import { Plan } from '@/components/screens/Plan';
import { RequirePerm } from '@/components/screens/RequirePerm';

export const metadata: Metadata = { title: 'Production plan' };

export default function PlanPage() {
  return (
    <RequirePerm perm="viewPlan">
      <Plan />
    </RequirePerm>
  );
}
