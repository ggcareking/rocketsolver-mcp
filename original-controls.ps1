param(
    [Parameter(Mandatory)][int]$WindowPid,
    [Parameter(Mandatory)][ValidateSet('Read','ShowJobs','ShowTree','ShowStrategy','ShowSettings','StartJobs','StopJobs','Run','Stop')][string]$Action
)
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'rocket-paths.ps1')
$proc=Get-Process -Id $WindowPid
if ($proc.Path -ne $rocketPaths.exe -or $proc.MainWindowHandle -eq [IntPtr]::Zero) {
    throw 'PID does not have the configured RocketSolver main window.'
}
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$root=[Windows.Automation.AutomationElement]::FromHandle($proc.MainWindowHandle)
$scope=[Windows.Automation.TreeScope]::Descendants
$condition=[Windows.Automation.Condition]::TrueCondition
function Get-Controls { $root.FindAll($scope,$condition) | Where-Object { !$_.Current.IsOffscreen } }
$buttons=@{
    Run=@('开始','继续','Start','Continue')
    Stop=@('暂停','Pause')
    StartJobs=@('开始任务','Start jobs')
    StopJobs=@('停止','Stop')
}
if($Action -eq 'Read') {
    $els=@(Get-Controls)
    $captions=@($els | Where-Object {$_.Current.ControlType -eq [Windows.Automation.ControlType]::Text -and $_.Current.Name} | ForEach-Object {$_.Current.Name})
    $available=@($els | Where-Object {$_.Current.ControlType -eq [Windows.Automation.ControlType]::Button -and $_.Current.Name} | ForEach-Object {
        [ordered]@{name=$_.Current.Name;enabled=$_.Current.IsEnabled;invoke=[bool]($_.GetSupportedPatterns().Id -contains [Windows.Automation.InvokePattern]::Pattern.Id)}
    })
    [ordered]@{action=$Action;windowPid=$proc.Id;title=$proc.MainWindowTitle;text=$captions;buttons=$available} | ConvertTo-Json -Depth 4 -Compress
    return
}
if ($Action.StartsWith('Show')) {
    # The Strategy tab and a selector within that page share a translated name.
    # If the page is already active, its own controls are stronger evidence than a tab match.
    $sentinels=@{ShowTree=@('应用下注尺度','Apply bet sizes','清空策略树','Clear tree');
      ShowJobs=@('开始任务','Start jobs'); ShowStrategy=@('策略全景','Panorama','锁定策略','Lock strategy')}
    if ($sentinels.ContainsKey($Action)) {
        $active=@(Get-Controls | Where-Object {$_.Current.ControlType -eq [Windows.Automation.ControlType]::Button -and $_.Current.Name -cin $sentinels[$Action]})
        if($active.Count) {
            [ordered]@{action=$Action;windowPid=$proc.Id;alreadyActive=$true} | ConvertTo-Json -Compress
            return
        }
    }
    Add-Type -AssemblyName Accessibility
    Add-Type -Path (Join-Path $PSScriptRoot 'original-legacy-tabs.cs') -ReferencedAssemblies @([Accessibility.IAccessible].Assembly.Location,'System.Collections') -CompilerOptions '/nowarn:1701'
    $tab=$Action.Substring(4)
    $verb=[RocketNativeTabs]::Perform($proc.MainWindowHandle,$tab,$true)
    [ordered]@{action=$Action;windowPid=$proc.Id;invoked=$true;defaultAction=$verb} | ConvertTo-Json -Compress
    return
}
$labels=$buttons[$Action]
$found=@(Get-Controls | Where-Object {$_.Current.ControlType -eq [Windows.Automation.ControlType]::Button -and $_.Current.Name -cin $labels})
if($found.Count -ne 1){throw "Expected exactly one visible button for $Action; found $($found.Count)."}
$button=$found[0]
if(!$button.Current.IsEnabled){throw "RocketSolver disabled the button $($button.Current.Name)."}
$pattern=$null
if(!$button.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern,[ref]$pattern)){throw "No InvokePattern for $Action."}
$name=$button.Current.Name
$pattern.Invoke()
[ordered]@{action=$Action;windowPid=$proc.Id;invoked=$true;name=$name} | ConvertTo-Json -Compress
