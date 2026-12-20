# AWS EC2 Deployment (Production)

Backend runs on **EC2** (`t3.micro`, `eu-north-1`) and is published through a **Cloudflare Tunnel**. Cloudflare terminates public TLS. Nginx and FastAPI listen only on loopback. Full stack is live: SSM secrets, GitHub OIDC CI/CD, CloudWatch metrics/logs/alarms.

## Current infrastructure (live)

| Layer | Implementation |
|-------|----------------|
| DNS | Cloudflare is authoritative for `stock-market-seven-delta.app` |
| Frontend | Vercel; apex and `www` are DNS-only. `www` returns a **308** redirect to the apex |
| Compute | EC2 Amazon Linux 2023, `t3.micro`, 20 GB gp3 root volume, automatic public IPv4 for SSH. Elastic IP released. Live instance currently has no swap; [`bootstrap.sh`](bootstrap.sh) still creates 2 GB swap on a fresh provision |
| Public API | Proxied Cloudflare CNAME for `api` pointing at a remotely managed tunnel |
| TLS | Cloudflare edge certificates. Zone SSL/TLS mode **Full**. **Always Use HTTPS** enabled |
| Tunnel | Native `cloudflared` systemd service (no Docker). Origin `http://127.0.0.1:80` |
| Proxy | Nginx listens exclusively on `127.0.0.1:80` (`api-localhost.conf`) |
| App service | `stock-market.service` — `python -u -m uvicorn main:app --host 127.0.0.1 --port 8000 --workers 1 --no-access-log`, `Restart=always` |
| App secrets | SSM Parameter Store `/stock-market/prod/*` → `fetch-env.sh` → `backend/.env` (via `stock-market-env.service`) |
| Tunnel token | SSM Parameter Store `/stock-market/cloudflared/TUNNEL_TOKEN` → root-owned helper → `/etc/cloudflared/tunnel.env` |
| Deploy | GitHub Actions → OIDC → SSM Run Command (no AWS keys in GitHub). Workflow unchanged by the tunnel migration |
| IAM | EC2 role `stock-market-ec2-role`: `AmazonSSMManagedInstanceCore`, `CloudWatchAgentServerPolicy`, inline `read-params` for `/stock-market/prod/*` and `/stock-market/cloudflared/*`. GitHub role `github-actions-deploy-role`: OIDC trust on `master`, inline `deployment-permissions` |
| Monitoring | CloudWatch agent → `StockMarket/Backend` metrics + `/stock-market/nginx` logs; SNS alarms (email confirmed) |
| Security | Inbound **80** and **443** closed. Inbound **22** retained from IPv4. IMDSv2 required. Nginx and FastAPI bound to loopback. No secrets in git |

Deploy files in this directory: `bootstrap.sh`, `fetch-env.sh`, `nginx.conf`, `stock-market.service`, `stock-market-env.service`, `cloudflared.service`, `cloudflared-env.service`, `cloudwatch-agent.json`, `cloudwatch-alarms.sh`. Shell scripts use **LF line endings** (`.gitattributes`: `*.sh text eol=lf`).

## Connect to EC2

SSH uses the instance's current public IPv4. The `api` hostname resolves to Cloudflare and is not an SSH target. The Elastic IP has been released, so this address can change after a stop/start.

Look up the current address:

```bash
aws ec2 describe-instances \
  --region eu-north-1 \
  --instance-ids <EC2_INSTANCE_ID> \
  --query "Reservations[0].Instances[0].PublicIpAddress" \
  --output text
```

```bash
ssh -i ~/.ssh/stock-market-key.pem ec2-user@<PUBLIC_IP>
```

Region: `eu-north-1` · User: `ec2-user` (Amazon Linux). Port **22** remains open for SSH. SSM Session Manager also works while the instance is Online.

## Production URLs

| Service | URL |
|---------|-----|
| API | `https://api.stock-market-seven-delta.app` |
| WebSocket | `wss://api.stock-market-seven-delta.app/ws` |
| Health | `https://api.stock-market-seven-delta.app/health` |
| Frontend | `https://stock-market-seven-delta.app` (Vercel) |
| Frontend `www` | `https://www.stock-market-seven-delta.app` → 308 to the apex |

HTTP requests to the API hostname are redirected to HTTPS at the Cloudflare edge.

## Architecture

