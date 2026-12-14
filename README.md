# ResolveIQ

ResolveIQ is a workspace-based IT help desk portfolio project. It brings incident intake, staff queues, assignment, and incident history into one interface. AI can suggest a category and priority, and a staff member decides whether to apply either suggestion.

## What works today

| Role | Typical workflow |
| --- | --- |
| Reporter | Submit an incident, view its progress, and add public replies. Reporters can see their own incidents and reporter-visible resolution summaries. |
| Agent | Triage and assign incidents, update their status, add internal notes, and review AI suggestions. Use the staff queues and workspace dashboard to see what needs attention. |
| Admin | Manage workspace settings and add registered users as Agents or Reporters. Admins also have the staff incident workflow and can review and run embedding backfill batches. |

- **Accounts and workspace membership.** Registration, sign-in, and sign-out use bcrypt password hashing, a JWT in an HttpOnly cookie, and a database-backed session that is checked on protected requests and revoked on sign-out.
- **Incident management.** Staff can assign, categorize, prioritize, resolve, and reopen incidents. Public replies, internal notes, and activity history follow role-based visibility rules. Version checks detect concurrent edits.
- **Staff dashboard and queues.** Workspace Overview shows current incident totals by status and active priority. The incident list offers **All incidents**, **Unassigned active**, and **My active** presets for staff.
- **AI-assisted triage.** Agents and Admins can generate category and priority recommendations and accept, edit and accept, or reject them. Suggestions require human review before they change the incident.
- **Similar incident search.** Staff can find up to five matches among a bounded set of current cached embeddings in their workspace. Search uses deterministic mock embeddings and cosine similarity. An incident without a current embedding cannot appear as a match.
- **Admin-controlled backfill.** Admins review incident text, approve it, and process it in batches. Progress is stored so an interrupted job can be resumed. The workflow advances through Admin actions.

## Architecture

| Area | Implementation |
| --- | --- |
| Frontend | React, TypeScript, and Vite in [`client/`](client). The browser uses relative `/api` requests, which Vite forwards to Express during local development. |
| Backend | Node.js, Express, and TypeScript in [`server/`](server). The REST API handles sessions, workspace permissions, incident workflows, and AI review actions. |
| Data | PostgreSQL and Prisma. The [schema](server/prisma/schema.prisma) and [migrations](server/prisma/migrations) define workspaces, incidents, activity, AI reviews, and backfill jobs. Embeddings are stored as PostgreSQL arrays. |
| Tenant isolation | The API verifies active workspace membership and role before scoped operations. Database context is transaction-local, and PostgreSQL row-level security (RLS) enforces access to tenant records. The application uses a restricted database role. |

## Local quick start

Run these steps from the root of a fresh checkout using Windows PowerShell. Use Git, Node.js 22.22.1 as the validated development version, npm 10 or later, and a separately provisioned PostgreSQL 18.7 instance for the isolated workflow below.

### 1. Install dependencies and generate Prisma Client

```powershell
npm.cmd ci
npm.cmd run db:generate -w server
```

The lockfile is committed. Prisma Client generation does not apply migrations.

### 2. Prepare the isolated local database

The guarded database commands expect PostgreSQL **18.7** on **`127.0.0.1:55433`**, with a separate database named **`resolveiq_stage3`**. Provision this database independently. This checkout does not include an automated bootstrap for this target. The legacy initializer and the database URL in the environment example refer to a different target. Use neither for this setup.

Before running database commands, verify these prerequisites with the administrator of the isolated instance.

- Create two password-authenticated logins, `resolveiq_migrate` and `resolveiq_app`. Use `resolveiq_migrate` to own the isolated database and apply migrations. Give `resolveiq_app` database connectivity and the restricted grants supplied by the migrations. Neither role should be a superuser or have `BYPASSRLS`, `CREATEDB`, `CREATEROLE`, or replication privileges. Keep the runtime role separate from the migration owner.
- Set the isolated database comment to the exact marker below. The [target guard](server/scripts/isolated-db.mjs) checks the comment, version, database, listener address, and role before allowing migration or fixture operations.

  ```text
  ResolveIQ Stage 3 isolated development: 5b98362f-3ebe-401e-9e65-b3b62335cf70
  ```

- Save the two guarded connection settings in `resolveiq-app.env` and `resolveiq-migrate.env`. Their default location is the ignored `.local-postgres/credentials/` directory. To use a different private directory, set `RESOLVEIQ_ISOLATED_CREDENTIALS_DIR` in PowerShell. Relative paths resolve from the repository root.
- Each credential file needs a `DATABASE_URL` for its matching role, pointing to `127.0.0.1:55433/resolveiq_stage3`. Percent-encode characters in the password that have special meaning in a URL. The guarded URLs must omit query parameters and fragments.

