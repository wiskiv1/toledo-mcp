# toledo-mcp (prototype)

An MCP server that lets an AI agent browse your **KU Leuven Toledo** courses.

The server runs a headless Chromium. When the agent asks to log in, the server walks the KU Leuven
login flow up to the **KU Leuven Authenticator QR code** and gives the agent a link for **you** to
open. You scan the QR (or tap "open the app" on your phone) and approve. The agent never sees a password or code.

After login, the browsing tools call Toledo's Blackboard Learn REST API
(`https://ultra.edu.kuleuven.cloud/learn/api/public/...`) with the browser's session cookies, so
they return clean JSON instead of scraped HTML.

## Scope

In scope (read-only): the courses you are enrolled in and everything inside them (documents,
files, links, videos, assignments with their deadlines), announcements, the Toledo calendar, and the
lecture timetable from KU Loket.

Out of scope on purpose: grades and feedback, the ISP, the IER/exam schedule, and the rest of KU Loket.
The server instructions tell the agent to send the user to Toledo/KU Loket in a browser for those.
The KU Loket access is hard-limited to the timetable OData service (`ZC_EP_SCHEDULE_SRV`), and exam events
(`EXA`) are filtered out on the server.

## Tools

| Tool | What it does |
| --- | --- |
| `login_start` | Starts a QR login and returns the login-page link (plus the QR image). Says so if you are already logged in. |
| `login_status` | Session state; `wait_seconds` (max 55) blocks until a pending login finishes. |
| `list_courses` | Your courses, most recently accessed first. Optional `query`, `include_unavailable`. |
| `get_course` | One course's details. |
| `list_contents` | A course's content tree, one level at a time. Each item has a `kind` (folder, document, file, link, course link, video, video gallery, assignment, external tool) and a `toledoUrl` deep link. |
| `get_content` | One item: text (Ultra document text inlined), attachments, embedded files (`file_ref`), assignment instructions and due date, course-link targets. |
| `read_file` | Download a file (attachment or embedded) and return its text (PDF, PPTX, DOCX, XLSX, plain text) or the raw file as an MCP resource. |
| `find` | Search a whole course by text and/or kind (e.g. all videos, all assignments). |
| `list_announcements` | One course's announcements, or the newest across all courses. |
| `calendar` | Deadlines and course events from the Toledo calendar. |
| `kuleuven_timetable` | Lecture timetable (uurrooster) from KU Loket, without exams. |
| `logout` | Ends the session and closes its browser. |

With `SESSION_SCOPE=thread` every tool except `login_start` also takes a required `session` argument (the
token `login_start` returned).

## Session rules

- **One Toledo session per user (bearer token), not per MCP connection.** Reconnecting or starting
  a new chat reuses the login instead of asking for a new QR scan. (With `SESSION_SCOPE=thread` it is one
  session per `login_start` token instead; see "Session scope".)
- **Idle timeout:** the session and its browser context close after `IDLE_TIMEOUT_MINUTES` (default 30)
  without a tool call. `logout` closes it immediately.
