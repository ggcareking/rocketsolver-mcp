#requires -Version 7.0
$ErrorActionPreference = 'Stop'
$projectDir = Split-Path -Parent $PSScriptRoot
$entry = Join-Path $projectDir 'bin/rocketsolver-mcp.cjs'
$serverName = 'rocketsolver'

function Assert-Windows {
    if (-not $IsWindows) { throw 'RocketSolver MCP requires Windows x64 and an interactive desktop session.' }
}
function Find-Tool([string[]]$Candidates) {
    foreach ($candidate in $Candidates) {
        $tool = Get-Command -Name $candidate -CommandType Application,ExternalScript -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($tool) { return $tool.Source }
    }
    throw "Required command not found: $($Candidates -join ', ')"
}
function Invoke-Checked([string]$Program, [string[]]$Argv) {
    & $Program @Argv
    if ($LASTEXITCODE -ne 0) { throw "$(Split-Path $Program -Leaf) failed (exit $LASTEXITCODE)." }
}
function Resolve-Config([string]$Value) {
    if (-not $Value) { $Value = $env:ROCKETSOLVER_MCP_CONFIG }
    if (-not $Value) { return Join-Path $projectDir 'rocketsolver.local.json' }
    return $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Value)
}
function Get-NpmCache {
    if ($env:NPM_CONFIG_CACHE) { return $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($env:NPM_CONFIG_CACHE) }
    return Join-Path $projectDir '.npm-cache'
}
function Get-Registration([string]$Codex) {
    # Keep other servers' command arguments and environment out of installer output.
    $originalEncoding = [Console]::OutputEncoding
    try {
        [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
        $json = & $Codex mcp list --json
        if ($LASTEXITCODE -ne 0) { throw 'Unable to inspect Codex MCP registrations.' }
        $items = ($json -join "`n") | ConvertFrom-Json
        return $items | Where-Object { $_.name -ceq $serverName }
    } finally { [Console]::OutputEncoding = $originalEncoding }
}
function Assert-Owned($Item) {
    if ($null -eq $Item) { return }
    $argv = @($Item.transport.args)
    if ($Item.transport.type -ne 'stdio' -or $argv.Count -ne 1 -or
        $argv[0] -ine $entry -or [IO.Path]::GetFileName($Item.transport.command) -notin @('node.exe','node')) {
        throw "Codex already has a different '$serverName' registration. It has been left unchanged."
    }
}
function Assert-NoActiveRun([string]$Conf) {
    if (Test-Path -LiteralPath $Conf -PathType Leaf) {
        $settings = Get-Content -LiteralPath $Conf -Raw | ConvertFrom-Json
        if ($settings.workspaceDir) {
            $lease = Join-Path $settings.workspaceDir 'BridgeRuns/compute.lock'
            if (Test-Path -LiteralPath $lease) { throw "A RocketSolver compute lock exists at $lease. Finish or verify this run before updating." }
        }
        if ($settings.userDataDir) {
            $guiLease = Join-Path $settings.userDataDir '.rocketsolver-mcp-gui.lock'
            if (Test-Path -LiteralPath $guiLease) { throw "The original RocketSolver GUI is reserved at $guiLease. Finish or verify this run before updating." }
        }
    }
}