```mermaid
flowchart TB
  clients[Browser and API clients]
  dns[Cloudflare authoritative DNS]
  vercel[Vercel frontend]
  edge[Cloudflare edge TLS]
  subgraph ec2 [EC2 t3.micro]
    cloudflared[cloudflared]
    nginx[Nginx 127.0.0.1:80]
    api[FastAPI 127.0.0.1:8000]
  end
  finnhub[Finnhub]
  ssmProd["SSM /stock-market/prod/*"]
  ssmTunnel["SSM /stock-market/cloudflared/*"]
  gha[GitHub Actions OIDC]
  cw[CloudWatch]

  clients --> dns
  dns -->|DNS-only apex and www| vercel
  dns -->|proxied api CNAME| edge
  edge -->|encrypted tunnel| cloudflared
  cloudflared --> nginx
  nginx -->|REST and WebSocket| api
  api --> finnhub
  ssmProd --> api
  ssmTunnel --> cloudflared
  gha -->|SSM Run Command| api
  api --> cw
  nginx --> cw
```

Request path for REST and WebSocket:

1. Client connects to `https://api.stock-market-seven-delta.app` or `wss://api.stock-market-seven-delta.app/ws`.
2. Cloudflare terminates TLS and forwards the request through the tunnel.
3. `cloudflared` connects to Nginx on `127.0.0.1:80`.
4. Nginx proxies to FastAPI on `127.0.0.1:8000`. The `/ws` location upgrades the connection and keeps a long read timeout.

Nginx trusts `CF-Connecting-IP` from loopback (`real_ip_header`) and sets both `X-Real-IP` and `X-Forwarded-For` to that client address. FastAPI `_real_ip` uses the first `X-Forwarded-For` value for access logs and the AI chat rate limit, so a client-supplied forwarded header cannot override the Cloudflare visitor IP.

## Server requirements

- Amazon Linux 2023
- Python 3.11+
- **`t3.micro`** (current production)
- 20 GB gp3 root volume
- Swap: the live instance currently has none. [`bootstrap.sh`](bootstrap.sh) creates a 2 GB `/swapfile` on a fresh provision
- Public IPv4 for SSH. The Elastic IP is released; the automatic address can change after stop/start
- Security group: inbound **22** only. Ports **80**, **443**, and **8000** stay closed
- Instance metadata: IMDSv2 required (`HttpTokens=required`)
- Outbound internet access for Cloudflare Tunnel, SSM, package updates, and upstream APIs
- Cloudflare zone for the production domain, with a remotely managed tunnel

## DNS and Cloudflare

Cloudflare hosts the zone. Frontend records stay DNS-only so Vercel continues to serve the site and issue its own certificates:

| Name | Type | Proxy | Target |
|------|------|-------|--------|
| apex | A / AAAA as required by Vercel | DNS only | Vercel |
| `www` | CNAME | DNS only | Vercel DNS |
| `api` | CNAME | Proxied | Cloudflare Tunnel |

`www` is configured on Vercel to **308** redirect to `https://stock-market-seven-delta.app`.

On the Cloudflare zone:

- SSL/TLS encryption mode: **Full**
- **Always Use HTTPS**: on
- Tunnel public hostname: `api.stock-market-seven-delta.app` → `http://127.0.0.1:80`

Do not point `api` at the instance public IP. SSH uses that public IP directly.

## Initial setup (EC2)

### Option A — automated ([`bootstrap.sh`](bootstrap.sh))

Provisions packages, repo, venv, systemd, Nginx, `cloudflared`, and the CloudWatch agent in one run. Idempotent.

```bash
# On the instance, after first SSH in
git clone https://github.com/YOUR_USER/stock-market.git
cd stock-market/backend/deploy
chmod +x bootstrap.sh
REPO_URL=https://github.com/YOUR_USER/stock-market.git ./bootstrap.sh
```

Then finish the manual steps the script prints: create the application SSM parameters, store the tunnel token, attach the tunnel public hostname, and confirm DNS.

Bootstrap installs:

- Official Cloudflare `cloudflared` RPM
- Root-owned copy of `fetch-env.sh` at `/usr/local/sbin/fetch-cloudflared-env.sh` (mode `700`)
- `/etc/cloudflared` (mode `700`)
- `cloudflared-env.service` and `cloudflared.service`
- Nginx config at `/etc/nginx/conf.d/api-localhost.conf`

