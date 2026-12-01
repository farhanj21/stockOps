import type { Metadata } from 'next';

export const SITE_NAME = 'StockOps';
export const SITE_DESCRIPTION = 'Production MRP & inventory control — stock counts, recipes, forecasts and purchase requests.';

/**
 * Open Graph + Twitter tags for a page. A page's `openGraph` replaces the layout's rather than merging,
 * so every page that sets its own share text goes through here to keep the shared fields.
 * The images come from the nearest opengraph-image / twitter-image file.
 */
export function shareMetadata({ title, description = SITE_DESCRIPTION, path }: { title: string; description?: string; path: string }): Metadata {
  return {
    alternates: { canonical: path },
    openGraph: { type: 'website', siteName: SITE_NAME, locale: 'en_US', title, description, url: path },
    twitter: { card: 'summary_large_image', title, description },
  };
}
