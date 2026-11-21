#requires -Version 7.0
[CmdletBinding()]
param([string]$AppDir, [string]$UserDataDir, [string]$WorkspaceDir, [string]$Config)
. (Join-Path $PSScriptRoot 'common.ps1')
Assert-Windows
$node = Find-Tool 'node.exe'
$codex = Find-Tool @('codex.exe','codex.cmd','codex')
$old = Get-Registration $codex
Assert-Owned $old
if ($old -and -not $Config -and -not $env:ROCKETSOLVER_MCP_CONFIG) { $Config = $old.transport.env.ROCKETSOLVER_MCP_CONFIG }
$configFile = Resolve-Config $Config
if ($old -and $old.transport.env.ROCKETSOLVER_MCP_CONFIG -ine $configFile) {
    throw "This checkout is already registered with a different configuration. Uninstall that registration before switching configurations."
}
Assert-NoActiveRun $configFile
$setup = @((Join-Path $projectDir 'setup.cjs'), '--config', $configFile)
foreach ($pair in @(@('--app-dir',$AppDir),@('--user-data-dir',$UserDataDir),@('--workspace-dir',$WorkspaceDir))) {
    if ($pair[1]) { $setup += $pair[0], $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($pair[1]) }
}
Push-Location -LiteralPath $projectDir
try {
    Invoke-Checked (Find-Tool 'npm.cmd') @('ci','--omit=dev','--ignore-scripts','--no-audit','--no-fund','--cache',(Get-NpmCache))
    Invoke-Checked $node $setup
    Invoke-Checked $node @((Join-Path $projectDir 'doctor.cjs'), '--config', $configFile)
    $old = Get-Registration $codex
    Assert-Owned $old
    if (-not $old) {
        Invoke-Checked $codex @('mcp','add',$serverName,'--env',"ROCKETSOLVER_MCP_CONFIG=$configFile",'--',$node,$entry)
    }
    $verified = Get-Registration $codex
    Assert-Owned $verified
    if (-not $verified -or $verified.transport.env.ROCKETSOLVER_MCP_CONFIG -ine $configFile -or -not $verified.enabled) {
        throw 'Codex registration is missing, disabled, or points at a different configuration.'
    }
    Write-Host "Registered '$serverName' using $configFile. Open a new Codex chat to load the tools."
} finally { Pop-Location }
