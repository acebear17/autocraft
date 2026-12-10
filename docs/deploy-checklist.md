# Deployment checklist

For the admin who sets up AutoCraft on a cluster or a VM. Reference detail is in [operations.md](operations.md), "Running in a container". The steps to move an existing installation (database, secrets, accounts) are in the migration runbook, [migration.md](migration.md).

## Image

Build and push from a checkout, on any machine with Docker or Podman. No CI is involved.

```
AUTOCRAFT_REGISTRY=registry.example.com/team/autocraft deploy/container/build-push.sh
deploy/container/build-push.sh --no-push     # build only; local name autocraft
deploy/container/build-push.sh --standalone --no-push     # standalone image, see below
```

- The script refuses a working tree with uncommitted or untracked changes, tags the image with the 12-character commit id and `latest`, and pushes both tags. `DOCKER_HOST` is honoured. Extra build arguments go in `BUILD_ARGS`, for example `BUILD_ARGS="--build-arg CLAUDE_CODE_VERSION=2.1.309"`.
- Contents: Docker Hardened Images for Node 26 on Debian 13 (the shell-less runtime variant; the build stages use the dev variant), `git`, `bubblewrap`, `sqlite3`, `curl`, `zstd`, `tini`, `bash`, `dash` (`/bin/sh`), coreutils, grep, sed, tar, gzip, findutils, `script`, `pnpm`, `gh` (pinned by checksum), the Claude CLI (pinned, auto-update off), the production dependencies and the built dashboard. It runs as uid 10001 and declares the volumes `/data` and `/config`.
- `--standalone` builds the image for an installation outside Craft from the checkout you upgrade to, with no registry login: the public Node 26 images on Debian 13 (`docker.io/library/node`, `trixie` for the build stages and `trixie-slim` for the runtime, exact release tags set at the top of the script), the neutral dashboard (`BRANDING=neutral`), no Claude CLI (`CLAUDE_CODE_VERSION` empty), the label `org.opencontainers.image.revision` with the full commit id, and the tags `standalone-<commit>` and `standalone`. Its predecessor, whose recent dashboard assets it keeps, is the local `standalone` image when the machine has it, else none, so a first build pulls nothing from Craft's registry. The runtime tools are the same as in the default image. Without the Claude CLI the service runs no sandboxed local Claude call, so model calls need a Task Runner; `BUILD_ARGS="--build-arg CLAUDE_CODE_VERSION=2.1.309"` puts the CLI back. `--standalone` cannot be combined with `--toolchain`.
- Startup check of a standalone image, with development sign-in, which needs no secrets file or base URL:

  ```
  id=$(docker run -d --network none -e AUTOCRAFT_DEV_AUTH=1 -e AUTOCRAFT_LISTEN=127.0.0.1:3005 autocraft:standalone)
  docker exec "$id" curl -fsS http://127.0.0.1:3005/healthz          # ok
  docker exec "$id" cat /app/web/dist/branding.json /app/.source-commit  # neutral, and the commit of HEAD
  docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' autocraft:standalone
  docker rm -f "$id"
  ```
