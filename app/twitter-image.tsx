import { SHARE_CARD_SIZE, shareCard } from '@/lib/share-card';

export const alt = 'StockOps — Production MRP & inventory control';
export const size = SHARE_CARD_SIZE;
export const contentType = 'image/png';

/** X / Twitter card for the app (WhatsApp, Slack, LinkedIn, X…). */
export default function Image() {
  return shareCard({ headline: 'Every batch, every bag, accounted for.' });
}
