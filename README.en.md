# CF Muse Channel — WeChat and WeCom bridge for Muse

[简体中文](README.md)

CF Muse Channel connects Muse to WeChat and WeCom (WeChat Work) through Cloudflare Workers. In managed mode, the Worker receives text and media, queues tasks, and delivers replies. SQLite-backed Durable Objects maintain bot state and delivery records. You do not need a desktop process or a separate server for managed mode.

## Choose a mode

| Mode | When to use it | Guide |
| --- | --- | --- |
| Managed WeChat / WeCom bots | Send Muse tasks from chat and get replies in the same conversation. Manage multiple bots and accounts from the browser admin console. | [Managed channels](MANAGED_CHANNELS.md) |
| WebSocket relay | Keep an existing Python client and use the Worker to relay the Muse Noise connection. | [Integration guide](CHANNEL_INTEGRATION.md) |

## Start locally

Use Node.js 22+, Python 3.12+ and your own Muse account credentials.

```sh
npm ci
cp .dev.vars.example .dev.vars
python3 -m venv .venv
.venv/bin/python -m pip install -r client/requirements.txt
```

Follow the [credential setup steps](README.md#快速开始) before running `npm run dev`. The local Worker listens on `http://127.0.0.1:8787` by default. Never commit your `.dev.vars` file or share your Muse cookies or relay key.

## Deploy and verify

- [Cloudflare deployment and custom domains](README.md#部署独立-worker): use a Worker and domain you control.
- [Network approvals](APPROVALS.md): configure and audit approval rules if you need them. Automatic approval is off in the default configuration.
- [Regression tests](TESTING.md): run `npm run test:all` locally and `npm run build` for a Wrangler dry-run. Local tests do not prove real WeChat, WeCom or Muse connectivity.

Managed mode is designed for Cloudflare Free without external infrastructure. The primary gateway still maintains live connections, and actual usage depends on bots, traffic and the account's available quota.
