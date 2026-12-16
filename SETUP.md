# Pascal Editor — Setup

## Prerequisites

- [Bun](https://bun.sh/) 1.3+
- Node.js 22.23.4 or later on 22.x, 24.22.1 or later on 24.x, or 26.12.1 or later
  (Node 23 and 25 are not supported)

## Quick Start

```bash
bun install
bun dev
```

The editor will be running at **http://localhost:3002**.

Environment is included as a pinned GitHub dependency, like the other bundled
plugins. Open **+ → Plugins → Environment** to manage its installation for the
current project, then open **Environment** in the sidebar. No separate plugin
checkout, local tarball, or synchronization script is needed.

## Environment Variables (optional)

Copy `.env.example` to `.env.local` if you need (`bun dev` reads `.env.local` and
`.env.defaults` at the repository root):

```bash
cp .env.example .env.local
```

| Variable | Required | Description |
|----------|----------|-------------|
| `PORT` | No | Dev server port (default: 3002) |
| `PASCAL_PUBLIC_URL` | No | The address people use to reach the editor. Read per request; set it when Pascal is hosted outside localhost (Mint sign-in and agent links use it). |
| `PASCAL_ADMIN_PASSWORD` | On a network host | The one password that unlocks a self-hosted editor. See "Self-hosting". |
| `PASCAL_AUTH` | No | `proxy` lets a reverse proxy that already authenticates every request replace the password. `loopback` declares that the server listens on a loopback address only (`bun dev` and the CLI set it); never set it on a server other machines can reach. Ignored when `PASCAL_ADMIN_PASSWORD` is set. |
| `PASCAL_SCENE_API_TOKEN` | No | Bearer token for agents, scripts, or reverse-proxy deployments calling `/api/scenes`. |
| `PASCAL_SCENE_API_ORIGINS` | No | Comma-separated allowed origins for cross-origin scene API requests. |
| `PASCAL_SCENE_API_RATE_LIMIT` | No | Scene API requests per minute per budget (default: 120; `0` turns off scene API and public-read limits). See "Rate limits". |
| `PASCAL_TRUSTED_PROXY_HOPS` | No | How many reverse proxies in front of Pascal append the client address to `X-Forwarded-For` (behind one proxy: `1`). Unset or `0` ignores the header. See "Rate limits". |
| `PASCAL_ALLOWED_ASSET_ORIGINS` | No | Comma-separated origins. For scene asset URLs (`scan.url`, `guide.url`, `item.asset.src`, material textures/maps) the list narrows `https:` origins only; `http:` scene assets are accepted only on `localhost`/`127.0.0.1`, regardless of the list. The MCP server's `safeFetch` applies the list to both `http:` and `https:`, subject to its own SSRF checks. Unset or empty allows any `https:` origin; a value with no valid entry rejects every origin the list applies to. Matching is exact (scheme, hostname and port, no subdomains or paths); wildcards aren't supported and credentials in an entry are dropped. See `packages/mcp/README.md`, "Security notes". |
| `PASCAL_DATA_DIR` | No | Directory holding `pascal.db` and artifacts (default: `~/.pascal/data`). |
| `AI_GATEWAY_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY` | For the Assistant tab | A key for any one provider enables the in-editor assistant; its model picker lists every provider with a key. A running local [Ollama](https://ollama.com) (`OLLAMA_BASE_URL`, default `http://127.0.0.1:11434`) adds its models without a key. |
| `PASCAL_ASSISTANT_MODEL` | No | The model listed first in the Assistant tab's picker, as `<provider>:<model>`, e.g. `google:auto`, which spreads requests across the free Gemini Flash models. Each viewer still picks a model; the server never picks one for them. |
| `PASCAL_ASSISTANT_MODELS` | No | Extra picker entries, comma separated, in the same form. |
| `PASCAL_ASSISTANT_MCP_URL`, `PASCAL_ASSISTANT_MCP_TOKEN` | No | A running Pascal MCP service (`pascal-mcp --http`) and its bearer token for the assistant's tools. Unset, the editor starts its own sidecar from `apps/editor/scripts/assistant-mcp-server.ts`, which needs Bun and the source tree: the Docker image and the portable runtime have neither, so there the Assistant tab says it cannot run unless this is set. |
| `PASCAL_BUN_PATH` | No | The Bun executable for that sidecar (default: `bun` on the `PATH`). |

Local development and the official hosted editor work without any environment variables.

Each variable only takes effect in the process that validates it — setting it
somewhere else does nothing. In particular:

- **Docker Compose:** a variable must be listed in the service's own
  `environment:` block to reach the container; putting it in `.env` alone
  does not forward it, since Compose only passes along the variables named
  there. The shipped `docker-compose.yml` forwards `PASCAL_ADMIN_PASSWORD`,
  `PASCAL_PUBLIC_URL` and `PASCAL_SCENE_API_TOKEN` this way. To configure
  additional server-side allowlists, add `PASCAL_ALLOWED_ASSET_ORIGINS` or
  `PASCAL_SCENE_API_ORIGINS` to that same block; the same goes for
  `PASCAL_TRUSTED_PROXY_HOPS` and `PASCAL_SCENE_API_RATE_LIMIT`. Keep the container's internal
  port at 3000 and its data directory at `/data` (don't forward `PORT` or
  `PASCAL_DATA_DIR`) — the image fixes both, and the port mapping, the
  healthcheck, and the `pascal-data` volume all assume them; change the host
  side of the port mapping instead. Proxy authentication (`PASCAL_AUTH=proxy`)
  also requires removing the mandatory `PASCAL_ADMIN_PASSWORD` line, since a
  set password always wins over it.
- **Browser-side validation:** scene asset URLs (`PASCAL_ALLOWED_ASSET_ORIGINS`)
  are validated in the browser as well as on the server (the same `AssetUrl`
  schema runs wherever a scene is parsed), and the browser never inherits the
  server process's environment variables. Setting the variable for the
  server process alone narrows server-side checks only — browser-side
  validation sees it unset and falls back to allowing any `https:` origin.

## Self-hosting

The editor ships as one container, `ghcr.io/pascalorg/pascal-editor`, tagged with
the same version as the `@pascal-app/*` packages (`latest` follows stable releases,
`beta` the prereleases). It holds the same portable runtime the CLI installs.

```bash
PASCAL_ADMIN_PASSWORD=change-me PASCAL_PUBLIC_URL=https://pascal.example.com docker compose up -d
```

The editor is then at your public URL. Saved scenes live in the `pascal-data` volume
(`/data` in the container), so they survive `docker compose down` and image updates.
`docker compose build` rebuilds the image from your checkout instead of pulling it.

How it is protected, by `apps/editor/lib/self-host-auth.ts`:

- **One workspace behind one password.** `PASCAL_ADMIN_PASSWORD` gates every page and API
  behind `/login`. There is one account; everyone who signs in shares the scenes. Sessions
  are signed with a digest of the password, so changing it signs everyone out.
- **Agents use a bearer.** Set `PASCAL_SCENE_API_TOKEN` and send it as
  `Authorization: Bearer …` to `/api/scenes` and `/api/artifacts`; the settings page shows the
  endpoint under "Connect an agent".
- **Fail closed.** A host that is not loopback with no password set serves a setup page
  listing the variables and nothing else. `PASCAL_AUTH=proxy` opts out when a reverse proxy
  (basic auth, SSO) already authenticates every request; in that mode `/api/scenes` accepts
  every request that reaches Pascal, so make sure the app is only reachable through the proxy.
  `PASCAL_AUTH=proxy` is ignored when `PASCAL_ADMIN_PASSWORD` is set.
  If you protect the scene API with `PASCAL_SCENE_API_TOKEN` behind a proxy, configure your
  reverse proxy to inject `Authorization: Bearer <token>` or `X-Pascal-Scene-Token: <token>`
  on forwarded requests to `/api/scenes`.
- **Loopback stays open.** `bun dev` and the CLI's managed editor listen on `127.0.0.1` and
  set `PASCAL_AUTH=loopback`, so they need no password. The `Host` header alone never opens
  the editor, since any client can send `Host: localhost`; a container or `next start` bound
  to every interface needs `PASCAL_ADMIN_PASSWORD` even when you reach it at `localhost`.
  To open a dev server to another device on your LAN, set `PASCAL_ADMIN_PASSWORD` in
  `.env.local` and run `bun run dev -H 0.0.0.0` in `apps/editor`.

Nothing is fixed at build time: `PASCAL_PUBLIC_URL` and the port are read when a request
comes in, so one image serves any domain. `/api/health` answers without a session.

**Public embeds.** Nothing is public by default. The **Share** button in the editor's navbar
has a "Public link" switch: turning it on makes the project viewable, read-only, at
`/embed/<id>`, which needs no password and can be put in an `<iframe>` (the panel gives
the snippet). The page looks like the editor's Preview mode; `/embed/<id>?ui=0` (the
panel's "Hide controls" switch) shows only the 3D view, without the header, the toolbar
or the 3D/2D switcher. Turning the link off makes that URL a 404 again. Besides the embed page itself,
`/api/scenes/<id>/public` is the only unauthenticated read of scene data, and it answers
only for shared projects; the files a shared scene references are served to it as well.

**Rate limits.** Pascal throttles three things separately, each counted per process (several
workers or replicas each keep their own counters):

- **Sign-in.** Only wrong passwords count. After five, each further failure doubles the wait
  before the next attempt (from 1 second up to 5 minutes), and the counter is forgotten after
  15 quiet minutes. A correct password clears it. A browser that has signed in before keeps a
  `pascal_login_device` cookie that gives it its own budget, so strangers' guesses cannot
  lock it out.
- **Scene API** (`/api/scenes`, `/api/artifacts`): `PASCAL_SCENE_API_RATE_LIMIT` requests per
  minute (default 120) per kind of credential: all admin sessions share one budget, all
  scene API token callers another, and unauthenticated callers a third. Artifact and
  thumbnail reads are not counted.
- **Public reads** (`/api/scenes/<id>/public`): their own budget of 240 a minute per client,
  never shared with the scene API or sign-in.

Which client sent a request is known only behind trusted proxies. Next.js passes a
client-sent `X-Forwarded-For` through unchanged, so by default Pascal ignores it: sign-in
failures from strangers then share one budget (browsers with the device cookie excepted),
the scene API budgets are not split by client, and public reads share one instance-wide
budget of 6,000 a minute. In particular, while someone is guessing passwords, a browser that
has never signed in (no `pascal_login_device` cookie) can be told to wait, and a correct
password does not skip the wait. Returning browsers are unaffected, and restarting the
server clears the in-memory counters. Set `PASCAL_TRUSTED_PROXY_HOPS` to the number of reverse proxies
in front of Pascal that append the client address to `X-Forwarded-For` (nginx with
`proxy_add_x_forwarded_for`, Caddy, Traefik, a cloud load balancer): `1` behind one reverse
proxy, `2` behind a CDN in front of that proxy, and so on. Pascal then reads the client
address that many entries from the right of the header (dropping a `:port` some proxies
append; IPv6 clients count per /64) and gives every client its own sign-in, scene API and
public-read budget. Only set it when every request reaches Pascal
through those proxies; if clients can also connect to Pascal directly, they can choose
their own address and pick a fresh budget for each request.

## CLI-managed editor

Node.js 22.23.4+ on 22.x, 24.22.1+ on 24.x, or 26.12.1+ can install a persistent local runtime, start it in the
background, and open it in the browser without a repository checkout:

```bash
npx @pascal-app/cli editor
```

The command starts the editor and its authenticated local MCP service together, downloading
the web editor runtime for that CLI version on the first run and verifying it against a
digest published in the npm package. Configure an agent to launch `pascal mcp connect`; for
example, run `pascal mcp setup codex`. That connector needs neither the editor process nor
the runtime download, and `--runtime <directory-or-archive>` covers an offline host.

Use `npx @pascal-app/cli doctor` to check the runtime, storage, editor, and MCP state. Saved
scenes live in `~/.pascal/data/pascal.db` independently from installed runtime versions.
The CLI retains old runtime versions for rollback and warns after more than three have
accumulated. It also replaces a damaged copy of the installed runtime on the next start;
neither operation modifies the data directory.
The complete command and storage reference is in [Run Pascal
locally](https://editor.pascal.app/docs/developers/local-editor).

## Monorepo Structure

```
├── apps/
│   └── editor/          # Next.js editor application
├── packages/
│   ├── core/            # @pascal-app/core — Scene schema, state, systems
│   ├── viewer/          # @pascal-app/viewer — 3D rendering
│   └── ui/              # Shared UI components
└── tooling/             # Build & release tooling
```

## Scripts

| Command | Description |
|---------|-------------|
| `bun dev` | Start the development server |
| `bun build` | Build all packages |
| `bun check` | Lint and format check (Biome) |
| `bun check:fix` | Auto-fix lint and format issues |
| `bun check-types` | TypeScript type checking |
| `bun run test` | Run every package's test suite |

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md) for guidelines on submitting PRs and reporting issues.
