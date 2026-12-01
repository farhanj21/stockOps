import { SHARE_CARD_SIZE, shareCard } from '@/lib/share-card';

export const alt = 'Set up your plant on StockOps';
export const size = SHARE_CARD_SIZE;
export const contentType = 'image/png';

/** X / Twitter card for a shared sign-up link. */
export default function Image() {
  return shareCard({
    kicker: 'Get started',
    headline: 'Set up your plant in minutes.',
    footer: ['Materials & recipes', 'Import from Excel', 'Team roles'],
  });
}
