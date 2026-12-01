import type { Metadata } from 'next';
import { shareMetadata } from '@/lib/share-meta';
import { SignInForm } from '@/components/auth/SignInForm';

export const metadata: Metadata = {
  title: 'Sign in',
  ...shareMetadata({ title: 'Sign in to StockOps', description: 'Sign in to your StockOps workspace.', path: '/signin' }),
};

export default function SignInPage() {
  return <SignInForm />;
}