### 3. Create the local environment files and replace the JWT placeholder

```powershell
if (!(Test-Path -LiteralPath client/.env)) { Copy-Item client/.env.example client/.env }
if (!(Test-Path -LiteralPath server/.env)) { Copy-Item server/.env.example server/.env }
```

- In `server/.env`, **replace** the example `DATABASE_URL` with the same restricted application URL from `resolveiq-app.env`. The normal runtime reads `server/.env` separately from the guarded tooling.
- Run the command below locally to generate a random 32-byte signing secret as 64 hexadecimal characters. Replace the entire value after `JWT_SECRET=` in `server/.env` with that output. Keep one `JWT_SECRET` line, keep the value private, and retain it between restarts. If the file already has a real secret, keep it unless you intend to invalidate existing sessions.

  ```powershell
  node -p "require('node:crypto').randomBytes(32).toString('hex')"
  ```

- For the demo, set `AI_PROVIDER=mock` in `server/.env`. Triage is disabled by default, so this setting explicitly enables the local mock. **No live Gemini key is needed.** Similarity search and backfill use the local mock embedding provider independently of triage configuration.
- Keep the default API port `3001` and UI port `5173` for this walkthrough. If changing the API port, update both `PORT` in `server/.env` and `API_PROXY_TARGET` in `client/.env`.

### 4. Apply migrations to the isolated database and start

After the isolated instance, roles, and credential files are ready, check the migration status. On a newly provisioned database, unapplied migrations are expected. If the target guard fails, correct the isolated setup before continuing.

```powershell
npm.cmd run db:status -w server
npm.cmd run db:migrate -w server
npm.cmd run dev
```

Open [http://127.0.0.1:5173](http://127.0.0.1:5173). **API connection: Connected** indicates that Express is responding to the health request. To verify that the full local setup works, register an account, create a workspace, and submit a synthetic incident.

## Try the mock demo

1. Create a workspace and use a separate registered account as a Reporter. Add it from the workspace Admin account, then submit an incident as the Reporter.
2. Open the incident as an Agent or Admin. Assign it, add an internal note, and generate category and priority suggestions. Accept or reject a suggestion and inspect the activity history.
3. Open **Workspace overview** and try the staff queue presets. Resolve the incident with a reporter-visible summary, then check the Reporter view.
4. To demonstrate similar search, create several synthetic incidents with related titles and descriptions. An Admin can prepare, review, approve, and process an embedding batch. A cold cache can return no matches even when incidents exist.

## Development checks

```powershell
npm.cmd run test:incidents -w client
npm.cmd run test:dashboard -w client
npm.cmd run test:similar -w client
npm.cmd run test:backfill -w client
node --experimental-strip-types --test client/scripts/test-incident-detail-denials.mjs
npm.cmd run test:ai -w server
npm.cmd run build
```

The listed tests use synthetic or mocked data and require no database or live AI key. The build creates a static frontend bundle and compiles the server. `npm.cmd start` starts the compiled API only. The guarded database integration scripts in [`server/package.json`](server/package.json) are separate from these checks and create and clean up synthetic fixtures on the dedicated isolated target.

### Server startup modes

For local use, leave `NODE_ENV` unset or set it to `development`.
`test` is also accepted. Leave `RESOLVEIQ_HOSTED_RUNTIME` unset or set it to `0`
for local use. `RESOLVEIQ_HOSTED_RUNTIME=1` enables hosted URL checks in any
supported mode. `NODE_ENV=production` always enables those checks, including
when the hosted flag is `0`. Values are case-sensitive.

Run `npm run build -w server` before `npm start`. Startup verifies that the
compiled entry point and runtime guard match the last server build before
launching the API. Hosted runtime uses the pooled endpoint and restricted app
role. The migration wrapper requires the matching direct endpoint and
migration role. Both use the target pinned in
[`server/config/hosted-db-target.json`](server/config/hosted-db-target.json).

## Development status and limitations

- This is a local-development portfolio project. Hosted deployment is **not configured or verified**. The client expects a same-origin `/api` endpoint, and the current API listener binds to loopback. Vercel, Render, and Neon readiness has not been established.
- Mock triage demonstrates the review workflow. An optional Gemini text adapter exists with an explicit input approval gate. The demo neither needs nor enables it.
- Mock similarity demonstrates caching and ranking. It does not provide production-grade semantic search or guarantee that the closest incident in the workspace will appear in the bounded candidate set.
- SLA automation, notification delivery, and a knowledge base or RAG workflow are outside the current implementation.
