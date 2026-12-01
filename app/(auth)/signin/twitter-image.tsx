import { SHARE_CARD_SIZE, shareCard } from '@/lib/share-card';

export const alt = 'Sign in to StockOps';
export const size = SHARE_CARD_SIZE;
export const contentType = 'image/png';

/** X / Twitter card for a shared sign-in link, e.g. one sent to a new teammate. */
export default function Image() {
  return shareCard({ kicker: 'Sign in', headline: 'Pick up where your team left off.' });
}