It does not install Certbot. Do not run `cloudflared service install`; that path writes the token into a unit file. The token is supplied through `EnvironmentFile=/etc/cloudflared/tunnel.env`.

### Option B — manual

```bash
# System packages
sudo dnf update -y
sudo dnf install python3.11 nginx git awscli-2 -y
curl -fsSL https://pkg.cloudflare.com/cloudflared.repo | sudo tee /etc/yum.repos.d/cloudflared.repo
sudo dnf install -y cloudflared

# App
cd ~
git clone https://github.com/YOUR_USER/stock-market.git
cd stock-market/backend
python3.11 -m venv venv
source venv/bin/activate
pip install -r requirements.txt

# Environment comes from AWS SSM Parameter Store.
# See "SSM Parameter Store environment" below.

# systemd (app)
chmod +x deploy/fetch-env.sh
sudo cp deploy/stock-market-env.service /etc/systemd/system/stock-market-env.service
sudo cp deploy/stock-market.service /etc/systemd/system/stock-market.service

# systemd (tunnel) — helper must be root-owned; the repo tree is writable by ec2-user
sudo install -d -m 700 -o root -g root /etc/cloudflared
sudo install -m 700 -o root -g root \
  deploy/fetch-env.sh /usr/local/sbin/fetch-cloudflared-env.sh
sudo cp deploy/cloudflared-env.service /etc/systemd/system/cloudflared-env.service
sudo cp deploy/cloudflared.service /etc/systemd/system/cloudflared.service

sudo systemctl daemon-reload
sudo systemctl enable --now stock-market-env
sudo systemctl enable --now stock-market
sudo systemctl enable --now cloudflared-env
sudo systemctl enable --now cloudflared

# nginx — loopback origin only
sudo cp deploy/nginx.conf /etc/nginx/conf.d/api-localhost.conf
sudo nginx -t && sudo systemctl enable --now nginx
```

Disable the default Amazon Linux Nginx server block if it still listens on port 80. Production Nginx serves only `127.0.0.1:80`.

## Nginx origin

[`nginx.conf`](nginx.conf) is installed as `/etc/nginx/conf.d/api-localhost.conf`. It contains a single server:

- `listen 127.0.0.1:80`
- `server_name api.stock-market-seven-delta.app`
- REST proxy to `127.0.0.1:8000`
- WebSocket proxy for `/ws` with upgrade headers and `proxy_read_timeout 86400`
- `CF-Connecting-IP` restored as the client address

There is no public `listen 80`, no `listen 443`, and no Certbot TLS block.

## Cloudflare Tunnel services

`cloudflared-env.service` runs as root, fetches `/stock-market/cloudflared/` with the root-owned helper, writes `/etc/cloudflared/tunnel.env` (mode `600`), and checks that `TUNNEL_TOKEN` is present and non-empty without printing the token.

`cloudflared.service` starts after Nginx and the env unit, reads `TUNNEL_TOKEN` from that env file, and runs:

```text
/usr/bin/cloudflared tunnel --no-autoupdate run
```

The remotely managed tunnel configuration lives in Cloudflare. The instance only needs the token.

Useful checks:

```bash
systemctl is-active nginx cloudflared stock-market
curl -fsS -H "Host: api.stock-market-seven-delta.app" http://127.0.0.1/health
curl -fsS https://api.stock-market-seven-delta.app/health
sudo journalctl -u cloudflared -f
```

## Deploy updates

### Primary — GitHub Actions (no SSH)

Push to `master` with changes under `backend/**` triggers [`.github/workflows/deploy-backend.yml`](../../.github/workflows/deploy-backend.yml).

Requires GitHub Actions variables: `AWS_DEPLOY_ROLE_ARN`, `AWS_REGION`, `EC2_INSTANCE_ID`. See [`iam/README.md`](iam/README.md).

You can also run the workflow manually via **Actions → Deploy Backend → Run workflow**.

The remote command: `git reset --hard origin/master`, refresh env from SSM, `pip install`, restart `stock-market`, health check.

The workflow is unchanged by the tunnel migration. It does **not** restart `cloudflared`, copy Nginx or tunnel unit files, or refresh `/usr/local/sbin/fetch-cloudflared-env.sh`. Apply those updates separately (see **Sync repo configs to EC2**).

### Manual — SSH fallback

```bash
ssh -i ~/.ssh/stock-market-key.pem ec2-user@<PUBLIC_IP>

cd ~/stock-market
git pull
source backend/venv/bin/activate
pip install -r backend/requirements.txt
sudo systemctl restart stock-market-env
sudo systemctl restart stock-market
```

