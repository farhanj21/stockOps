import type { MetadataRoute } from 'next';

/**
 * Everything behind sign-in is private, so search engines only get the public sign-in pages.
 * Link-preview images stay fetchable: X's card crawler obeys robots.txt.
 */
export default function robots(): MetadataRoute.Robots {
  return {
    rules: { userAgent: '*', allow: ['/signin', '/create-org', '/opengraph-image', '/twitter-image'], disallow: '/' },
  };
}
