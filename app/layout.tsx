import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { Hanken_Grotesk, Marcellus } from 'next/font/google';
import { Providers } from '@/components/Providers';
import { BOOT_SCRIPT } from '@/lib/boot';
import { SITE_DESCRIPTION, SITE_NAME, shareMetadata } from '@/lib/share-meta';
import { siteUrl } from '@/lib/site-url';
import './globals.css';
import '@/styles/shell.css';
import '@/styles/auth.css';
import '@/styles/screens.css';
import '@/styles/sheet.css';
import '@/styles/motion.css';

const sans = Hanken_Grotesk({
  variable: '--font-sans',
  subsets: ['latin'],
  weight: ['400', '500', '600', '700'],
});

const serif = Marcellus({
  variable: '--font-serif',
  subsets: ['latin'],
  weight: '400',
});

export const metadata: Metadata = {
  metadataBase: new URL(siteUrl()),
  title: { default: SITE_NAME, template: `%s · ${SITE_NAME}` },
  description: SITE_DESCRIPTION,
  applicationName: SITE_NAME,
  appleWebApp: { capable: true, title: 'StockOps', statusBarStyle: 'black-translucent' },
  formatDetection: { telephone: false },
  // Link previews. Images come from app/opengraph-image.tsx and app/twitter-image.tsx.
  ...shareMetadata({ title: 'StockOps — Production MRP & inventory control', path: '/' }),
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  themeColor: '#0F2038',
};

export default function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  return (
    // The head script sets data-theme / data-sidebar on <html> before React loads, hence suppressHydrationWarning.
    <html lang="en" className={`${sans.variable} ${serif.variable}`} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: BOOT_SCRIPT }} />
      </head>
      <body>
        {children}
        <Providers />
      </body>
    </html>
  );
}