- **Keepalive:** while logged in, the server pings `/users/me` every `KEEPALIVE_MINUTES` (default 5).
- **Silent re-login:** if Blackboard's own session lapses, the server replays SAML in the same
  browser. That works without a QR for as long as the KU Leuven IdP session lives (4 to 12 hours, tied to
  the server's IP). After that, the tools return "session expired, call `login_start`".
- By default nothing is written to disk and restarting logs everyone out. With `PERSIST_SESSIONS_DIR`
  set, each user's cookie jar is saved there (mode 0600) so a restart does not need a new scan while
  the SSO session lives. The file is deleted on logout and on idle timeout.

## Multiple users

Each token (later: each OAuth user) gets its own browser context (separate cookie jar), its own login
links and its own saved session file. Two rules stop one user's Toledo from reaching another user:

1. **Pin:** `MCP_AUTH_TOKENS="me:<token>:r0123456"` binds a user to one KU Leuven account. Without a pin,
   the first account that logs in is pinned for the life of the process.
2. **One owner per account:** a KU Leuven account can belong to only one MCP user. If you scan your
   friend's QR with your phone, the login is refused.

## Run locally

```bash
npm install
npx playwright install chromium
MCP_AUTH_TOKENS="me:$(openssl rand -hex 32)" npm run dev
```

Try it with the bundled CLI client:

```bash
export MCP_TOKEN=<the token you set>
node scripts/call.mjs list
node scripts/call.mjs login_start          # open the printed link and scan
node scripts/call.mjs login_status '{"wait_seconds":45}'
node scripts/call.mjs list_courses
node scripts/call.mjs list_contents '{"course_id":"_12345_1"}'
```

Check the HTML-to-text conversion: `npm test`. Walk every course through the tools and report
problems: `MCP_TOKEN=... node scripts/crawl.mjs report.json`.

Set `DEBUG_TOOLS=true` (development only) to add `debug_api_get`, `debug_browse` and
`debug_fetch` for exploring new endpoints.

## Run with Docker

```bash
cp .env.example .env     # set MCP_AUTH_TOKENS and PUBLIC_BASE_URL
docker compose up -d --build
```

The compose file binds to `127.0.0.1:8787`. Put an HTTPS reverse proxy (Caddy, Traefik, a Cloudflare
Tunnel) in front and set `PUBLIC_BASE_URL` to that domain, because users open the login page from their
phone.

## Authentication

The server does not run an OAuth server itself. It maps every request to a **user id** and gives
each user id its own isolated Toledo session (browser context, login links, saved cookies).
`AUTH_MODE` picks how the user id is found:

| Mode | User id comes from | Use when |
| --- | --- | --- |
| `token` | `MCP_AUTH_TOKENS="me:<token>,friend:<token>"`, sent as `Authorization: Bearer <token>` | Claude Code, simple setups |
| `header` | A header set by an authenticating proxy (`AUTH_HEADER`, default `x-forwarded-user`) | oauth2-proxy, Traefik forward-auth, agentgateway with claim-to-header |
| `jwt` | A claim (`AUTH_JWT_CLAIM`, default `sub`) of the bearer JWT, after the server verified it (see below) | agentgateway / any gateway doing MCP OAuth |
| `none` | Always the same user | Local, single-user only |

In `jwt` mode the server checks every token itself, so a made-up token is rejected even if something
other than the gateway can reach the container:

- the **signature**, against the public keys the issuer publishes (JWKS). The keys are fetched once,
  cached, and fetched again when a token names a key the server does not know (key rotation);
- the **issuer** (`iss`) must equal `JWT_ISSUER`;
- the **audience** (`aud`) must contain one of `JWT_AUDIENCE` (your OAuth client ID);
- the **expiry** (`exp`) must be present and not passed (30 s clock tolerance).

The JWKS URL is found through the issuer's OpenID discovery document
(`<JWT_ISSUER>/.well-known/openid-configuration`); set `JWT_JWKS_URL` to skip discovery. For authentik:

```bash
AUTH_MODE=jwt
JWT_ISSUER=https://auth.example.com/application/o/toledo-mcp/   # the provider's "Issuer", trailing slash included
JWT_AUDIENCE=<client ID of the authentik provider>
# JWT_JWKS_URL=https://auth.example.com/application/o/toledo-mcp/jwks/
```

In `header` mode the server trusts its caller. Make sure it is only reachable through the proxy, and
optionally set `PROXY_SECRET` so the proxy must also send `x-proxy-secret` (also works in `jwt` mode).

For OAuth clients like claude.ai the MCP endpoint must advertise its authorization server
(RFC 9728). If your gateway does not do this, set `OAUTH_AUTHORIZATION_SERVERS` (and optionally
`OAUTH_RESOURCE`): the server then serves `/.well-known/oauth-protected-resource` and adds
`resource_metadata` to its 401 responses.

Optional `ACCOUNT_PINS="userId:r0123456"` restricts a user id to one KU Leuven account. By default
any account may log in under any user id (e.g. a sibling checking their own Toledo through your client);
sessions of different user ids never mix.

### Session scope (`SESSION_SCOPE`)

`AUTH_MODE` decides who the caller is; `SESSION_SCOPE` decides what a Toledo session belongs to.
Every combination works.

| Scope | A Toledo session belongs to | Effect |
| --- | --- | --- |
| `user` (default) | The user id | All of a user's chats share one login; a new chat needs no new QR scan. |
| `thread` | One `login_start` token (of that user id) | Every chat logs in on its own. |

With `SESSION_SCOPE=thread`, every `login_start` called without a `session` argument creates a new
Toledo session and returns a random **session token** (`tls_...`). The agent must pass that token as
the `session` argument to every other tool (`login_status`, `list_courses`, ..., `logout`); it is what
picks the Toledo account a call works on. The token belongs to one chat: a second chat, or a second
agent asked the same question, logs in again with its own QR scan. That is the trade-off of this scope.

- Nothing is written to disk: `PERSIST_SESSIONS_DIR` is ignored, so a restart logs every chat out.
- The server keeps only a SHA-256 hash of each token, bound to the user id: a token is useless under
  another user id. A token stops working on `logout`, after `IDLE_TIMEOUT_MINUTES` without a call,
  and on restart; the tools then tell the agent to call `login_start` again.
- `login_start` with an existing `session` retries or checks that session's login (same token).
- `ACCOUNT_PINS` still apply per user id.
- With `AUTH_MODE=none` anyone who can reach `/mcp` can start logins (each still needs its own QR
  approval). Use `token`, `header` or `jwt` to limit who may use the server.
- `MAX_SESSIONS` (default 50, any scope) caps the open sessions, since each one is a browser context.
- In the in-chat login view (MCP Apps) the token travels in the tool result, so the view keeps
  refreshing the QR without the agent's help.

### Behind a gateway (example: agentgateway + authentik)

- Route `https://api.example.com/mcp/toledo` to the container's `/mcp` (agentgateway does the OAuth
  dance with authentik) and run with `AUTH_MODE=jwt`, `JWT_ISSUER` and `JWT_AUDIENCE`. The gateway
  passes the token through unchanged, and the server validates it again.
