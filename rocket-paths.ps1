# Resolve the same profile as the Node client, including an explicit config
# selected by the MCP host. Never read unrelated RocketSolver profile values.
$rocketPathReader = if ($env:ROCKETSOLVER_MCP_HOST_NODE) { $env:ROCKETSOLVER_MCP_HOST_NODE } else { 'node.exe' }
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$rocketPathsJson = & $rocketPathReader (Join-Path $PSScriptRoot 'config.cjs')
if ($LASTEXITCODE -ne 0 -or !$rocketPathsJson) { throw 'RocketSolver MCP is not configured. Run node setup.cjs.' }
$rocketPaths = $rocketPathsJson | ConvertFrom-Json
