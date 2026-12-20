# Architecture

## System overview

```
┌─────────────────────────────────────────────────────────┐
│                    Application Stack                    │
├─────────────────────────────────────────────────────────┤
│                                                         │
│  Frontend (Next.js 16)                                  │
│  └─ Vercel → stock-market-seven-delta.app               │
│     - TypeScript, React 19                              │
│     - Tailwind CSS, Shadcn UI                           │
│     - Real-time WebSocket client                        │
│     - Cloudflare DNS-only records; www 308 to apex      │
│                                                         │
│  Backend (Python FastAPI)                               │
│  └─ AWS EC2 (eu-north-1, t3.micro)                      │
│     - Cloudflare Tunnel → Nginx → FastAPI               │
│     - api.stock-market-seven-delta.app                  │
│     - SSM secrets, GitHub OIDC deploy, CloudWatch       │
│     - WebSocket server for real-time data               │
│     - Finnhub WebSocket integration                     │
│                                                         │
│  Database (Supabase)                                    │
│  └─ PostgreSQL                                          │
│     - User authentication                               │
│     - Watchlists, Portfolios, Alerts                    │
│     - Row Level Security (RLS)                          │
│                                                         │
│  External APIs                                          │
│  ├─ Yahoo Finance API (stock data)                      │
│  └─ Finnhub API (real-time WebSocket)                   │
│                                                         │
└─────────────────────────────────────────────────────────┘
```

## Production topology

Cloudflare is authoritative DNS for `stock-market-seven-delta.app`. The frontend stays on Vercel. The API is published through a remotely managed Cloudflare Tunnel using native `cloudflared` on the existing EC2 instance.

```mermaid
flowchart TB
  clients[Browser and API clients]
  dns[Cloudflare authoritative DNS]
  vercel[Vercel]
  edge[Cloudflare edge TLS]
  subgraph ec2 [EC2 eu-north-1]
    tunnel[cloudflared]
    nginx[Nginx 127.0.0.1:80]
    api[FastAPI 127.0.0.1:8000]
  end
  supabase[Supabase PostgreSQL]
  finnhub[Finnhub]
  yahoo[Yahoo Finance]
  ssm[SSM Parameter Store]
  gha[GitHub Actions OIDC]
  cw[CloudWatch]

  clients --> dns
  dns -->|DNS-only apex and www| vercel
  dns -->|proxied api CNAME| edge
  vercel --> supabase
  vercel --> yahoo
  vercel -->|HTTPS and WSS| edge
  edge -->|encrypted tunnel| tunnel
  tunnel --> nginx
  nginx -->|REST and WebSocket| api
  api --> finnhub
  ssm -->|/stock-market/prod| api
  ssm -->|/stock-market/cloudflared| tunnel
  gha -->|SSM Run Command| api
  api --> cw
  nginx --> cw
```

| Hop | Detail |
|-----|--------|
| Apex / `www` | DNS-only records to Vercel. `www` returns **308** to `https://stock-market-seven-delta.app` |
| `api` | Proxied CNAME to the Cloudflare Tunnel |
| Edge TLS | Cloudflare certificates. SSL/TLS mode **Full**. **Always Use HTTPS** enabled |
| Tunnel | `cloudflared.service` connects out to Cloudflare and forwards to `http://127.0.0.1:80` |
| Nginx | Loopback only. REST `/` and WebSocket `/ws`. Client IP from `CF-Connecting-IP` |
| FastAPI | `127.0.0.1:8000` |
| SSH | Automatic public IPv4. Elastic IP released. Inbound **22** open. API hostname is not used for SSH |
| Origin ports | Inbound **80** and **443** closed |

## Request flows

### Authentication and user data

```
Browser
  → Next.js middleware (JWT session / Bearer token)
  → Next.js API routes (/api/portfolios, /api/watchlists, /api/alerts)
  → Supabase client (server-side)
  → PostgreSQL with RLS (auth.uid() = user_id)
```

