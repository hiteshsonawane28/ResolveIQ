#requires -Version 7.0
$ErrorActionPreference = 'Stop'

function Assert-ProbeProtectedPath([string]$Path, [string]$Anchor) {
    $trusted = @(
        'S-1-5-18', 'S-1-5-32-544',
        'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'
    )
    $cursor = [IO.Path]::GetFullPath($Path)
    $anchorPath = [IO.Path]::GetFullPath($Anchor)
    if ($cursor -ine $anchorPath -and
        -not $cursor.StartsWith($anchorPath + '\', [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Probe path is outside the protected location.'
    }
    $writeMask = [int64]0x50000000 -bor [int64](
        [Security.AccessControl.FileSystemRights]'Write, Delete, DeleteSubdirectoriesAndFiles, ChangePermissions, TakeOwnership'
    )
    while ($true) {
        $item = Get-Item -LiteralPath $cursor -Force
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Probe reparse point rejected.' }
        $acl = Get-Acl -LiteralPath $cursor
        if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trusted) {
            throw 'Probe path owner rejected.'
        }
        foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
            if ($rule.AccessControlType -eq 'Allow' -and
                -not ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -and
                $rule.IdentityReference.Value -notin $trusted -and
                ([int64]$rule.FileSystemRights -band $writeMask)) {
                throw 'Probe path is writable outside the provisioning boundary.'
            }
        }
        if ($cursor -ieq $anchorPath) { break }
        $cursor = [IO.Path]::GetDirectoryName($cursor)
    }
}

function Assert-ProbeBundle {
    param([string]$Anchor, [string]$Launcher,
          [scriptblock]$Protect = ${function:Assert-ProbeProtectedPath},
          [scriptblock]$FileHash = { param($Path) (Get-FileHash -Algorithm SHA256 -LiteralPath $Path).Hash },
          [scriptblock]$Version = { param($Path) [Diagnostics.FileVersionInfo]::GetVersionInfo($Path).ProductVersion })
    $root = Join-Path $Anchor 'ResolveIQ-Neon-Probe'
    $launcherPath = Join-Path $root 'server/scripts/invoke-migration-session-probe.ps1'
    if ([IO.Path]::GetFullPath($Launcher) -ine [IO.Path]::GetFullPath($launcherPath)) {
        throw 'Probe launcher path not approved.'
    }
    $manifestPath = Join-Path $root 'probe-trust.json'
    & $Protect $manifestPath $Anchor
    $manifest = Get-Content -Raw -LiteralPath $manifestPath | ConvertFrom-Json -AsHashtable
    if ($manifest.nodeVersion -cne 'v22.24.0' -or $manifest.nodeSha256 -cnotmatch '^[0-9a-f]{64}$') {
        throw 'Independently provisioned Node trust is required.'
    }
    $node = Join-Path $root 'node.exe'
    & $Protect $node $Anchor
    if ((& $FileHash $node) -ine $manifest.nodeSha256 -or (& $Version $node) -cne '22.24.0') {
        throw 'Probe executable integrity or version rejected.'
    }

    $code = @(
        'server/scripts/invoke-migration-session-probe.ps1',
        'server/scripts/migration-session-probe-live.mjs',
        'server/scripts/migration-session-probe.mjs',
        'server/scripts/migrate-hosted-db.mjs',
        'server/config/hosted-db-target.json'
    )
    if ($manifest.files -isnot [Collections.IDictionary] -or $manifest.files.Count -ne $code.Count) {
        throw 'Reviewed probe source manifest required.'
    }
    foreach ($relative in $code) {
        $path = Join-Path $root $relative
        & $Protect $path $Anchor
        $expected = $manifest.files[$relative]
        if ($expected -cnotmatch '^[0-9a-f]{64}$' -or (& $FileHash $path) -ine $expected) {
            throw 'Reviewed probe source rejected.'
        }
    }
    foreach ($relative in @(
        'server/prisma',
        'node_modules/@prisma/client/package.json',
        'node_modules/@prisma/client/runtime/library.js',
        'node_modules/.prisma/client/package.json',
        'node_modules/.prisma/client/index.js',
        'node_modules/.prisma/client/query_engine-windows.dll.node'
    )) {
        & $Protect (Join-Path $root $relative) $Anchor
    }
    return $node
}

function Read-ProbePassword {
    $password = Microsoft.PowerShell.Utility\Read-Host -Prompt 'Saved resolveiq_migrate password' -AsSecureString
    if ($password -isnot [Security.SecureString] -or $password.Length -eq 0) {
        if ($password -is [Security.SecureString]) { $password.Dispose() }
        throw 'Probe input cancelled or empty.'
    }
    return $password
}

