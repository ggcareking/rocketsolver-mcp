#requires -Version 7.0
[CmdletBinding()]
param()
. (Join-Path $PSScriptRoot 'common.ps1')
$codex = Find-Tool @('codex.exe','codex.cmd','codex')
$old = Get-Registration $codex
if (-not $old) { Write-Host 'No RocketSolver MCP registration to remove.'; return }
Assert-Owned $old
Invoke-Checked $codex @('mcp','remove',$serverName)
if (Get-Registration $codex) { throw 'Codex still reports this registration.' }
Write-Host 'Removed only the MCP registration. The checkout, solver, local configuration and results are retained.'
