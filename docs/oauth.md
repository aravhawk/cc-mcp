# OAuth 2.1 and pairing

Bearer tokens are the simple path and always work. OAuth exists for MCP clients whose "add connector" flow insists on discovering an authorization server. It is **off by default**: set `CC_MCP_OAUTH=true` and `CC_MCP_PUBLIC_URL` to enable it.

## What is implemented

- Authorization server metadata (RFC 8414) at `/.well-known/oauth-authorization-server` and protected resource metadata (RFC 9728) at `/.well-known/oauth-protected-resource`. Unauthenticated `/mcp` requests answer `401` with a `WWW-Authenticate` header pointing at the resource metadata.
- Dynamic client registration (RFC 7591) at `/register`: up to 5 redirect URIs per client, https only (http for localhost), no fragments, at most 50 clients, 10 registrations per hour per IP.
- Authorization code flow with PKCE, `S256` only, plus `resource` validation and the `iss` response parameter (RFC 9207).
- `/token` for `authorization_code` and `refresh_token`. Public clients (`none`) and `client_secret_post` / `client_secret_basic` clients. Access tokens last one hour, refresh tokens 30 days and rotate on every use. Replaying an authorization code or a used refresh token revokes everything issued from that grant.
- `/revoke` (RFC 7009).

Failed client authentication and bad grants feed the same per-IP lockout as bearer tokens.

## Pairing-code approval

There is no login page: consent is given on the machine that runs cc-mcp.

1. The client sends the user's browser to `/authorize`. cc-mcp shows a page with the client's name, where it will redirect, and a pairing code such as `K7QF-9XMD`.
2. On the Pi, run:
   ```sh
   cc-mcp pair                 # list pending requests
   cc-mcp pair K7QF-9XMD       # shows the client and redirect URI, asks to confirm
   cc-mcp pair K7QF-9XMD --deny
   ```
   Non-interactive use needs `--yes`.
3. The browser page notices the approval within a couple of seconds and redirects back to the client with a single-use code (valid 60 seconds).
4. The client exchanges the code at `/token` and calls `/mcp` with the access token.

Pairing requests expire after 10 minutes, and at most 20 can be pending. Because approval requires a shell on the host, an attacker who merely finds your URL can register clients and start requests but can never complete one. The thing to watch is social engineering: only approve a code you just saw appear on a page you opened yourself, and read the client name and redirect URI in the prompt.

OAuth tokens appear in the audit log as `oauth:<client name>:<id suffix>` and, like bearer tokens, own the tasks they create.
