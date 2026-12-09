# ResolveIQ

Phase 1 provides a local React interface and Express API. The startup page calls `/api/health` and displays the connection result. Health describes the API process only. The database setup and isolation checks are documented under Phase 2.

## Local setup in PowerShell

Use Node.js 22.22.1 or a compatible supported LTS release and npm 10 or later. Run commands from the repository root. Git was initialized with `git init -b main`.

```powershell
Set-Location (git rev-parse --show-toplevel)
npm.cmd ci
npm.cmd run dev
```

The initial dependency installation uses `npm.cmd install` to generate package-lock.json. Subsequent checkouts use `npm.cmd ci` with the committed lockfile. Open http://127.0.0.1:5173 and look for **Connected**. Leave the terminal open while developing. Press Ctrl+C to stop both processes.

## Configuration

Defaults work immediately. To customize them, copy the examples once from the root.

```powershell
if (!(Test-Path client/.env)) { Copy-Item client/.env.example client/.env }
if (!(Test-Path server/.env)) { Copy-Item server/.env.example server/.env }
```

Set PORT in server/.env and match that port in API_PROXY_TARGET in client/.env. Restart development after editing. Vite forwards browser requests under /api to Express. Keep private credentials on the server.

## Checks

With development running, open a second PowerShell terminal.

```powershell
Invoke-RestMethod http://127.0.0.1:3001/api/health
Invoke-RestMethod http://127.0.0.1:5173/api/health
```

Both should return service resolveiq-api and status ok. To run either workspace separately, use `npm.cmd run dev:client` or `npm.cmd run dev:server`.

Stop development before testing the compiled server on the same port.

```powershell
npm.cmd run build
npm.cmd start
```

The build type-checks both workspaces, bundles the client into client/dist and compiles the server into server/dist. The start command serves the compiled API. The client build is static and expects /api on the same origin when hosted.

## Layout

- client/src/App.tsx contains the startup screen. client/src/lib contains browser API calls.
- client/vite.config.ts configures React and the development proxy.
- server/src/index.ts configures the local HTTP server and health endpoint.
- The root package.json coordinates both npm workspaces. Each workspace declares its own application dependencies.

The root pins the official WebAssembly distribution of Rollup because Windows Application Control blocked the native Rollup module on this machine.

## Phase 2 database setup

The database foundation has two tables. An organization represents a workspace. Its settings row belongs to that organization through a foreign key. PostgreSQL enforces row-level security on both tables. The Express health endpoint continues to report process health independently.

## Isolated database commands

Repository migration and database fixture commands run only against
`resolveiq_stage3` on `127.0.0.1:55433`. The target guard checks the configured URL
before connecting, then verifies the live server, database marker and restricted
role before allowing migrations or fixture writes.

```powershell
npm.cmd run db:generate -w server
npm.cmd run db:status -w server
npm.cmd run db:migrate -w server
npm.cmd run db:test -w server
```

The isolated tooling reads `resolveiq-app.env` and `resolveiq-migrate.env`
from the ignored `.local-postgres/credentials` directory by default. To keep
using an existing private credential directory, set
`$env:RESOLVEIQ_ISOLATED_CREDENTIALS_DIR` in PowerShell to its path. Absolute
paths are accepted. Relative paths are resolved from the repository root.
Keep the files private. The regular application launch scripts continue to
read `server/.env`.

The migration role creates tables and policies. The restricted application role reads its organization and manages its settings. Server code passes a trusted workspace ID to withWorkspace for one transaction. Missing context grants access to zero workspace rows. A later authentication layer must verify membership before choosing that ID.

The integration test creates two uniquely named, temporary workspaces, exercises the restricted login and removes only its own fixtures. The legacy project-local PostgreSQL cluster on port 55432 is separate from these commands. Its existing start and stop commands are:

```powershell
.\.local-postgres\pgsql\bin\pg_ctl.exe -D .local-postgres/data -l .local-postgres/postgres.log -w start
.\.local-postgres\pgsql\bin\pg_ctl.exe -D .local-postgres/data -w stop
```

## Authentication and workspaces

The server needs a local JWT signing key as well as DATABASE_URL. Generate a
random key once if server/.env does not already have JWT_SECRET. Keep the key
private and reuse it between restarts so existing sessions stay valid.