## SSM Parameter Store environment

Application and tunnel credentials use separate SSM paths.

### Application (`/stock-market/prod/`)

Production environment variables live in AWS SSM Parameter Store under `/stock-market/prod/`.
`fetch-env.sh` downloads all parameters recursively and writes `backend/.env` (mode `600`).
The EC2 instance role must allow `ssm:GetParametersByPath` with decryption for that path.

Examples (add others as needed — `SUPABASE_URL`, `SUPABASE_KEY`, etc.):

Create parameters (replace `$AWS_REGION` with your region, e.g. `eu-north-1`):

```bash
# Secrets
aws ssm put-parameter --region "$AWS_REGION" --name /stock-market/prod/FINNHUB_API_KEY --type SecureString --value "REPLACE_ME"
aws ssm put-parameter --region "$AWS_REGION" --name /stock-market/prod/GEMINI_API_KEY --type SecureString --value "REPLACE_ME"
# Optional backend Supabase vars (if used server-side)
# aws ssm put-parameter --region "$AWS_REGION" --name /stock-market/prod/SUPABASE_URL --type SecureString --value "REPLACE_ME"
# aws ssm put-parameter --region "$AWS_REGION" --name /stock-market/prod/SUPABASE_KEY --type SecureString --value "REPLACE_ME"

# Non-secrets
aws ssm put-parameter --region "$AWS_REGION" --name /stock-market/prod/GEMINI_CHAT_MODEL --type String --value "gemini-3.1-flash-lite"
aws ssm put-parameter --region "$AWS_REGION" --name /stock-market/prod/GEMINI_CHAT_RATE_LIMIT --type String --value "30"
aws ssm put-parameter --region "$AWS_REGION" --name /stock-market/prod/GEMINI_CHAT_RATE_WINDOW_SECONDS --type String --value "60"
aws ssm put-parameter --region "$AWS_REGION" --name /stock-market/prod/GEMINI_CHAT_COMPLETION_MAX_RETRIES --type String --value "4"
aws ssm put-parameter --region "$AWS_REGION" --name /stock-market/prod/GEMINI_CHAT_MODERATION --type String --value "0"
```

Rotate the current Finnhub and Gemini keys before storing them because they have existed in plaintext locally.

Refresh `.env` on EC2 from SSM:

```bash
sudo systemctl restart stock-market-env
sudo systemctl restart stock-market
```

The generated file is `/home/ec2-user/stock-market/backend/.env` with mode `600`. The tunnel token is not written to this file.

### Tunnel token (`/stock-market/cloudflared/`)

Store the remotely managed tunnel token as a SecureString. Keep it out of `/stock-market/prod/` so the application env fetch never receives it.

```bash
aws ssm put-parameter \
  --region "$AWS_REGION" \
  --name /stock-market/cloudflared/TUNNEL_TOKEN \
  --type SecureString \
  --value "REPLACE_ME"
```

Refresh the tunnel env and restart the connector:

```bash
sudo systemctl restart cloudflared-env cloudflared
```

The generated file is `/etc/cloudflared/tunnel.env` with mode `600`, owned by root.

### Token rotation

1. Rotate the tunnel token in the Cloudflare dashboard.
2. Overwrite the SSM SecureString `/stock-market/cloudflared/TUNNEL_TOKEN` with the new value (`--overwrite`).
3. On the instance: `sudo systemctl restart cloudflared-env cloudflared`.
4. Confirm `systemctl is-active cloudflared` and `curl -fsS https://api.stock-market-seven-delta.app/health`.

Do not pass the token on the `cloudflared` command line, and do not commit it.

## GitHub Actions CI/CD (OIDC + SSM)

Backend deploys can run from GitHub Actions without SSH keys. The workflow uses GitHub OIDC to assume an AWS role, then calls SSM Run Command on the EC2 instance.

Files:

- [`../../.github/workflows/deploy-backend.yml`](../../.github/workflows/deploy-backend.yml) — workflow
- [`iam/`](iam/) — IAM trust and permission policy templates

One-time setup:

