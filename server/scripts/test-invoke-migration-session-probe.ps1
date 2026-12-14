#requires -Version 7.0
$ErrorActionPreference = 'Stop'
$parseErrors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile(
    (Join-Path $PSScriptRoot 'invoke-migration-session-probe.ps1'), [ref]$null, [ref]$parseErrors)
if ($parseErrors.Count) { throw 'Launcher syntax error.' }
foreach ($definition in $ast.FindAll({
    param($node)
    $node -is [Management.Automation.Language.FunctionDefinitionAst]
}, $false)) {
    . ([scriptblock]::Create($definition.Extent.Text))
}

$script:passed = 0
function Test-Offline([string]$Name, [scriptblock]$Check) {
    & $Check
    $script:passed++
    "ok $script:passed - $Name"
}
function Assert-Failure([scriptblock]$Check, [string]$Expected) {
    try { & $Check; throw 'unexpected success' }
    catch { if ($_.Exception.Message -notlike "*$Expected*") { throw 'Failure assertion failed.' } }
}
function Assert-Condition([bool]$Condition) {
    if (-not $Condition) { throw 'Offline assertion failed.' }
}

$script:fakeNode = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$script:fakeWorker = @'
const mode = process.env.RESOLVEIQ_TEST_FIXTURE
const row = {
  database_name: 'neondb', session_role: 'resolveiq_migrate', effective_role: 'resolveiq_migrate',
  search_path: 'public', current_schema: 'public', effective_schemas: ['pg_catalog','public'],
  server_version: '18.7', server_version_num: 180007, read_only: true,
}
const line = () => JSON.stringify({row}) + '\n'
const hold = setInterval(() => {}, 1000)
if (mode === 'early') process.exit(1)
if (mode === 'malformed') process.stdout.write('BAD\n')
if (mode === 'oversized') process.stdout.write('x'.repeat(1000) + '\n')
if (mode === 'secret-ready') process.stdout.write('fake-secret-marker\n')
if (mode === 'stderr') process.stderr.write('fake-secret-marker\n')
if (!['missing','malformed','oversized','secret-ready'].includes(mode)) {
  setTimeout(() => process.stdout.write('RIQ-PROBE-READY-1\n'), mode === 'delayed' ? 1500 : 10)
}
const chunks = []
process.stdin.on('data', chunk => chunks.push(chunk))
process.stdin.on('end', () => {
  const bytes = Buffer.concat(chunks)
  if (bytes.length < 12 || bytes.toString('ascii', 0, 4) !== 'RIQ1' ||
      bytes.readUInt32BE(4) !== bytes.length - 12 ||
      bytes.toString('ascii', bytes.length - 4) !== 'RUN!') process.exit(1)
  if (mode === 'hang') return
  clearInterval(hold)
  if (mode === 'secret-result') process.stdout.write('fake-secret-marker\n')
  else if (mode === 'duplicate') process.stdout.write(line() + line())
  else if (mode === 'late-stderr') { process.stderr.write('fake-secret-marker\n'); process.stdout.write(line()) }
  else process.stdout.write(line())
})
'@

function Start-SyntheticWorker([string]$Mode) {
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = $script:fakeNode
    $start.ArgumentList.Add('-e')
    $start.ArgumentList.Add($script:fakeWorker)
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardInput = $true
    $start.StandardInputEncoding = [Text.UTF8Encoding]::new($false, $true)
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.EnvironmentVariables.Clear()
    $start.EnvironmentVariables['SystemRoot'] = [Environment]::GetFolderPath('Windows')
    $start.EnvironmentVariables['RESOLVEIQ_TEST_FIXTURE'] = $Mode
    $script:fakeChild = [Diagnostics.Process]::Start($start)
    return $script:fakeChild
}
function Get-SyntheticInput {
    $script:promptCalls++
    ConvertTo-SecureString 'offline-synthetic-input' -AsPlainText -Force
}
function Invoke-SyntheticRun([string]$Mode, [int]$ReadyMs = 5000, [int]$WorkerMs = 5000) {
    $script:promptCalls = 0
    Invoke-ProbeSession -StartWorker { Start-SyntheticWorker $Mode } -Prompt ${function:Get-SyntheticInput} -ReadyMs $ReadyMs -WorkerMs $WorkerMs
}

