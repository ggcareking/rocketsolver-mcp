#requires -Version 7.0
[CmdletBinding()]
param([string]$Config)
. (Join-Path $PSScriptRoot 'common.ps1')
Assert-Windows
$git = Find-Tool 'git.exe'
$codex = Find-Tool @('codex.exe','codex.cmd','codex')
$old = Get-Registration $codex
Assert-Owned $old
if (-not $old) { throw "This checkout is not registered. Use install.ps1 first." }
if (-not $Config) { $Config = $old.transport.env.ROCKETSOLVER_MCP_CONFIG }
$configFile = Resolve-Config $Config
if ($configFile -ine $old.transport.env.ROCKETSOLVER_MCP_CONFIG) { throw 'Config differs from the registered config.' }
Assert-NoActiveRun $configFile
$dirty = & $git -C $projectDir status --porcelain
if ($LASTEXITCODE -ne 0 -or $dirty) { throw 'Update requires a clean Git checkout. Your local changes were left in place.' }
Invoke-Checked $git @('-C',$projectDir,'pull','--ff-only')
& (Join-Path $projectDir 'scripts/install.ps1') -Config $configFile