1. Create or confirm the GitHub OIDC provider in AWS.
2. Create `github-actions-deploy-role` using [`iam/github-actions-trust.json`](iam/github-actions-trust.json).
3. Attach [`iam/github-actions-permissions.json`](iam/github-actions-permissions.json) to that role. The live inline policy name is `deployment-permissions`.
4. Attach `AmazonSSMManagedInstanceCore` to the EC2 instance role.
5. Attach [`iam/ec2-instance-permissions.json`](iam/ec2-instance-permissions.json) to the EC2 instance role so the instance can read `/stock-market/prod/*` and `/stock-market/cloudflared/*`. The live inline policy name is `read-params`.
6. In GitHub Actions variables, set these either at repository level or under the `production` environment:
   - `AWS_DEPLOY_ROLE_ARN`
   - `AWS_REGION`
   - `EC2_INSTANCE_ID`

Deploy triggers:

- Push to `master` when files under `backend/**` change
- Manual `workflow_dispatch`

The remote deploy command runs:

```bash
cd /home/ec2-user/stock-market && git fetch origin && git reset --hard origin/master
sudo systemctl restart stock-market-env
pip install -r backend/requirements.txt
sudo systemctl restart stock-market
curl -fsS http://127.0.0.1:8000/health   # retried up to 15 times
```

Optional: [`.github/workflows/test-oidc.yml`](../../.github/workflows/test-oidc.yml) verifies OIDC role assumption and EC2 describe access.

See [`iam/README.md`](iam/README.md) for setup commands.

## Sync repo configs to EC2

GitHub Actions updates application code only. After Nginx, systemd, or `fetch-env.sh` changes, copy those files on the server. SSH in with the current public IPv4 first.

```bash
ssh -i ~/.ssh/stock-market-key.pem ec2-user@<PUBLIC_IP>

cd ~/stock-market
git pull

chmod +x backend/deploy/fetch-env.sh
sudo cp backend/deploy/stock-market-env.service /etc/systemd/system/stock-market-env.service
sudo cp backend/deploy/stock-market.service /etc/systemd/system/stock-market.service
sudo cp backend/deploy/nginx.conf /etc/nginx/conf.d/api-localhost.conf
sudo cp backend/deploy/cloudflared-env.service /etc/systemd/system/cloudflared-env.service
sudo cp backend/deploy/cloudflared.service /etc/systemd/system/cloudflared.service

# Reinstall when fetch-env.sh changes. Git deploy does not update this path.
sudo install -m 700 -o root -g root \
  backend/deploy/fetch-env.sh /usr/local/sbin/fetch-cloudflared-env.sh

sudo systemctl daemon-reload
sudo nginx -t && sudo systemctl reload nginx
sudo systemctl restart stock-market-env
sudo systemctl restart stock-market
sudo systemctl restart cloudflared-env cloudflared

# Verify
curl https://api.stock-market-seven-delta.app/health
sudo systemctl status stock-market
sudo systemctl status cloudflared
```

## Legacy TLS retirement

Public TLS is handled at the Cloudflare edge. On the instance:

- Certbot packages remain installed, and `/etc/letsencrypt` is still present, but `certbot-renew.timer` is disabled and inactive.
- The previous Certbot-managed Nginx config is backed up at `/etc/nginx/backup/api.conf` and is no longer in `/etc/nginx/conf.d/`. The previous `/etc/nginx/nginx.conf` is backed up beside it.
- The default Amazon Linux HTTP and HTTPS server blocks in `/etc/nginx/nginx.conf` are commented out, so Nginx listens only on `127.0.0.1:80`.

Do not re-enable Certbot or copy an old `api.conf` back into `/etc/nginx/conf.d/`.

## Verify

```bash
curl https://api.stock-market-seven-delta.app/health
sudo systemctl status stock-market
sudo systemctl status nginx
sudo systemctl status cloudflared
```

A reboot of the production instance was tested successfully: Nginx, `cloudflared`, and `stock-market` came back, and `/health` succeeded through the public hostname. `stock-market-env.service` is a oneshot unit, so it shows `inactive` after a successful boot fetch.

## Live logs

Watch backend output in real time (WebSocket connects, Finnhub, errors, restarts):

```bash
sudo journalctl -u stock-market -f
```

Press `Ctrl+C` to stop following.

Other useful commands:

```bash
# Last 100 lines
sudo journalctl -u stock-market -n 100

# Logs since last boot
sudo journalctl -u stock-market -b

# Logs from the last hour
sudo journalctl -u stock-market --since "1 hour ago"

# Tunnel connector
sudo journalctl -u cloudflared -f
```