```powershell
if (!(Select-String -LiteralPath server/.env -Pattern '^JWT_SECRET=' -Quiet)) {
    $key = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
    Add-Content -LiteralPath server/.env -Value "`nJWT_SECRET=$key"
}
npm.cmd run db:generate -w server
npm.cmd run db:migrate -w server
npm.cmd run dev
```

Open http://127.0.0.1:5173, register, then create a workspace. The creator is its
admin. Admins can update the workspace time zone and add already registered users
by email as agents or reporters. Agents and reporters can open workspaces they
belong to. Accounts added to a workspace can see it after signing in again or
reloading the page.

Passwords use bcrypt with a 12-character minimum and a 72-byte UTF-8 maximum.
The signed JWT is stored in an HTTP-only, SameSite cookie for 30 minutes. The
server checks its corresponding session in PostgreSQL on every protected
request. Signing out revokes that session. In production, use HTTPS and
NODE_ENV=production so the session cookie requires a secure connection.

Express verifies active membership and the required role before setting a
workspace ID for the database transaction. Membership queries are scoped to the
signed-in user. The existing organization and settings policies isolate the
selected workspace. Browser mutations use the same-origin API and require the
X-ResolveIQ-Request header.

```powershell
npm.cmd run db:test -w server
npm.cmd run db:test:auth -w server
```

Run both integration tests against the local development database. They create
and remove their own fixtures.

## Incident management

Select a workspace and open **New incident**. New incidents start **Open**, with
priority **P3**, category **Other**, and no assignee. Incident numbers start at
INC-0001 in each workspace.

Reporters can view their own incidents and post replies. Agents and Admins can
assign incidents to active staff, change priority and category, move incidents
through their lifecycle, and post internal notes. Resolving requires a summary.
Reopening returns the incident to In progress and requires a reason.

Use the activity panel to see status changes and other events. If somebody
saves an incident while you are editing, reload the incident to review their
changes before saving again.

Run the incident integration suite against the local development database:

```powershell
npm.cmd run db:migrate -w server
npm.cmd run db:test:incidents -w server
npm.cmd run db:test:auth -w server
npm.cmd run db:test -w server
npm.cmd run build
```

## AI provider foundation

ResolveIQ starts with AI disabled. Set AI_PROVIDER in server/.env to choose a
provider. This phase provides server-side configuration, response schemas, and
provider adapters. It does not add AI routes or send incident data at startup.

| Variable | Value |
| --- | --- |
| AI_PROVIDER | disabled (default), mock, or gemini |
| GEMINI_API_KEY | Required for gemini. Keep it in server/.env. REPLACE_WITH_YOUR_API_KEY is a placeholder only. |
| GEMINI_TEXT_MODEL | Required for gemini. Use a currently supported text model ID, such as gemini-3.5-flash-lite. |
| GEMINI_EMBEDDING_MODEL | Required for gemini configuration, reserved for a later stage. Example model ID is gemini-embedding-2. |
| GEMINI_TIMEOUT_MS | Optional whole number from 1 to 60000 milliseconds. Default is 10000. |

Set AI_PROVIDER=mock to select the deterministic development provider. The mock
needs no key and performs no network requests. Both disabled and mock ignore
Gemini-specific variables. Setting AI_PROVIDER=gemini requires all three
credential/model fields. Invalid configuration prevents the provider from
being created, while the API starts with a generic diagnostic.

Use an ignored server environment file for any actual credentials. The
provider sends only the validated title and description supplied by its
caller. The contracts reject extra fields. Gemini responses are advisory
drafts even when they pass validation. Live testing should use reviewed
synthetic text.

Run the provider suite from the repository root:

```powershell
npm.cmd run test:ai -w server
```

The suite injects provider responses and failures. It needs no Gemini key,
database connection, or paid service.

## AI categorization and priority

In local development, set AI_PROVIDER=mock in server/.env and restart the
server to try deterministic recommendations without a key. Open an incident
as an Agent or Admin and choose **Generate recommendations**. Category and
priority are independent drafts. Accept the suggestion, edit it before
accepting, or reject it. Reviews are visible to staff in the incident's AI
panel. Generate again if the source incident changes.

Each uncached generation makes two bounded provider calls. The endpoint permits
one generation in flight per workspace and four per server instance. Retry
after an in-flight request completes. Normal incident operations remain
available when the provider is disabled or returns an error.

For live Gemini, the server requires explicit approval of reviewed synthetic
incident text. GEMINI_APPROVED_INPUTS is a comma-separated list of
workspace-uuid:incident-uuid:sha256-hex entries. Compute each digest from the
UTF-8 serialization JSON.stringify([title, description]) using the exact
stored title and description. Changing either field requires a new approval.
Leave this setting empty to block live incident-text submission.

Run the synthetic local integration suite after applying the forward migration:

```powershell
npm.cmd run db:migrate -w server
npm.cmd run db:test:ai -w server
```

## Similar incident search

Agents and Admins can send `GET /api/workspaces/:workspaceId/incidents/:incidentId/ai/similar`
with their session cookie and `X-ResolveIQ-Request: 1`. The search uses the local
deterministic mock on the source title and description. A GET can populate its
embedding cache. HEAD returns `405` and leaves the cache alone.

Search ranks up to five matches from a bounded pool of eligible cached embeddings
in the active workspace. `SIMILAR_INCIDENT_CANDIDATE_LIMIT` defaults to 100 and
accepts integers from 5 to 250. Candidates are selected in incident ID order
after filtering for the current model, input format, and text fingerprint. Exact
cosine ranking on that pool can miss a better match outside it. An incident with
no current embedding cannot appear, so a workspace with an empty cache returns
an empty list. Searching from an incident makes its embedding available for
future searches. The endpoint does not backfill the workspace.

Each server process permits 12 requests per minute and one in-flight search per
signed-in account across all workspaces, with at most four searches running in
the process. Limits include requests denied after the rate check. A limit
returns a generic `429`.

The final transaction locks the source and revalidates the session under a shared row
lock. It then reads active staff membership again and checks the source version
and fingerprint before any cache write. The fresh membership read under those
locks is the authorization point. A session revocation that commits before the
session check is denied. The check does not guarantee against changes after the
authorization transaction finishes. Its last query reads candidate summaries and
matching embeddings together, so edits committed while the search waited for
the locks are visible. Results reflect that query's snapshot. Cosine scoring
runs after the transaction releases its locks.

Run the synthetic regression suite against the guarded isolated database:

```powershell
npm.cmd run db:test:similar -w server
```

## Embedding backfill

Sign in as a workspace Admin, select the workspace, and expand **Embedding
backfill** below the workspace settings. Use reviewed synthetic or development
incidents. Backfill uses the deterministic local mock and is independent of the
AI triage provider setting.

1. Opening the panel loads the workspace's open job or offers **Continue
   remaining incidents** for its latest completed checkpoint with work left.
   Choose **Start new sweep** when there is no saved backfill to resume.
   **Refresh status** shows progress without advancing the job.
2. Choose **Prepare review batch**. Read the displayed titles and descriptions,
   then select only the incidents whose text you approve. Choose **Approve
   selected text** or **Skip selected**. If the text changes, refresh the job,
   prepare the batch again, and review the current text. Review tokens stay in
   the open panel and are bound to the reviewed revision and your session.
3. Choose **Process approved batch** to refresh the cache. Wait for any retry
   delay to pass, refresh status, then choose **Retry due items**. Terminal
   failures remain in the job summary. A new sweep can review those incidents
   again.
4. Repeat the review and processing steps as needed. Use **Continue remaining
   incidents** if the job reaches its scan limit. If a stopped batch left a
   finished scan open with no work remaining, use **Finish backfill**.

Closing the panel, reloading the browser, or restarting the server leaves
progress in place. Reopen the panel to recover it. A continuation starts at the
saved cursor and keeps the original incident watermark. An open job takes
precedence. The latest completed sweep supersedes older checkpoints, and
cancelled or expired jobs are never returned as continuations. If a batch still holds a lease,
wait for it to finish or expire, then refresh. To stop a job, choose **Cancel
backfill** and confirm. Embeddings already saved remain available for search.

The server inspects at most 20 incidents per planning request, reviews or
processes up to 10 at a time, and scans up to 250 incidents per job. Backfill
mutation requests are limited to six per minute per account and workspace in a
server process. Wait before retrying if the panel reports a request limit.

Run the mocked frontend suite from the repository root:

```powershell
npm.cmd run test:backfill -w client
```

The suite does not start a backend or connect to PostgreSQL.
