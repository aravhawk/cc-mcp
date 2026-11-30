const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

export type ParsedUrl = { ok: true; url: string } | { ok: false; reason: string };

/**
 * Turns what a person types for a public address into an origin: "cc.example.com" becomes https://cc.example.com,
 * paths and trailing slashes are dropped. Plain http is only for this machine, because a public hostname should be
 * served over TLS (Cloudflare Tunnel does that for you).
 */
export function parsePublicUrl(input: string): ParsedUrl {
  const text = input.trim();
  if (!text) return { ok: false, reason: 'enter a hostname such as cc.example.com' };
  if (/\s/.test(text)) return { ok: false, reason: 'a URL cannot contain spaces' };

  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text);
  const bareHost = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(text);
  let url: URL;
  try {
    url = new URL(hasScheme ? text : `${bareHost ? 'http' : 'https'}://${text}`);
  } catch {
    return { ok: false, reason: `"${text}" is not a valid hostname or URL` };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return { ok: false, reason: `use https://${url.host || text}, not ${url.protocol}//` };
  if (url.username || url.password) return { ok: false, reason: 'remove the username and password from the URL' };
  if (!url.hostname) return { ok: false, reason: 'the URL has no hostname' };
  if (url.protocol === 'http:' && !LOOPBACK.has(url.hostname)) {
    return { ok: false, reason: `use https://${url.host} (plain http is only accepted for localhost; the tunnel provides TLS)` };
  }
  return { ok: true, url: url.origin };
}
