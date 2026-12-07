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

For a fresh local setup, install the official PostgreSQL 18 Windows binaries under `.local-postgres/pgsql` in the project root (bin, lib, and share). The initialization script creates a dedicated cluster on loopback port 55432, a development database, two database roles and randomly generated local credentials. Run from the root in PowerShell before creating database environment files.

```powershell
.\server\scripts\init-local-postgres.ps1
npm.cmd run db:generate -w server
npm.cmd run db:migrate -w server
npm.cmd run db:test -w server
```

For an existing cluster, provision a database owned by a migration login and create a restricted login named `resolveiq_app`. Give that login database connection rights. Set DATABASE_URL in server/.env for the application and separately in server/.env.migrate for migrations. Keep both files private. Run the three npm commands above.

The migration role creates tables and policies. The restricted application role reads its organization and manages its settings. Server code passes a trusted workspace ID to withWorkspace for one transaction. Missing context grants access to zero workspace rows. A later authentication layer must verify membership before choosing that ID.

The integration test creates two uniquely named, temporary workspaces, exercises the restricted login and removes only its own fixtures. Run it against a local development database. To restart or stop this project-local database:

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
