# Deploying on a Raspberry Pi 5 with Cloudflare Tunnel

Target: Raspberry Pi OS (64-bit / arm64), Node 22, a systemd **user** service, and a Cloudflare Tunnel that publishes `https://cc.example.com` without opening any inbound port. Cloudflare Access is not required; cc-mcp authenticates every request itself.

## 1. Prerequisites

```sh
# Node 22 (NodeSource shown; any method works)
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs git

# Claude Code, installed for your user so global npm packages do not need sudo
mkdir -p ~/.npm-global && npm config set prefix ~/.npm-global
echo 'export PATH=~/.npm-global/bin:$PATH' >> ~/.profile && . ~/.profile
npm install -g @anthropic-ai/claude-code
```

Authenticate Claude Code with your subscription. Either way works:

```sh
claude login                 # interactive; stores credentials under ~/.claude
# or, for a headless box: on a machine with a browser run "claude setup-token",
# copy the long-lived token, and set CLAUDE_CODE_OAUTH_TOKEN in ~/.config/cc-mcp/env
```

## 2. Install cc-mcp

```sh
git clone https://github.com/aravhawk/cc-mcp && cd cc-mcp
npm ci && npm run build && npm link     # provides the cc-mcp command
cc-mcp doctor
```

cc-mcp is not on npm yet, so install from source. Run `git pull && npm ci && npm run build` to update.

`doctor` should show ✔ lines plus warnings you understand (no tokens yet, no public URL until the next step). `cc-mcp doctor --live` also sends one prompt through Claude Code to prove the whole path works.

## 3. Configure

```sh
mkdir -p ~/.config/cc-mcp
cp deploy/cc-mcp.env.example ~/.config/cc-mcp/env && chmod 600 ~/.config/cc-mcp/env
$EDITOR ~/.config/cc-mcp/env        # set CC_MCP_PUBLIC_URL to your hostname
```

> **Set `CC_MCP_TRUST_PROXY=true`. This is not optional behind a tunnel.** cloudflared connects from loopback, so without it every visitor on the internet shares the address 127.0.0.1. Five failed guesses from anyone then lock out your own client, and per-IP rate limits become one global limit. `cc-mcp doctor` and the server log both warn when they detect a tunnel without it.

The three network settings that matter:

- `CC_MCP_HOST=127.0.0.1` (the default): cloudflared connects over loopback; nothing on your LAN can reach the server.
- `CC_MCP_PUBLIC_URL=https://cc.example.com`: puts the tunnel hostname in the allowed Host list. Without it, requests through the tunnel get 421.
- `CC_MCP_TRUST_PROXY=true`: use `CF-Connecting-IP` for rate limiting and lockout. The header is only believed when the TCP peer is loopback, so it cannot be spoofed from the network.

## 4. Create a token

```sh
cc-mcp token create --label hark --expires 90d
```

Copy it somewhere safe; it is displayed once and only its hash is stored. Rotate later with `cc-mcp token rotate hark --grace 1h` (new token printed, the old one keeps working for an hour while you update the client).

## 5. Run as a systemd user service

```sh
mkdir -p ~/.config/systemd/user
cp deploy/cc-mcp.service ~/.config/systemd/user/
# edit ExecStart if "command -v cc-mcp" prints a different path
systemctl --user daemon-reload
systemctl --user enable --now cc-mcp
loginctl enable-linger "$USER"             # start at boot, survive logout
journalctl --user -u cc-mcp -f
```

The unit sets `KillMode=process` deliberately. Each task runs in a detached runner so it survives a restart of the server; the default `control-group` mode would kill those runners whenever you restart the service. After a restart the server re-adopts live runners, and a task whose runner died with a reboot is marked `failed` (`runner_lost`) and can be resumed with `send_message`.

## 6. Publish with cloudflared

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

Notes:

- The ingress rule points at `http://127.0.0.1:8787`. Never point it at a LAN address.
- Cloudflare drops idle origin requests after about 100 seconds, which is why `wait_task` and `ask` cap blocking at 90 (`CC_MCP_MAX_WAIT_SECONDS`). Clients simply call `wait_task` again.
- Optional extra layer: a Cloudflare rate-limiting rule on `/mcp` and `/token`, and a WAF rule that only allows your client's egress addresses if it has stable ones. cc-mcp's own limiter does not depend on them.

## 7. Connect the client

For Hark (or any remote MCP client with a URL and custom headers):

| Field | Value |
| --- | --- |
| Transport | Streamable HTTP |
| URL | `https://cc.example.com/mcp` |
| Header | `Authorization: Bearer <token>` |

If the client only supports OAuth connectors, enable it as described in [oauth.md](oauth.md).

## 8. Day-two operations

| Task | Command |
| --- | --- |
| Is it healthy? | `cc-mcp doctor`, `curl localhost:8787/healthz` |
| Who did what? | `jq . ~/cc-mcp/data/audit.log` (auth failures, lockouts, task starts and cancels, token changes) |
| Revoke a client | `cc-mcp token revoke hark` |
| Update | `git pull && npm ci && npm run build && systemctl --user restart cc-mcp` (running tasks keep going) |
| Free disk | Old task directories under `~/cc-mcp/data/tasks` and `~/cc-mcp/research` can be deleted when you no longer need them. |

On a Pi 5, keep `CC_MCP_MAX_CONCURRENT` at 2 or lower unless you have measured memory: each Claude Code process is a Node program that can use several hundred megabytes while it works.
