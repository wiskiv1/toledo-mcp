# toledo-mcp (prototype)

An MCP server that lets an AI agent browse your **KU Leuven Toledo** courses.

The server runs a headless Chromium. When the agent asks to log in, the server walks the KU Leuven
login flow up to the **KU Leuven Authenticator QR code** and gives the agent a link for **you** to
open. You scan the QR (or tap "open the app" on your phone) and approve. The agent never sees a password or code.

After login, the browsing tools call Toledo's Blackboard Learn REST API
(`https://ultra.edu.kuleuven.cloud/learn/api/public/...`) with the browser's session cookies, so
they return clean JSON instead of scraped HTML.

## Tools

| Tool | What it does |
| --- | --- |
| `toledo_login_start` | Starts a QR login and returns the login-page link (plus the QR image). Says so if you are already logged in. |
| `toledo_login_status` | Session state; `wait_seconds` (max 55) blocks until a pending login finishes. |
| `toledo_list_courses` | Your courses, most recently accessed first. Optional `query`, `include_unavailable`. |
| `toledo_get_course` | One course's details. |
| `toledo_list_contents` | A course's content tree, one level at a time (`parent_id` for folders/modules). |
| `toledo_get_content` | One item's text, link and file names. For an Ultra document (a folder whose text lives in a hidden `ultraDocumentBody` child) it inlines the text and lists the other children. Files embedded in the text show as `[file: name.pdf]`. |
| `toledo_list_announcements` | A course's announcements, newest first. |
| `toledo_logout` | Ends the session and closes its browser. |

## Session rules

- **One Toledo session per user (bearer token), not per MCP connection.** Reconnecting or starting
  a new chat reuses the login instead of asking for a new QR scan.
- **Idle timeout:** the session and its browser context close after `IDLE_TIMEOUT_MINUTES` (default 30)
  without a tool call. `toledo_logout` closes it immediately.
- **Keepalive:** while logged in, the server pings `/users/me` every `KEEPALIVE_MINUTES` (default 5).
- **Silent re-login:** if Blackboard's own session lapses, the server replays SAML in the same
  browser. That works without a QR for as long as the KU Leuven IdP session lives (4 to 12 hours, tied to
  the server's IP). After that, the tools return "session expired, call `toledo_login_start`".
- Nothing is written to disk. Restarting the container logs everyone out.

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
node scripts/call.mjs toledo_login_start          # open the printed link and scan
node scripts/call.mjs toledo_login_status '{"wait_seconds":45}'
node scripts/call.mjs toledo_list_courses
node scripts/call.mjs toledo_list_contents '{"course_id":"_12345_1"}'
```

Check the HTML-to-text conversion: `npm test`. Set `DEBUG_TOOLS=true` to add
`toledo_debug_api_get`, a raw GET of any `/learn/api/public` path, useful for exploring new endpoints.

## Run with Docker

```bash
cp .env.example .env     # set MCP_AUTH_TOKENS and PUBLIC_BASE_URL
docker compose up -d --build
```

The compose file binds to `127.0.0.1:8787`. Put an HTTPS reverse proxy (Caddy, Traefik, a Cloudflare
Tunnel) in front and set `PUBLIC_BASE_URL` to that domain, because users open the login page from their
phone.

## Connect a client

Claude Code:

```bash
claude mcp add --transport http toledo https://toledo-mcp.example.com/mcp \
  --header "Authorization: Bearer <token>"
```

Any client that can send a static `Authorization: Bearer` header works. claude.ai custom connectors
expect OAuth, which this prototype does not implement yet (see below).

## Security notes

- The `/mcp` endpoint requires a bearer token. The `/login/<id>` page uses a random id that is
  rotated for every attempt. It only shows a QR that **you** approve on your own phone.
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

- OAuth 2.1 so claude.ai connectors can use it.
- Downloading attachments (PDFs, slides) as MCP resources.
- Grades, calendar, Ultra-specific content (documents with blocks), Kaltura recordings.
- Tests against recorded API fixtures, and a check that the IdP selectors still match.