Test-Offline 'PowerShell entry uses the qualified no-echo prompt without executing it' {
    $definition = $ast.Find({
        param($node)
        $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -ceq 'Read-ProbePassword'
    }, $false)
    $command = $definition.Find({
        param($node)
        $node -is [Management.Automation.Language.CommandAst] -and
            $node.GetCommandName() -ceq 'Microsoft.PowerShell.Utility\Read-Host'
    }, $true)
    Assert-Condition ($null -ne $command -and $command.Extent.Text -match '-AsSecureString\b')
}
Test-Offline 'actual launcher framing and result validation work against the fixed fake worker' {
    $result = Invoke-SyntheticRun 'success'
    Assert-Condition ($script:promptCalls -eq 1 -and $result.row.read_only -eq $true)
}
foreach ($mode in @('missing','malformed','oversized','secret-ready','delayed','stderr','early')) {
    Test-Offline "rejected readiness does not prompt ($mode)" {
        $max = if ($mode -in @('missing','delayed')) { 500 } else { 5000 }
        $result = Invoke-SyntheticRun $mode $max
        Assert-Condition ($script:promptCalls -eq 0 -and $result.error -eq 'probe failed or cancelled')
    }
}
foreach ($mode in @('secret-result','duplicate','late-stderr','hang')) {
    Test-Offline "failure after handoff is redacted ($mode)" {
        $max = if ($mode -eq 'hang') { 250 } else { 5000 }
        $result = Invoke-SyntheticRun $mode 5000 $max
        Assert-Condition ($script:promptCalls -eq 1 -and $result.error -eq 'probe failed or cancelled')
    }
}
Test-Offline 'spawn failure does not prompt' {
    $script:promptCalls = 0
    $result = Invoke-ProbeSession -StartWorker { throw 'synthetic failure' } -Prompt ${function:Get-SyntheticInput}
    Assert-Condition ($script:promptCalls -eq 0 -and $result.error -eq 'probe failed or cancelled')
}
Test-Offline 'cancel before handoff sends no run frame' {
    $result = Invoke-ProbeSession -StartWorker { Start-SyntheticWorker 'success' } -Prompt { $null }
    Assert-Condition ($result.error -eq 'probe failed or cancelled')
}
Test-Offline 'Ctrl+C-like prompt cancellation fails closed' {
    $result = Invoke-ProbeSession -StartWorker { Start-SyntheticWorker 'success' } -Prompt {
        throw [OperationCanceledException]::new()
    }
    Assert-Condition ($result.error -eq 'probe failed or cancelled')
}
Test-Offline 'worker exiting before password handoff fails closed' {
    $result = Invoke-ProbeSession -StartWorker { Start-SyntheticWorker 'success' } -Prompt {
        $script:fakeChild.Kill($true)
        $script:fakeChild.WaitForExit()
        Get-SyntheticInput
    }
    Assert-Condition ($result.error -eq 'probe failed or cancelled')
}
Add-Type -TypeDefinition @'
using System.IO;
using System.Threading;
using System.Threading.Tasks;
public sealed class ResolveIqBlockedProbePipe : MemoryStream {
    public int WriteAttempts { get; private set; }
    public override Task WriteAsync(byte[] bytes, int offset, int count, CancellationToken cancellationToken) {
        WriteAttempts++;
        return Task.Delay(Timeout.Infinite, cancellationToken);
    }
}
'@
Test-Offline 'blocked write times out before it can send a run marker' {
    $secret = ConvertTo-SecureString 'offline-synthetic-input' -AsPlainText -Force
    $pipe = [ResolveIqBlockedProbePipe]::new()
    try {
        $clock = [Diagnostics.Stopwatch]::StartNew()
        try {
            Write-ProbeFrame $secret $pipe 50
            throw 'test mistakenly accepted a blocked pipe'
        } catch {
            if ($_.Exception.Message -eq 'test mistakenly accepted a blocked pipe') { throw }
        }
        Assert-Condition ($pipe.WriteAttempts -eq 1 -and $pipe.Length -eq 0 -and
            $clock.ElapsedMilliseconds -lt 3000)
    } finally {
        $secret.Dispose()
        $pipe.Dispose()
    }
}

Test-Offline 'unconfirmed termination is reported and the child remains supervised' {
    $fake = [pscustomobject]@{
        StandardOutput = @{ BaseStream = [IO.MemoryStream]::new() }
        StandardError = @{ BaseStream = [IO.MemoryStream]::new() }
        HasExited = $false; Killed = $false; WaitedForClose = $false; Disposed = $false
    }
    $fake | Add-Member ScriptMethod Kill { $this.Killed = $true; throw 'synthetic kill failure' }
    $fake | Add-Member ScriptMethod WaitForExit {
        param($Timeout)
        if ($null -ne $Timeout) { return $false }
        $this.WaitedForClose = $true
        $this.HasExited = $true
    }
    $fake | Add-Member ScriptMethod Dispose { $this.Disposed = $this.HasExited }
    $saved = [Console]::Error
    $sink = [IO.StringWriter]::new()
    try {
        [Console]::SetError($sink)
        $result = Invoke-ProbeSession -StartWorker { $fake } -Prompt { throw 'unexpected prompt' }
        Assert-Condition ($result.error -eq 'worker termination unconfirmed' -and
            $fake.Killed -and $fake.WaitedForClose -and $fake.Disposed -and
            $sink.ToString().Trim() -ceq 'worker termination unconfirmed')
    } finally {
        [Console]::SetError($saved)
        $sink.Dispose()
    }
}

