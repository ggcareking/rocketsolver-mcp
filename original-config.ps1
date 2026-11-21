param(
    [Parameter(Mandatory)][int]$WindowPid,
    [Parameter(Mandatory)][ValidateSet('Read','Set')][string]$Action,
    [Parameter(Mandatory)][ValidateSet('Threads','Entropy','AccuracyPercent')][string]$Field,
    [decimal]$Value
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'rocket-paths.ps1')
$proc=Get-Process -Id $WindowPid
if ($proc.Path -ne $rocketPaths.exe -or $proc.MainWindowHandle -eq [IntPtr]::Zero) { throw 'Invalid original GUI PID.' }
$spec = @{
    Threads=@{labels=@('线程数','Number of threads');key='threadCount';page='Settings';min=1;max=[int]::MaxValue;scale=0}
    Entropy=@{labels=@('策略熵','Entropy');key='targetEntropy';page='Tree';min=0;max=20;scale=1}
    AccuracyPercent=@{labels=@('精度（%）','Accuracy, %');key='targetAccuracy';page='Tree';min=0;max=5;scale=2}
}[$Field]
if($Action -eq 'Set') {
    if(!$PSBoundParameters.ContainsKey('Value') -or $Value -lt $spec.min -or $Value -gt $spec.max -or
        [decimal]::Round($Value,$spec.scale) -ne $Value){throw "Invalid $Field value for the native control."}
    if($Field -eq 'Threads') {
        $cap=& $rocketPaths.runtime -e "process.stdout.write(String(require(process.argv[1]).maxThreadCount()))" $rocketPaths.addon
        if($LASTEXITCODE -ne 0 -or $Value -gt [int]$cap){throw 'Requested threads exceed native capacity.'}
    }
}
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$root=[Windows.Automation.AutomationElement]::FromHandle($proc.MainWindowHandle)
$all=[Windows.Automation.Condition]::TrueCondition
function Get-GuiElements { $root.FindAll([Windows.Automation.TreeScope]::Descendants,$all) | Where-Object {!$_.Current.IsOffscreen} }
$elements=@(Get-GuiElements)
$labels=@($elements | Where-Object {$_.Current.ControlType -eq [Windows.Automation.ControlType]::Text -and $_.Current.Name -cin $spec.labels})
if($labels.Count -ne 1){throw "No unique visible $Field label in this window. Expected page $($spec.page) and applicable solver mode."}
# The renderer's numeric component publishes the prefix immediately followed by
# the Edit. Never fall back to the first editable input or a screen position.
$edit=[Windows.Automation.TreeWalker]::RawViewWalker.GetNextSibling($labels[0])
if(!$edit -or $edit.Current.ControlType -ne [Windows.Automation.ControlType]::Edit -or $edit.Current.IsOffscreen) {
    throw "The named $Field control does not expose its paired editor."
}
$vp=$null
if(!$edit.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern,[ref]$vp)) {throw "No ValuePattern for $Field."}
$invariant=[Globalization.CultureInfo]::InvariantCulture
function Display-Number { [decimal]::Parse($vp.Current.Value,[Globalization.NumberStyles]::Number,$invariant) }
function Persisted-Number {
    $config=Get-Content -LiteralPath (Join-Path $rocketPaths.userDataDir 'config.json') -Raw | ConvertFrom-Json -AsHashtable
    $v=$config[$spec.key]
    if($null -ne $v){[decimal]$v}
}
$before=Display-Number
if($Action -eq 'Set') {
    if(!$edit.Current.IsEnabled -or $vp.Current.IsReadOnly){throw "RocketSolver disabled $Field."}
    # RocketSolver commits the numeric edit on blur. Move focus to the named
    # toolbar Open button without invoking it, so the renderer emits onValueChange.
    $open=@($elements | Where-Object {$_.Current.ControlType -eq [Windows.Automation.ControlType]::Button -and $_.Current.Name -cin 'Open','打开' -and $_.Current.IsEnabled -and $_.Current.IsKeyboardFocusable})
    if($open.Count -ne 1){throw 'Cannot establish a named focus target to commit the value.'}
    $edit.SetFocus()
    $vp.SetValue($Value.ToString($invariant))
    $open[0].SetFocus()
    $end=[DateTime]::UtcNow.AddSeconds(3)
    do{
        $display=Display-Number
        $persisted=Persisted-Number
        if($null -ne $persisted -and $persisted -eq $Value -and $display -eq $Value){break}
        Start-Sleep -Milliseconds 100
    }while([DateTime]::UtcNow -lt $end)
    if($display -ne $Value -or $null -eq $persisted -or $persisted -ne $Value){throw "Could not verify $Field in the native GUI and saved config."}
} else {
    $display=$before;$persisted=Persisted-Number
}
[ordered]@{windowPid=$WindowPid;action=$Action;field=$Field;label=$labels[0].Current.Name;value=$display;previous=$before;
    enabled=$edit.Current.IsEnabled;unit=$(if($Field -eq 'AccuracyPercent'){'percent'}else{$Field.ToLowerInvariant()});
    persisted=$persisted;matchesConfig=($null -ne $persisted -and $persisted -eq $display)} | ConvertTo-Json -Compress