Logs come from uvicorn stdout/stderr via systemd. Use this after deploys or when debugging WebSocket issues.

## CloudWatch monitoring (live)

EC2 does not report memory by default — the CloudWatch agent fills that gap on `t3.micro`. Metrics, nginx logs, and SNS alarms are deployed and working. The tunnel migration did not change this monitoring setup.

### Agent

[`bootstrap.sh`](bootstrap.sh) installs `amazon-cloudwatch-agent` and loads [`cloudwatch-agent.json`](cloudwatch-agent.json):

- **Metrics** (namespace `StockMarket/Backend`, by `InstanceId`): `mem_used_percent`, `swap_used_percent`, `disk_used_percent`, CPU. The live instance currently has no swap, so `swap_used_percent` stays unused until swap is enabled.
- **Logs**: `/var/log/nginx/access.log` and `error.log` → `/stock-market/nginx` (14-day retention).
- **App logs**: journald only (`journalctl -u stock-market -f`).

**Important:** the agent runs as **`root`** (`run_as_user` in the config). Amazon Linux protects nginx log files; running as `cwagent` caused `permission denied` on `/var/log/nginx/access.log`.

Refresh agent config on a running instance:

```bash
sudo cp ~/stock-market/backend/deploy/cloudwatch-agent.json \
  /opt/aws/amazon-cloudwatch-agent/etc/amazon-cloudwatch-agent.json
sudo /opt/aws/amazon-cloudwatch-agent/bin/amazon-cloudwatch-agent-ctl \
  -a fetch-config -m ec2 -s \
  -c file:/opt/aws/amazon-cloudwatch-agent/etc/amazon-cloudwatch-agent.json
```

EC2 instance role needs `CloudWatchAgentServerPolicy` ([`iam/README.md`](iam/README.md)).

### Alarms + SNS

Created with [`cloudwatch-alarms.sh`](cloudwatch-alarms.sh) (run from your workstation):

```bash
AWS_REGION=eu-north-1 \
INSTANCE_ID=i-xxxxxxxxxxxxxxxxx \
ALERT_EMAIL=you@example.com \
./cloudwatch-alarms.sh
```

SNS topic `stock-market-alerts` — the email subscription is confirmed. If a new subscription is created, confirm it or alarms stay silent.

| Alarm | Trigger |
|-------|---------|
| `stock-market-mem-high` | Memory > 85% for 5 min |
| `stock-market-disk-high` | Root disk > 85% |
| `stock-market-cpu-high` | CPU > 80% for 10 min |
| `stock-market-cpu-credits-low` | CPU credit balance < 20 |
| `stock-market-status-check-failed` | EC2 status check failed |

## Security summary

- Public API traffic enters through Cloudflare. The tunnel connects outbound from the instance.
- Nginx listens only on `127.0.0.1:80`. FastAPI listens only on `127.0.0.1:8000`.
- Inbound ports **80** and **443** are closed. Inbound **22** remains open for SSH to the instance public IPv4.
- IMDSv2 is required on the instance.
- Nginx replaces forwarded client addresses with `CF-Connecting-IP` so rate limiting sees the real visitor IP.
- Application secrets stay in `/stock-market/prod/*`. The tunnel token stays in `/stock-market/cloudflared/*`.
- The tunnel env helper and token file are root-owned. The token is not placed on the process command line.
- IAM roles only — no `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` on EC2 or in GitHub.
- GitHub OIDC with branch-scoped trust (`master`).
- Deploy via SSM Run Command instead of SSH.

## Next planned improvements

- Ship FastAPI / systemd logs to CloudWatch (optional)
- Automatic rollback if deploy health check fails
- Staging environment
- Dockerize backend; ECS/Fargate
- Terraform / CloudFormation
- Auto-resize Lambda on sustained memory pressure (see plan Part 5)

## Vercel environment variables

```env
NEXT_PUBLIC_WS_URL=wss://api.stock-market-seven-delta.app/ws
BACKEND_URL=https://api.stock-market-seven-delta.app
NEXT_URL=https://stock-market-seven-delta.app
```

## EC2 environment variables (`backend/.env`)

Do not edit this manually in production. It is generated from SSM by [`fetch-env.sh`](fetch-env.sh) via `stock-market-env.service`.

```env
FINNHUB_API_KEY=...
GEMINI_API_KEY=...
HOST=127.0.0.1
PORT=8000
```