$temp = Join-Path ([IO.Path]::GetTempPath()) ('resolveiq-trust-test-' + [guid]::NewGuid().ToString('N'))
try {
    $root = Join-Path $temp 'ResolveIQ-Neon-Probe'
    New-Item -ItemType Directory -Path $root | Out-Null
    $launcher = Join-Path $root 'server/scripts/invoke-migration-session-probe.ps1'
    $mockHash = 'a' * 64
    $files = @{
        'server/scripts/invoke-migration-session-probe.ps1' = $mockHash
        'server/scripts/migration-session-probe-live.mjs' = $mockHash
        'server/scripts/migration-session-probe.mjs' = $mockHash
        'server/scripts/migrate-hosted-db.mjs' = $mockHash
        'server/config/hosted-db-target.json' = $mockHash
    }
    $fixtureManifest = @{ nodeVersion = 'v22.24.0'; nodeSha256 = $mockHash; files = $files }
    $fixtureManifestPath = Join-Path $root 'probe-trust.json'
    $fixtureManifest | ConvertTo-Json | Set-Content -LiteralPath $fixtureManifestPath
    $trust = @{
        Anchor = $temp; Launcher = $launcher; Protect = { param($Path, $Anchor) }
        FileHash = { param($Path) $mockHash }; Version = { param($Path) '22.24.0' }
    }
    Test-Offline 'substituted PATH executable cannot select the executable' {
        $savedPath = $env:PATH
        try {
            $env:PATH = $temp
            Set-Content -LiteralPath (Join-Path $temp 'node.exe') -Value 'synthetic substitute'
            Assert-Condition ((Assert-ProbeBundle @trust) -ceq (Join-Path $root 'node.exe'))
        } finally { $env:PATH = $savedPath }
    }
    Test-Offline 'rejects wrong launcher path' {
        $bad = $trust.Clone(); $bad.Launcher = Join-Path $temp 'elsewhere.ps1'
        Assert-Failure { Assert-ProbeBundle @bad } 'path not approved'
    }
    Test-Offline 'correct executable version with wrong hash cannot reach the prompt' {
        $bad = $trust.Clone(); $bad.FileHash = { 'b' * 64 }
        Assert-Failure { Assert-ProbeBundle @bad } 'integrity or version rejected'
        $script:promptCalls = 0
        $result = Invoke-ProbeSession -StartWorker {
            $null = Assert-ProbeBundle @bad
            Start-SyntheticWorker 'success'
        } -Prompt ${function:Get-SyntheticInput}
        Assert-Condition ($script:promptCalls -eq 0 -and $result.error -eq 'probe failed or cancelled')
    }
    foreach ($version in @('22.22.1', '22.24.1')) {
        Test-Offline "rejects executable ProductVersion $version" {
            $bad = $trust.Clone(); $bad.Version = { $version }
            Assert-Failure { Assert-ProbeBundle @bad } 'integrity or version rejected'
        }
        Test-Offline "rejects manifest Node version v$version" {
            try {
                $fixtureManifest.nodeVersion = "v$version"
                $fixtureManifest | ConvertTo-Json | Set-Content -LiteralPath $fixtureManifestPath
                Assert-Failure { Assert-ProbeBundle @trust } 'Independently provisioned Node trust is required'
            } finally {
                $fixtureManifest.nodeVersion = 'v22.24.0'
                $fixtureManifest | ConvertTo-Json | Set-Content -LiteralPath $fixtureManifestPath
            }
        }
    }
    Test-Offline 'rejects a permission failure before opening input' {
        $bad = $trust.Clone()
        $bad.Protect = { param($Path) if ($Path.EndsWith('node.exe')) { throw 'unsafe permissions' } }
        Assert-Failure { Assert-ProbeBundle @bad } 'unsafe permissions'
    }
    Test-Offline 'rejects a path outside the Windows ACL verification anchor' {
        Assert-Failure { Assert-ProbeProtectedPath $temp (Join-Path $temp 'anchor') } 'outside the protected'
    }
} finally {
    if (Test-Path -LiteralPath $temp) {
        $resolved = (Resolve-Path -LiteralPath $temp).Path
        $prefix = [IO.Path]::Combine([IO.Path]::GetTempPath(), 'resolveiq-trust-test-')
        if ($resolved.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
            Remove-Item -LiteralPath $resolved -Recurse -Force
        }
    }
}

"1..$script:passed"
"# tests $script:passed"
"# pass $script:passed"
'# fail 0'
