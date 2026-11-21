#requires -Version 7.0
[CmdletBinding()]
param([Parameter(Mandatory)][string]$Destination, [string]$Config)
. (Join-Path $PSScriptRoot 'common.ps1')
Assert-Windows
$dest = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Destination)
if (Test-Path -LiteralPath $dest) { throw 'Choose a new destination. Existing marketplaces are never overwritten.' }
$node = Find-Tool 'node.exe'
$npm = Find-Tool 'npm.cmd'
$npmCache = Get-NpmCache
$configFile = Resolve-Config $Config
if (-not (Test-Path -LiteralPath $configFile -PathType Leaf)) { throw 'Prepare the local configuration with node setup.cjs first.' }
Invoke-Checked $node @((Join-Path $projectDir 'doctor.cjs'), '--config', $configFile)
Push-Location -LiteralPath $projectDir
try {
    $dry = & $npm pack --dry-run --ignore-scripts --json --cache $npmCache
    if ($LASTEXITCODE -ne 0) { throw 'Cannot enumerate npm package files.' }
    $files = @((($dry -join "`n" | ConvertFrom-Json)[0]).files.path) + @('package-lock.json','plugin.json','mcp.json')
} finally { Pop-Location }
$plugin = Join-Path $dest 'plugins/rocketsolver-mcp'
$catalog = Join-Path $dest '.agents/plugins'
[void][IO.Directory]::CreateDirectory($plugin)
[void][IO.Directory]::CreateDirectory($catalog)
foreach ($name in ($files | Select-Object -Unique)) {
    if (-not $name -or $name -match '(^|[\\/])\.\.([\\/]|$)' -or [IO.Path]::IsPathRooted($name) -or
        $name -match '(?i)\.(?:rsl|rsr|node|dll|exe|asar|bin|dmp|log|jsonl|pem|key)$|(^|[\\/])(?:rocketsolver\.local\.json|\.env(?:\..+)?)$') {
        throw "Unexpected file in package list: $name"
    }
    $src = Join-Path $projectDir $name
    $to = Join-Path $plugin $name
    [void][IO.Directory]::CreateDirectory((Split-Path -Parent $to))
    [IO.File]::Copy($src, $to, $false)
}
$mcpFile = Join-Path $plugin 'mcp.json'
$mcpConfig = Get-Content -Raw -LiteralPath $mcpFile | ConvertFrom-Json -AsHashtable
$mcpConfig.mcpServers.rocketsolver.env = @{ ROCKETSOLVER_MCP_CONFIG = $configFile }
$mcpConfig | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $mcpFile -Encoding utf8NoBOM
Push-Location -LiteralPath $plugin
try { Invoke-Checked $npm @('ci','--omit=dev','--ignore-scripts','--no-audit','--no-fund','--cache',$npmCache) }
finally { Pop-Location }
$market = [ordered]@{
    name = 'rocketsolver-local'
    interface = @{ displayName = 'RocketSolver' }
    plugins = @(@{
        name = 'rocketsolver-mcp'
        source = @{ source = 'local'; path = './plugins/rocketsolver-mcp' }
        policy = @{ installation = 'AVAILABLE'; authentication = 'ON_INSTALL' }
        category = 'Productivity'
    })
}
$market | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $catalog 'marketplace.json') -Encoding utf8NoBOM
Write-Host "Prepared a desktop plugin marketplace at $dest"
Write-Host "Use on this computer: codex plugin marketplace add `"$dest`""
Write-Host 'Then: codex plugin add rocketsolver-mcp@rocketsolver-local'
