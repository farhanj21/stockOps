'use client';

import { toast } from '@/lib/ui';

export interface ShareInput {
  title?: string;
  text?: string;
  /** Absolute, or a path on this site (e.g. "/signin"). Link previews come from that page's opengraph-image. */
  url?: string;
}

/** Absolute URL for a path on this site, as the viewer sees it. */
export const absoluteUrl = (path: string) => new URL(path, window.location.origin).toString();

/**
 * Opens the device share sheet (WhatsApp, Mail, Slack…) where there is one, otherwise copies to the clipboard.
 * Resolves to how it ended so callers can word their follow-up; the toast is already shown.
 */
export async function share({ title, text, url }: ShareInput): Promise<'shared' | 'copied' | 'cancelled' | 'failed'> {
  const data = { title, text, url: url ? absoluteUrl(url) : undefined };
  if (typeof navigator.share === 'function' && (!navigator.canShare || navigator.canShare(data))) {
    try {
      await navigator.share(data);
      return 'shared';
    } catch (e) {
      // Closing the sheet isn't an error worth reporting; anything else falls through to copying.
      if (e instanceof DOMException && e.name === 'AbortError') return 'cancelled';
    }
  }
  const plain = [text, data.url].filter(Boolean).join('\n');
  try {
    await navigator.clipboard.writeText(plain);
    toast(data.url && !text ? 'Link copied.' : 'Copied — paste it wherever you like.');
    return 'copied';
  } catch {
    toast("Couldn't share or copy — select the text instead.");
    return 'failed';
  }
}