- Route `https://api.example.com/mcp/toledo/login/*` to the container's `/login/*` **without**
  authentication: users open it in a phone browser. Each link is random, single-attempt and only
  shows a QR that the user approves on their own phone.
- Set `PUBLIC_BASE_URL=https://api.example.com/mcp/toledo` so login links point there.

## In-chat login (MCP Apps)

In clients that support [MCP Apps](https://modelcontextprotocol.io/extensions/apps) (claude.ai,
Claude Desktop, ChatGPT, VS Code Copilot, ...), `login_start` also renders a small login view in
the chat: the live QR code, a button that opens the KU Leuven Authenticator on the same phone, and a
confirmation once the login succeeds. The view runs in the client's sandbox without network access and
refreshes through the app-only `login_qr` tool. Other clients get the same link and QR image as
before.

## Connect a client

Claude Code (token mode):

```bash
claude mcp add --transport http toledo https://toledo-mcp.example.com/mcp \
  --header "Authorization: Bearer <token>"
```

claude.ai: add a custom connector with the public MCP URL. It discovers the authorization server
through the protected-resource metadata (from your gateway or `OAUTH_AUTHORIZATION_SERVERS`).

## Security notes

- The `/mcp` endpoint requires an identity (see Authentication). The `/login/<id>` page uses a random
  id that is rotated for every attempt. It only shows a QR that **you** approve on your own phone.
- Only approve an Authenticator prompt you started yourself. The prompt shows the server's location, not yours.
- All tools are read-only. Toledo content is returned with a note telling the model to treat it as data
  (prompt-injection mitigation), but treat agent output based on course content with care.
- KU Leuven's ICT code forbids sharing your password or letting others use your login. This server never
  handles passwords and each user approves their own login. Keep it personal and low-volume.

## Verified against the live Toledo (Dec 2026)

- QR login headless, locally and in the Docker image, takes about 15 s from QR to approval.
- Cookie-authenticated public REST API: `users/me`, `users/{id}/courses?expand=course`, `v3/courses/{id}`,
  `contents`, `contents/{id}/children`, `contents/{id}/attachments`, `announcements`.
- Logout and the idle timeout close the browser context.
- **Not yet observed:** keepalive and silent re-login after Blackboard's own session lapses (needs a
  session left running for hours).

## Not done yet / next steps

- Downloading attachments (PDFs, slides) as MCP resources.
- Grades, calendar, Ultra-specific content (documents with blocks), Kaltura recordings.
- Tests against recorded API fixtures, and a check that the IdP selectors still match.