function Write-ProbeFrame([Security.SecureString]$Password, [IO.Stream]$Pipe, [int]$TimeoutMs = 5000) {
    $characters = [char[]]::new($Password.Length)
    $pointer = [IntPtr]::Zero
    $bytes = $null
    $deadline = [Threading.CancellationTokenSource]::new($TimeoutMs)
    try {
        $pointer = [Runtime.InteropServices.Marshal]::SecureStringToGlobalAllocUnicode($Password)
        [Runtime.InteropServices.Marshal]::Copy($pointer, $characters, 0, $characters.Length)
        $bytes = [Text.UTF8Encoding]::new($false, $true).GetBytes($characters)
        if ($bytes.Length -eq 0 -or $bytes.Length -gt 4096) { throw 'Probe input length rejected.' }
        $header = [byte[]]@(82, 73, 81, 49, 0, 0, ($bytes.Length -shr 8), ($bytes.Length -band 255))
        $marker = [byte[]]@(82, 85, 78, 33)
        $clock = [Diagnostics.Stopwatch]::StartNew()
        foreach ($part in @($header, $bytes, $marker)) {
            $deadline.Token.ThrowIfCancellationRequested()
            $write = $Pipe.WriteAsync($part, 0, $part.Length, $deadline.Token)
            $remaining = [int][Math]::Max(1, $TimeoutMs - $clock.ElapsedMilliseconds)
            if (-not $write.Wait($remaining)) { throw 'Probe input delivery timed out.' }
        }
    } finally {
        $deadline.Cancel()
        $deadline.Dispose()
        if ($bytes) { [Array]::Clear($bytes, 0, $bytes.Length) }
        [Array]::Clear($characters, 0, $characters.Length)
        if ($pointer -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeGlobalAllocUnicode($pointer) }
        $Password.Dispose()
    }
}

function Read-ProbeLine {
    param([IO.Stream]$Pipe, [int]$Limit, [int]$TimeoutMs, [switch]$AllowEof,
          $FirstRead, [byte[]]$FirstByte)

    $clock = [Diagnostics.Stopwatch]::StartNew()
    $byte = [byte[]]::new(1)
    $line = [Text.StringBuilder]::new()
    while ($line.Length -le $Limit) {
        $remaining = $TimeoutMs - $clock.ElapsedMilliseconds
        if ($remaining -le 0) { throw 'Probe response timed out.' }
        if ($null -ne $FirstRead) {
            $read = $FirstRead
            $byte = $FirstByte
            $FirstRead = $null
        } else {
            $read = $Pipe.ReadAsync($byte, 0, 1)
        }
        if (-not $read.Wait([int]$remaining)) { throw 'Probe response timed out.' }
        if ($read.Result -eq 0) {
            if ($AllowEof -and $line.Length -eq 0) { return $null }
            throw 'Probe response ended early.'
        }
        if ($byte[0] -eq 10) { return $line.ToString() }
        if ($byte[0] -lt 32 -or $byte[0] -gt 126) { throw 'Probe response rejected.' }
        $null = $line.Append([char]$byte[0])
    }
    throw 'Probe response exceeded its limit.'
}

function Read-ProbeResult([string]$Line, [int]$ExitCode) {
    $document = [System.Text.Json.JsonDocument]::Parse($Line)
    try {
        $root = $document.RootElement
        $fields = @($root.EnumerateObject())
        if ($fields.Count -ne 1) { throw 'Probe response envelope rejected.' }
        if ($fields[0].Name -ceq 'error' -and $ExitCode -eq 1) {
            $code = $fields[0].Value.GetString()
            if ($code -cnotin @(
                'preflight rejected', 'initialization failed', 'client version rejected',
                'read-only probe failed', 'disconnect failed'
            )) { throw 'Probe failure code rejected.' }
            return @{ error = $code }
        }
        if ($fields[0].Name -cne 'row' -or $ExitCode -ne 0) { throw 'Probe response envelope rejected.' }
        $row = $fields[0].Value
        $expected = @(
            'database_name', 'session_role', 'effective_role', 'search_path', 'current_schema',
            'effective_schemas', 'server_version', 'server_version_num', 'read_only'
        )
        $actual = @($row.EnumerateObject() | ForEach-Object Name)
        if ($actual.Count -ne $expected.Count -or (Compare-Object $expected $actual -CaseSensitive)) {
            throw 'Probe result fields rejected.'
        }
        $version = $row.GetProperty('server_version_num').GetInt32()
        $versionText = $row.GetProperty('server_version').GetString()
        $path = $row.GetProperty('search_path').GetString()
        $schemas = @($row.GetProperty('effective_schemas').EnumerateArray() | ForEach-Object { $_.GetString() })
        if ($row.GetProperty('database_name').GetString() -cne 'neondb' -or
            $row.GetProperty('session_role').GetString() -cne 'resolveiq_migrate' -or
            $row.GetProperty('effective_role').GetString() -cne 'resolveiq_migrate' -or
            $row.GetProperty('current_schema').GetString() -cne 'public' -or
            -not $row.GetProperty('read_only').GetBoolean() -or $version -lt 180000 -or $version -ge 190000 -or
            $versionText -cne ('18.' + ($version % 10000)) -or
            $schemas.Count -ne 2 -or $schemas[0] -cne 'pg_catalog' -or $schemas[1] -cne 'public' -or
            $path -cnotin @('public', '"public"', '"$user", public', 'pg_catalog, public', 'pg_catalog, "public"')) {
            throw 'Probe result values rejected.'
        }
        return @{ row = [ordered]@{
            database_name = 'neondb'
            session_role = 'resolveiq_migrate'
            effective_role = 'resolveiq_migrate'
            search_path = $path
            current_schema = 'public'
            effective_schemas = $schemas
            server_version = $versionText
            server_version_num = $version
            read_only = $true
        } }
    } finally {
        $document.Dispose()
    }
}

