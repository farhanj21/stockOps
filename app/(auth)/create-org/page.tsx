import type { Metadata } from 'next';
import { shareMetadata } from '@/lib/share-meta';
import { CreateOrgForm } from '@/components/auth/CreateOrgForm';

export const metadata: Metadata = {
  title: 'Create organization',
  ...shareMetadata({ title: 'Set up your plant on StockOps', description: 'Create your organization and track materials, recipes, batches and purchase requests in one place.', path: '/create-org' }),
};

export default function CreateOrgPage() {
  return <CreateOrgForm />;
}
