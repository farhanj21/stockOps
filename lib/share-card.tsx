import { ImageResponse } from 'next/og';
import { loadGoogleFont } from '@/lib/brand-image';

/** Size every link-preview card is rendered at (the 1.91:1 ratio WhatsApp, Slack, LinkedIn and X expect). */
export const SHARE_CARD_SIZE = { width: 1200, height: 630 };

const NAVY = '#0F2038';
const GOLD = '#BFA05A';
const CREAM = '#F6F4EF';
const ON_NAVY = '#B9C2D0';

export const TAGLINE = 'Production MRP & inventory control';
const DEFAULT_FOOTER = ['Stock counts', 'Recipes', 'Forecasts', 'Purchase requests'];

export interface ShareCard {
  /** Small gold label above the headline, e.g. "Sign in". */
  kicker?: string;
  headline: string;
  /** Items listed along the bottom, separated by gold dots. */
  footer?: string[];
}

/** The preview card shown when a link to the app is shared. */
export async function shareCard({ kicker, headline, footer = DEFAULT_FOOTER }: ShareCard) {
  const [serif, sans] = await Promise.all([
    loadGoogleFont('Marcellus', `SO StockOps ${headline}`),
    loadGoogleFont('Hanken Grotesk:wght@500', `${TAGLINE} ${(kicker ?? '').toUpperCase()} ${footer.join(' ')}`),
  ]);
  const fonts = [
    ...(serif ? [{ name: 'Marcellus', data: serif, style: 'normal' as const, weight: 400 as const }] : []),
    ...(sans ? [{ name: 'Hanken Grotesk', data: sans, style: 'normal' as const, weight: 500 as const }] : []),
  ];
  const serifFamily = serif ? 'Marcellus' : 'serif';
  // Long headlines step down so they stay within three lines.
  const headlineSize = headline.length > 48 ? 68 : 84;

  return new ImageResponse(
    (
      <div
        style={{
          width: '100%',
          height: '100%',
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'space-between',
          padding: '72px 80px',
          background: NAVY,
          color: CREAM,
          fontFamily: sans ? 'Hanken Grotesk' : 'sans-serif',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center' }}>
          <div
            style={{
              width: 88,
              height: 88,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              borderRadius: 22,
              border: `2px solid ${GOLD}`,
              color: GOLD,
              fontFamily: serifFamily,
              fontSize: 36,
              letterSpacing: 1,
            }}
          >
            SO
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', marginLeft: 24 }}>
            <div style={{ fontFamily: serifFamily, fontSize: 44, lineHeight: 1.1 }}>StockOps</div>
            <div style={{ fontSize: 24, color: ON_NAVY, marginTop: 4 }}>{TAGLINE}</div>
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', maxWidth: 960 }}>
          {kicker && (
            <div style={{ display: 'flex', fontSize: 26, color: GOLD, letterSpacing: 3, textTransform: 'uppercase', marginBottom: 18 }}>
              {kicker}
            </div>
          )}
          <div style={{ display: 'flex', fontFamily: serifFamily, fontSize: headlineSize, lineHeight: 1.12 }}>{headline}</div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column' }}>
          <div style={{ width: 96, height: 4, background: GOLD, marginBottom: 28 }} />
          <div style={{ display: 'flex', alignItems: 'center', fontSize: 28, color: ON_NAVY }}>
            {footer.map((item, i) => (
              <div key={item} style={{ display: 'flex', alignItems: 'center' }}>
                {i > 0 && <div style={{ width: 6, height: 6, borderRadius: 3, background: GOLD, margin: '0 20px' }} />}
                {item}
              </div>
            ))}
          </div>
        </div>
      </div>
    ),
    { ...SHARE_CARD_SIZE, fonts: fonts.length ? fonts : undefined },
  );
}
