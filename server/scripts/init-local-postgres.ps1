$ErrorActionPreference='Stop'
$bin=(Resolve-Path '.local-postgres/pgsql/bin').Path
$base=(Resolve-Path '.local-postgres').Path
$data=Join-Path $base 'data'
$pwfile=Join-Path $base 'admin-password'
if ((Test-Path $pwfile) -or (Test-Path $data) -or (Test-Path server/.env) -or (Test-Path server/.env.migrate)) { throw 'Existing database or environment files; refusing to overwrite' }
function New-Password { ([guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N')) }
$adminPass=New-Password
$appPass=New-Password
$ownerPass=New-Password
[IO.File]::WriteAllText($pwfile,$adminPass)
& "$bin/initdb.exe" -D $data -U postgres --encoding=UTF8 --locale=C --auth=scram-sha-256 "--pwfile=$pwfile"
if ($LASTEXITCODE -ne 0) {throw 'initdb failed'}
Add-Content -LiteralPath "$data/postgresql.conf" -Value "`nlisten_addresses = '127.0.0.1'`nport = 55432"
& "$bin/pg_ctl.exe" -D $data -l "$base/postgres.log" -w start
if ($LASTEXITCODE -ne 0) {throw 'Database startup failed'}
$env:PGPASSWORD=$adminPass
@"
CREATE ROLE resolveiq_app LOGIN PASSWORD '$appPass';
CREATE ROLE resolveiq_migrate LOGIN PASSWORD '$ownerPass';
CREATE DATABASE resolveiq OWNER resolveiq_migrate;
REVOKE ALL ON DATABASE resolveiq FROM PUBLIC;
GRANT CONNECT ON DATABASE resolveiq TO resolveiq_app;
"@ | & "$bin/psql.exe" -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -p 55432 -U postgres -d postgres
if ($LASTEXITCODE -ne 0) {throw 'Role setup failed'}
[IO.File]::WriteAllText((Join-Path (Get-Location) 'server/.env'),"DATABASE_URL=postgresql://resolveiq_app:${appPass}@127.0.0.1:55432/resolveiq?connection_limit=1")
[IO.File]::WriteAllText((Join-Path (Get-Location) 'server/.env.migrate'),"DATABASE_URL=postgresql://resolveiq_migrate:${ownerPass}@127.0.0.1:55432/resolveiq")