- **Supabase Auth** issues JWT access tokens (email/password + Google OAuth).
- **Protected pages** (`/dashboard`, `/portfolio`, `/watchlist`, `/assistant`) require a valid session.
- **Protected API routes** validate the user via `supabase.auth.getUser()` before querying data.
- **RLS policies** enforce per-user isolation at the database layer on 7 tables: `profiles`, `watchlists`, `watchlist_items`, `portfolios`, `holdings`, `alerts`, `user_preferences`.

### Real-time market data

```
Browser
  → WSS api.stock-market-seven-delta.app/ws
  → Cloudflare edge
  → Cloudflare Tunnel
  → Nginx 127.0.0.1:80
  → FastAPI WebSocket handler
  → Finnhub WebSocket (single upstream connection)
  → Fan-out price updates to subscribed clients
```

- Subscriptions are **symbol-based**, not user-based.
- The FastAPI `/ws` endpoint is **not JWT-gated**; it streams public market ticks.
- Yahoo Finance data (quotes, news, candles) is fetched via **Next.js API routes** — no Finnhub key required for historical/static data.

### AI assistant

```
Browser (authenticated)
  → POST /api/ai/chat (Next.js — session required)
  → POST https://api.stock-market-seven-delta.app/ai/chat
  → Cloudflare edge → Tunnel → Nginx → FastAPI (IP rate-limited)
  → Gemini API
```

The frontend proxy does not forward JWT to FastAPI; AI chat on the backend is protected by per-IP rate limiting and input/output moderation. Nginx sets `X-Forwarded-For` from `CF-Connecting-IP`, and FastAPI uses that address as the client IP.

## Trust boundaries

| Layer | Auth mechanism | User data |
|-------|----------------|-----------|
| Next.js pages | Supabase session (cookies) | Yes |
| Next.js `/api/portfolios`, `/api/watchlists`, `/api/alerts` | JWT validation | Yes |
| FastAPI `/ws` | None (public market stream) | No |
| FastAPI `/ai/chat` | IP rate limit | No user DB access |
| FastAPI `/health`, `/metrics` | None | No |

## Deployment topology

| Component | Host | CI/CD |
|-----------|------|-------|
| DNS | Cloudflare | Manual zone records |
| Frontend | Vercel | Vercel Git integration |
| API ingress | Cloudflare Tunnel + edge TLS | Cloudflare dashboard + instance `cloudflared` |
| Backend | AWS EC2 `t3.micro` (Amazon Linux 2023, 20 GB gp3) + loopback Nginx + FastAPI | GitHub Actions → OIDC → SSM Run Command |
| Database | Supabase (managed PostgreSQL) | Manual migrations |
| Secrets (prod backend) | AWS SSM `/stock-market/prod/*` | Fetched at boot/deploy |
| Tunnel token | AWS SSM `/stock-market/cloudflared/*` | Fetched at boot by `cloudflared-env.service` |
| Monitoring | CloudWatch metrics, Nginx logs, SNS alarms | Unchanged by the tunnel migration |

GitHub Actions still resets the backend checkout, refreshes application env, restarts `stock-market`, and checks `http://127.0.0.1:8000/health`. It does not restart `cloudflared`.

## Monorepo layout

This repository is a **single monorepo** with two deployable surfaces:

- `frontend/` — portfolio app (Vercel)
- `backend/` — real-time API + ops dashboard (EC2)

They share production domain family (`stock-market-seven-delta.app` / `api.stock-market-seven-delta.app`) but deploy independently.

## Security

- Row Level Security (RLS) on all user-data Postgres tables
- Secrets in environment variables (SSM Parameter Store in production)
- Tunnel token stored on a separate SSM path and written only to a root-owned env file
- Protected Next.js API routes with Supabase session validation
- Public HTTPS and WSS terminate at Cloudflare; origin listeners stay on loopback
- Nginx overwrites forwarded client IP headers with `CF-Connecting-IP`
- GitHub Actions OIDC — no long-lived AWS keys in CI
- Inbound **80** and **443** closed on the instance; SSH on **22** retained via the instance public IPv4
- IMDSv2 required on the EC2 instance

## Related docs

- [Getting Started](GETTING_STARTED.md)
- [Performance & Load Testing](PERFORMANCE.md)
- [Backend Deploy Guide](../backend/deploy/README.md)
- [Environment Variables](../ENVIRONMENT_VARIABLES.md)