- Not in the image: `jev` (set the three `AUTOCRAFT_JEV_CLOUDFLARE_*` variables to call Jev through Cloudflare Workers AI instead; without them Haiku does Jev's work) and the sandbox build workers.
- One image serves every process. The first argument picks it: `dashboard` (default), `runner`, `sync`, `backup`, or any `autocraft` subcommand.

## VPS with Docker Compose

On one VPS, `deploy/compose/compose.yaml` runs the same three processes (dashboard, runner, periodic) with named volumes `autocraft-data` and `autocraft-config`; the settings go in `container.env` (`deploy/compose/container.env.example`). The runbook is the "VPS with Docker Compose" section of [migration.md](migration.md). In short:

- **Proxy.** Any TLS reverse proxy on the VPS forwards the origin to `127.0.0.1:3005`, the only published port. It must pass `Host`, set `X-Forwarded-For` and not buffer `GET /api/live`.
- **DNS.** Point the origin's record at the VPS. If the origin stays the same, the GitHub App's callback, setup and webhook URLs and the OAuth callback URL stay as they are.
- **Build workers.** None on the VPS. A separate build box reaches the worker API (8981) through a TLS proxy on its own hostname that accepts only its address, never through the dashboard's site. Register it with `autocraft-server envs add <id> --label TEXT --kind remote --slots N --print` (the full command with the key handling is under "Build workers" in the migration runbook). Disable the old install's `local-sandbox` environments (`envs set <id> --enabled no`), or their health checks fail.
- **`jev`.** Not in the image. Set the `AUTOCRAFT_JEV_CLOUDFLARE_*` variables to use Cloudflare Workers AI; until then Haiku does the classify, priority, duplicate and signal work through the Task Runners.
- **Backups.** The daily snapshot sits on the VPS disk. Copy it, and `/config`, off the VPS on a schedule.

## Processes

| Process | Command | What it does |
|---|---|---|
| Dashboard | `dashboard` | Serves the web app and the API over plain HTTP on 3005. Handles GitHub sign-in, the access list and the MCP Connector endpoint (`POST /mcp`) and the Task Runner API (`/api/remote/*`). |
| Runner | `runner` | Runs the pipeline jobs, including the sandboxed Claude calls, and serves the worker API on 8981. |
| Periodic | `sync` every minute, `backup daily 7` once a day | Mirrors GitHub into the database; writes the daily database snapshot. `deploy/k8s/autocraft.yaml` runs both in one looping container. |

Run exactly one replica of the whole set, on one node. The database is SQLite on a ReadWriteOnce volume, so every process that opens it must share the node and the volume. The runner and sync use lock files that hold a process id; a second pod cannot see them, so two runners on one volume are not excluded. Use a StatefulSet with one replica, or a Deployment with `Recreate`. Do not use CronJobs for sync and backup: a CronJob pod can be scheduled on another node, where the volume cannot attach.

## Environment variables

The image sets every path (`/data/...`, `/config/...`). A deployment sets only these.

| Name | Required | Default | Purpose |
|---|---|---|---|
| `AUTOCRAFT_BASE_URL` | dashboard: yes | none | Public origin, `https://autocraft.example.com`, no path. Used for sign-in callbacks and links. |
| `AUTOCRAFT_TRUST_PROXY` | behind a proxy | `0` | The number of proxies that append to `X-Forwarded-For`; the client address for rate limits is that many entries from the end (`1`: the last entry). A proxy that replaces the header with a CDN's client header counts as one. |
| `AUTOCRAFT_JEV_CLOUDFLARE_ACCOUNT` | no | none | Cloudflare account id. With the token file, every Jev call goes to Cloudflare Workers AI instead of the `jev` command. |
| `AUTOCRAFT_JEV_CLOUDFLARE_TOKEN_FILE` | with the account | none | File holding a Cloudflare API token that may run Workers AI. Mode 0600 (a file group or others can access is refused). Mount it from a Secret. |
| `AUTOCRAFT_JEV_CLOUDFLARE_MODEL` | no | `typesafe/jev-1.14.0` | Workers AI model name. |
| `GH_TOKEN` | yes, on dashboard, runner and periodic | none | GitHub token for `gh` (the dashboard's image proxy and repository adds, sync, pipeline calls): a classic token with `repo`, `read:org` and `workflow` scopes. Keep it in a Secret. |
| `AUTOCRAFT_STOP_TIMEOUT` | no | `25` | Seconds the runner may take to stop. Keep the pod's `terminationGracePeriodSeconds` above it (30). |
| `AUTOCRAFT_RUNNER_REPLICAS` | no | `1` | Copies of the runner and periodic containers the deployment runs; set it alike on both. With `1` a database outage never kills running jobs; with `2` or more a leader that has not renewed its lease for 8 seconds stops its jobs so a standby can take it once it expires (10 seconds) (operations.md, Two replicas). |
| `AUTOCRAFT_WORKER_ENDPOINTSLICE` | no | off | With two runner replicas in Kubernetes: the EndpointSlice of the worker API's selector-less Service, which the leading runner writes its address into; needs `AUTOCRAFT_POD_IP` and `AUTOCRAFT_POD_NAME` from the downward API (operations.md, Two replicas). |
| `AUTOCRAFT_HEALTH_LISTEN` | no | off | `host:port` of a runner listener that serves only `/healthz` and `/readyz`. |
| `AUTOCRAFT_NO_SANDBOX` | no | off | `1` says this process never runs a local sandboxed Claude call. Model calls run on Task Runners, which get the checkout as a mount and sandbox the call themselves, so they keep their tools whatever this is set to. |
| `AUTOCRAFT_REVIEW_BOTS` | no | `coderabbitai,dependabot,renovate` | Logins of review bots whose comments never make a review stale. Set it alike for dashboard, runner and periodic. |
| `AUTOCRAFT_GITHUB_APP_NAME` | no | `AutoCraft` | Name suggested on the GitHub App registration form. |
| `AUTOCRAFT_IMAGE_TOKEN_FILE` | no | `gh auth token` | File holding the token the dashboard's image proxy uses for GitHub images. |
| `AUTOCRAFT_DISCORD_TOKEN_FILE` | no | off | File holding a Discord bot token (mode 600). Setting it on the runner turns on Discord mention counting; it needs the key file too. |
| `AUTOCRAFT_DISCORD_KEY_FILE` | with the token file | none | File of at least 32 random characters (mode 600) that encrypts stored message references. Set it on the dashboard as well to show message links. |
| `AUTOCRAFT_DISCORD_CLIENT_ID` | for `/verify` | off | The Discord application's client id. With it, the client secret file, the key file and the GitHub App, the dashboard serves the public contributor verification under `/verify`. Dashboard only. |
| `AUTOCRAFT_DISCORD_CLIENT_SECRET_FILE` | with the client id | none | File holding the Discord application's OAuth2 client secret (mode 600). Dashboard only. |
| `AUTOCRAFT_ATTACH_S3_ENDPOINT` | no | off | S3-compatible endpoint of the screenshot bucket (`https://<account>.r2.cloudflarestorage.com` for Cloudflare R2). With all five `AUTOCRAFT_ATTACH_*` variables set on the runner, the Discord bug form takes up to 3 screenshots and Submit for me copies them into the issue; with any missing the form has no upload field. |
| `AUTOCRAFT_ATTACH_BUCKET` | with the endpoint | none | Bucket name. Objects go to `discord/<yyyy>/<mm>/<random>.<ext>`. |
| `AUTOCRAFT_ATTACH_ACCESS_KEY_ID` | with the endpoint | none | Access key id of an API token that may write objects to the bucket. |
| `AUTOCRAFT_ATTACH_SECRET_ACCESS_KEY` | with the endpoint | none | Its secret access key. Keep it in a Secret. |
| `AUTOCRAFT_ATTACH_PUBLIC_URL` | with the endpoint | none | Public read origin of the bucket, `https://files.example.com`, no trailing slash. Issue bodies link `<this>/<object key>`. |
| `AUTOCRAFT_TRANSCRIPT_S3_ENDPOINT` | no | live transcripts only | S3-compatible endpoint of the private transcript bucket (`https://<account>.r2.cloudflarestorage.com` for Cloudflare R2). With all four `AUTOCRAFT_TRANSCRIPT_*` bucket variables set on the dashboard, each model call's full transcript is stored there as gzip JSONL and replaces the live events its Task Runner sent while the call ran (kept in the database meanwhile; those of a call whose transcript does not come are dropped about 15 minutes after it ended); Admin > Storage can set a bucket instead, which wins over these. Without a bucket, Task Runners send no full transcripts: a call's transcript is the live events kept in the database (at most 8 MiB per run, for a week), unless an operator picks the local directory (`<data dir>/transcripts`, single replica only) in Admin > Storage. Never make the bucket public: the dashboard reads it for operators and maintainers. |
| `AUTOCRAFT_TRANSCRIPT_BUCKET` | with the endpoint | none | Bucket name. Objects go to `<prefix>calls/<yyyy>/<mm>/run-<run>-call-<call>-<attempt>-<random>.jsonl.gz`. |
| `AUTOCRAFT_TRANSCRIPT_ACCESS_KEY_ID` | with the endpoint | none | Access key id of an API token that may read, write and delete objects in that bucket only. |
| `AUTOCRAFT_TRANSCRIPT_SECRET_ACCESS_KEY` | with the endpoint | none | Its secret access key. Keep it in a Secret. |
| `AUTOCRAFT_TRANSCRIPT_PREFIX` | no | none | Key prefix inside the bucket, ending in `/`, for instances that share one bucket. |

Never set `AUTOCRAFT_DEV_AUTH`: it signs in as any login and is allowed only on a loopback address.

## Volumes

| Volume | Mount | Holds | Secrets |
|---|---|---|---|
| data (20 Gi in the manifest) | `/data` | `mirror.db` (SQLite), the git cache and checkouts, job logs, task artifacts, `HOME`, backups in `/data/backups` | The database holds encrypted GitHub user tokens, agent token hashes and sessions. Treat it, and its backups, as secret. |
| config (1 Gi) | `/config` | `secrets.json` (mode 0600, owner uid 10001), the `gh` config if `gh auth login` is used instead of `GH_TOKEN` (needed only while the GitHub identity is the box account; under the GitHub App identity every read and write uses installation tokens) | All of it. `secrets.json` holds the OAuth client secret, the session key and the GitHub App private key. |

Both are read-write: the dashboard rewrites `secrets.json` (a temporary file in `/config`, then a rename) when the GitHub App is registered. `session_key` seals the stored GitHub tokens (`user_tokens` and each session's token set). With a different key those read as unavailable until each user signs in again. Sessions and agent tokens do not depend on it.

## Ports and health checks

| Process | Port | `/healthz` | `/readyz` |
|---|---|---|---|
| Dashboard | 3005 | 200 while the process is up | 200 while the database answers a query, else 503 |
| Runner | 8981 (worker API) | same | same |

Both endpoints need no sign-in and return no data. `deploy/k8s/autocraft.yaml` probes the dashboard on 3005 and the runner on 8981. The periodic container has no endpoint; its output is on stdout.

## Monitoring

`GET /healthz/checks` on the dashboard port needs no sign-in. It answers 200 while every check is `ok` or `warn` and 503 when one is `fail`:

```json
{"status":"fail","checks":[{"id":"runner","state":"ok"},{"id":"workers","state":"fail"},{"id":"sync-repos","state":"warn"}]}
```

It lists check ids and states; build workers and repos are one entry each. A request with an operator's or maintainer's session also gets the time a check turned bad (`since`), counts (`count` bad of `of`) and the answer's time (`at`). It carries no repo, environment or account names and no error text. The answer is cached for 5 seconds. Point an external monitor at it and alert on a non-200 answer or on a `warn` that persists. The checks are described in `docs/operations.md` (Health checks).

## Runner security settings (bubblewrap)

Tool-using Claude calls run in `bwrap`. Under default container settings it fails: the default seccomp profile blocks the user namespace and the masked `/proc` paths block the `/proc` mount. On the runner container only (the dashboard and periodic containers keep the defaults), set:

- pod `hostUsers: false`
- container `securityContext.procMount: Unmasked`
- container `securityContext.seccompProfile.type: Unconfined`
- not privileged, no added capabilities (`drop: ["ALL"]`)

`procMount: Unmasked` works only on pods with `hostUsers: false` and on clusters that support it (a feature gate in older releases). These settings were tested with rootless Docker (`--security-opt seccomp=unconfined --security-opt systempaths=unconfined`) and not on a cluster. Test on the real cluster before relying on them: start the runner, then check inside its container that `bwrap --unshare-all --ro-bind / / true` and a Claude call succeed in the runner container. A profile that confines the container (for example AppArmor) and denies user namespaces may need to be relaxed as well. If the cluster refuses these settings, the fallback is `AUTOCRAFT_NO_SANDBOX=1`; calls on Task Runners keep their tools.

## Outside access

| Direction | Allow |
|---|---|
| Inbound | The dashboard (3005) over TLS, behind the ingress or proxy, at the public origin. Nothing else. |
| Inbound, only with separate build boxes | The worker API (8981), over TLS, reachable by those boxes only. Never through the public ingress. |
| Outbound | GitHub (`github.com`, `api.github.com`, and the hosts for repository and image downloads), Docker Hub (`hub.docker.com`, for image pull counts) and Anthropic (the Claude API). The first use of semantic search also downloads a 34 MB model from Hugging Face; allow it once or pre-seed the cache. |

The proxy must pass `Host`, set `X-Forwarded-For` when `AUTOCRAFT_TRUST_PROXY=1`, and not buffer or time out `GET /api/live` (an event stream) too early.

## Backups

The periodic container writes `daily-<timestamp>.db.zst` to `/data/backups` once a day and keeps 7. The snapshot is consistent while the services run and passes an integrity check. It sits on the same volume as the database, so it does not protect against losing the volume: copy the files off it on a schedule (a sidecar, a volume snapshot of `data`, or a job that mounts it on the same node). Also keep a copy of `secrets.json` somewhere safe; the database alone cannot sign anyone in or run a job.

To restore, stop the pod (or scale to 0) and stream the snapshot into the volume from a helper container: `zstd -dc daily-<time>.db.zst | <run in the image> sh -c 'rm -f /data/mirror.db-wal /data/mirror.db-shm; cat > /data/mirror.db'`. Then start it. The migration runbook ([migration.md](migration.md)) has the full commands.

## Moving to a new domain

Sign-in and the GitHub App are tied to the public origin. Do these in order. `AUTOCRAFT_BASE_URL` here is `https://new.example.com`.

1. Point DNS and TLS at the ingress, and set `AUTOCRAFT_BASE_URL` to the new origin on the dashboard. Restart. The server builds every callback from it and refuses to start without it.
2. Update the GitHub App (an app manager does this in the app's GitHub settings, under General):
   - Callback URL: `https://new.example.com/auth/callback`
   - Setup URL: `https://new.example.com/auth/github-app/setup`
   - Webhook URL: `https://new.example.com/webhooks/github` (see "Webhooks" in `docs/operations.md` for the events and the secret). A webhook that is off or fails leaves the minute poll in charge.

   While both domains are live, the app can list the old and new callback URLs together. `/auth/github-app/callback` is used only while registering a new app from the dashboard (it is the manifest's redirect and GitHub does not store it).
3. Update the OAuth app (Settings, Developer settings, OAuth Apps): Authorization callback URL `https://new.example.com/auth/callback`. An OAuth app accepts one URL, so the old origin stops working at that moment. This step is needed only while the GitHub identity is the box account.
4. Make the team instance sign in through the GitHub App, so that it does not depend on one person's OAuth app. The order matters:
   1. Register the GitHub App from the dashboard's GitHub App page (operators only) while the GitHub identity is the box account, or reuse the existing app and make sure its keys are in `secrets.json`.
   2. Install the app on the organization, grant the repositories, and test it: the GitHub App page shows the installation and its repositories.
   3. Only then set the GitHub identity to "GitHub App" on the GitHub App page (operators only; `autocraft-server identity app` does the same). It is refused unless the app is registered and its installation covers every tracked repo, and the refusal lists the repos that are not covered. Switching ends every dashboard session, so everyone signs in again through the GitHub App. To go back, choose "Box account" (the app cannot be removed while the identity is the GitHub App).
   4. Keep the OAuth app until everyone has signed in once through the GitHub App.
5. Session cookies (`__Host-craft_session`) belong to the exact host, so a new domain gives every user a new sign-in. Sessions live in the database and expire on their own: 14 days of inactivity, at most 30 days after sign-in, and 7 days at most for operators.
6. Agent (MCP) tokens are bearer tokens stored as hashes in the database and are not tied to a host. They keep working on the new origin as long as the database carries over (they do not depend on `session_key`). Each user changes the URL in their agent's configuration (`claude mcp add --transport http ... https://new.example.com/mcp --header "Authorization: Bearer <token>"`); the token itself stays. Tokens last 90 days (7 days for an answering token).
7. Build boxes: change `coordinatorUrl` in each worker's config to the new worker API address.

Check after the move: sign in, open the GitHub App page, and confirm the item pages load images and the inbox shows data.

## Open items

- Warm snapshot store. With more than one build machine, run `autocraft-server worker store serve` on a cache node (behind TLS or on the cluster network) and generate a signing key pair (`autocraft-server worker store keygen`), set `warmStore` in the worker configs (public key for all, write key and private key only for the trusted main-build workers). See `docs/operations.md` (Shared warm snapshot store). Not set up yet.
- Build pods or build boxes. The manifest has no build workers. Untrusted builds can run in separate pods or on separate boxes that call the worker API; this is not decided, and with boxes the worker API needs a TLS route.
- Registry. Where the image is pushed, who can push, and the pull credential in the cluster.
- Secret management. Today `secrets.json` is copied to the config volume by hand and `GH_TOKEN` comes from a Kubernetes Secret. Whether a secret manager replaces either is not decided.
- Runner settings on the real cluster (see above): untested.
- Off-volume backup copy: mechanism not chosen (on a VPS, see the migration runbook for an example).
- `jev` is not in the image; Cloudflare Workers AI serves it when configured, otherwise Haiku does its work (see "Not in the image").

For an installation that ran the old core, the item core is switched on once with `autocraft-server core on` (it runs the item migration first); see the migration runbook, cut-over step 11.