function Invoke-ProbeSession {
    param([scriptblock]$StartWorker, [scriptblock]$Prompt, [int]$ReadyMs = 5000,
          [int]$WriteMs = 5000, [int]$WorkerMs = 25000, [int]$GraceMs = 2000)
    $child = $null
    $password = $null
    $outcome = @{ error = 'probe failed or cancelled' }
    try {
        $child = & $StartWorker
        $stdout = $child.StandardOutput.BaseStream
        $stderr = $child.StandardError.BaseStream
        $errorByte = [byte[]]::new(1)
        $errorRead = $stderr.ReadAsync($errorByte, 0, 1)
        $ready = Read-ProbeLine $stdout 17 $ReadyMs
        if ($ready -cne 'RIQ-PROBE-READY-1' -or $child.HasExited -or $errorRead.IsCompleted) {
            throw 'Probe readiness rejected.'
        }
        $firstByte = [byte[]]::new(1)
        $firstRead = $stdout.ReadAsync($firstByte, 0, 1)
        if ($firstRead.IsCompleted) { throw 'Unexpected output before the prompt.' }
        $password = & $Prompt
        if ($password -isnot [Security.SecureString] -or $child.HasExited -or
            $errorRead.IsCompleted -or $firstRead.IsCompleted) {
            throw 'Probe cancelled before handoff.'
        }

        $clock = [Diagnostics.Stopwatch]::StartNew()
        Write-ProbeFrame $password $child.StandardInput.BaseStream $WriteMs
        $child.StandardInput.Close()
        $remaining = [int][Math]::Max(1, $WorkerMs - $clock.ElapsedMilliseconds)
        $line = Read-ProbeLine $stdout 2048 $remaining -FirstRead $firstRead -FirstByte $firstByte
        $remaining = [int][Math]::Max(1, $WorkerMs - $clock.ElapsedMilliseconds)
        if (-not $child.WaitForExit($remaining) -or $clock.ElapsedMilliseconds -gt $WorkerMs) {
            throw 'Probe close deadline expired.'
        }
        $remaining = [int][Math]::Max(1, $WorkerMs - $clock.ElapsedMilliseconds)
        if (-not $errorRead.Wait($remaining) -or $errorRead.Result -ne 0 -or
            $null -ne (Read-ProbeLine $stdout 0 $remaining -AllowEof)) { throw 'Unexpected probe output.' }
        if ($clock.ElapsedMilliseconds -gt $WorkerMs) { throw 'Probe close deadline expired.' }
        $outcome = Read-ProbeResult $line $child.ExitCode
    } catch {
        # Return only the fixed operational failure. Never relay raw exceptions or stderr.
    } finally {
        if ($null -ne $password) { $password.Dispose() }
        if ($null -ne $child) {
            if (-not $child.HasExited) {
                try { $child.Kill($true) } catch {}
                if (-not $child.WaitForExit($GraceMs)) {
                    [Console]::Error.WriteLine('worker termination unconfirmed')
                    $outcome = @{ error = 'worker termination unconfirmed' }
                    # Stay responsible for the process. Do not detach or report success.
                    $child.WaitForExit()
                }
            }
            $child.Dispose()
        }
    }
    return $outcome
}

try {
    if ($args.Count -ne 0 -or $Host.Name -cne 'ConsoleHost' -or
        -not [Environment]::UserInteractive -or [Console]::IsInputRedirected) {
        throw 'An interactive console without arguments is required.'
    }
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    try {
        $principal = [Security.Principal.WindowsPrincipal]::new($identity)
        if ($identity.User.Value -eq 'S-1-5-18' -or
            $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
            throw 'Use a non-elevated operator session.'
        }
    } finally { $identity.Dispose() }

    $node = Assert-ProbeBundle -Anchor ([Environment]::GetFolderPath('ProgramFiles')) -Launcher $PSCommandPath
    $worker = Join-Path $PSScriptRoot 'migration-session-probe-live.mjs'
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = $node
    $start.ArgumentList.Add($worker)
    $start.WorkingDirectory = Split-Path -Parent $PSScriptRoot
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardInput = $true
    $start.StandardInputEncoding = [Text.UTF8Encoding]::new($false, $true)
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.EnvironmentVariables.Clear()
    $start.EnvironmentVariables['SystemRoot'] = [Environment]::GetFolderPath('Windows')

    $result = Invoke-ProbeSession -StartWorker { [Diagnostics.Process]::Start($start) } -Prompt ${function:Read-ProbePassword}
    [Console]::Out.WriteLine(($result | ConvertTo-Json -Depth 4 -Compress))
    if ($result.ContainsKey('error')) { exit 1 }
    exit 0
} catch {
    [Console]::Error.WriteLine('Probe preflight rejected or cancelled.')
    exit 1
}
