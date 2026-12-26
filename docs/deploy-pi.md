# Deploying on a Raspberry Pi 5 with Cloudflare Tunnel

Target: Raspberry Pi OS (64-bit), Node 26, a systemd user service, and a Cloudflare Tunnel that publishes `https://cc.example.com` without opening an inbound port. Cloudflare Access is optional; cc-mcp authenticates every request itself.

## 1. Prerequisites

```sh
curl -fsSL https://deb.nodesource.com/setup_26.x | sudo -E bash - && sudo apt-get install -y nodejs git

mkdir -p ~/.npm-global && npm config set prefix ~/.npm-global
echo 'export PATH=~/.npm-global/bin:$PATH' >> ~/.profile && . ~/.profile
npm install -g @anthropic-ai/claude-code
claude auth login   # or, on a headless box: claude setup-token elsewhere, then put
                    # CLAUDE_CODE_OAUTH_TOKEN=... in ~/.config/cc-mcp/env
```

## 2. Install and run setup

```sh
npm i -g @aravhawk/cc-mcp
# or from source: npm i -g pnpm@11.29.0, then
#   git clone https://github.com/aravhawk/cc-mcp.git && cd cc-mcp
#   pnpm install --frozen-lockfile && pnpm build && pnpm add -g .
#   (run "pnpm setup" first if pnpm says its global bin directory is not in PATH)
cc-mcp setup --public-url https://cc.example.com
```

Setup checks Claude Code, writes `~/.config/cc-mcp/env`, creates a token, installs and starts the service, and runs `cc-mcp doctor`. If `loginctl enable-linger` needs privileges it prints the one `sudo` command to run; without linger the service stops when you log out.

> **`CC_MCP_TRUST_PROXY=true` is not optional behind a tunnel.** cloudflared connects from loopback, so without it every visitor shares the address 127.0.0.1. Five failed guesses from anyone then lock out your own client, and per-IP rate limits collapse into one global limit. Setup writes it when you pass `--public-url`. `cc-mcp doctor` and the server log warn when they see a tunnel without it.

The three network settings that matter, all in the env file:

- `CC_MCP_HOST=127.0.0.1` (default): cloudflared connects over loopback and nothing on your LAN can reach the server.
- `CC_MCP_PUBLIC_URL`: puts the tunnel hostname in the allowed Host list. Without it, tunnel requests get 421.
- `CC_MCP_TRUST_PROXY=true`: use `CF-Connecting-IP` for rate limiting and lockout. It is only believed when the TCP peer is loopback, so it cannot be spoofed from the network.

## 3. Publish with cloudflared

```sh
# arm64 package from https://github.com/cloudflare/cloudflared/releases
sudo dpkg -i cloudflared-linux-arm64.deb
cloudflared tunnel login
cloudflared tunnel create cc-mcp
cloudflared tunnel route dns cc-mcp cc.example.com
```

Use [deploy/cloudflared-config.yml](../deploy/cloudflared-config.yml) as `~/.cloudflared/config.yml` (fill in the tunnel UUID), then:

```sh
sudo cloudflared --config ~/.cloudflared/config.yml service install
sudo systemctl enable --now cloudflared
curl -s https://cc.example.com/healthz     # {"status":"ok"}
```

- The ingress rule points at `http://127.0.0.1:<port>`, the port `cc-mcp setup` chose (8787 by default; `cc-mcp doctor` shows it under "bind address"). Never point it at a LAN address.
- Cloudflare drops idle origin requests after about 100 seconds, which is why `wait_task` and `ask` block for at most 90 (`CC_MCP_MAX_WAIT_SECONDS`). Clients call `wait_task` again.
- Optional: a Cloudflare rate-limiting rule on `/mcp` and `/token`. cc-mcp's own limiter does not depend on it.

## 4. Connect the client

| Field | Value |
| --- | --- |
| Transport | Streamable HTTP |
| URL | `https://cc.example.com/mcp` |
| Header | `Authorization: Bearer <token>` |

A client that only supports OAuth connectors needs [OAuth](oauth.md) enabled.

## 5. Day two

| Task | Command |
| --- | --- |
| Is it healthy? | `cc-mcp doctor`, `cc-mcp service status` |
| Logs | `cc-mcp service logs -f` |
| Who did what? | `jq . ~/cc-mcp/data/audit.log` (auth failures, lockouts, task starts, token and update events) |
| Add or revoke a client | `cc-mcp token create --label laptop`, `cc-mcp token revoke hark`, `cc-mcp token rotate hark --grace 1h` |
| Update | Automatic. See [updates](updates.md). |
| Free disk | Delete old task directories under `~/cc-mcp/data/tasks` and `~/cc-mcp/research`. |

Keep `CC_MCP_MAX_CONCURRENT` at 2 or lower on a Pi 5 unless you have measured memory: each Claude Code process can use several hundred megabytes while it works. More on the service itself in [service.md](service.md).
