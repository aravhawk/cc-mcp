import { randomBytes } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { escapeHtml, sendHtml } from '../http/util.js';

const BASE_HEADERS = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY' };

export function sendAuthError(res: ServerResponse, message: string): void {
  sendHtml(
    res,
    400,
    `<!doctype html><meta charset="utf-8"><title>cc-mcp</title><body style="font-family:system-ui;max-width:32rem;margin:4rem auto"><h1>Authorization failed</h1><p>${escapeHtml(message)}</p></body>`,
    { ...BASE_HEADERS, 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'" },
  );
}

/** The page shown while the operator approves a client from the host with "cc-mcp pair". */
export function sendPairingPage(res: ServerResponse, page: { clientName: string; redirectHost: string; code: string; requestId: string }): void {
  const nonce = randomBytes(16).toString('base64');
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Pair with cc-mcp</title>
<style>body{font-family:system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem;line-height:1.5}code{background:#eee;padding:.15rem .4rem;border-radius:4px}.code{font-size:2rem;letter-spacing:.2rem;font-family:ui-monospace,monospace;margin:1rem 0}.muted{color:#666}</style></head>
<body><h1>Approve "${escapeHtml(page.clientName)}"?</h1>
<p>This client (redirecting to <strong>${escapeHtml(page.redirectHost)}</strong>) wants access to your cc-mcp server.</p>
<p>On the machine running cc-mcp, run:</p>
<div class="code">${escapeHtml(page.code)}</div>
<p><code>cc-mcp pair ${escapeHtml(page.code)}</code></p>
<p class="muted" id="s">Waiting for approval (expires in 10 minutes)…</p>
<noscript><p>This page needs JavaScript to finish the connection automatically.</p></noscript>
<script nonce="${nonce}">
const id=${JSON.stringify(page.requestId)};const el=document.getElementById('s');
async function poll(){try{const r=await fetch('/authorize/status?id='+id,{cache:'no-store'});const j=await r.json();
if(j.redirect){el.textContent='Approved. Redirecting…';location.assign(j.redirect);return}
if(j.status==='expired'){el.textContent='This request expired. Start again from your client.';return}
if(j.status==='done'){el.textContent='Done. You can close this tab.';return}}catch(e){}setTimeout(poll,2000)}poll();
</script></body></html>`;
  sendHtml(res, 200, html, {
    ...BASE_HEADERS,
    'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
  });
}
