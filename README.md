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
