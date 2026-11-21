param(
    [Parameter(Mandatory)][Alias('Pid','WindowPid')][int]$AppPid,
    [Parameter(Mandatory)][ValidateSet('Snapshot','SelectPage','OpenResult','SaveResult')][string]$Action,
    [ValidateSet('Tree','Strategy','Jobs','Settings')][string]$Page,
    [string]$File,
    [ValidateRange(1,300)][int]$TimeoutSeconds = 30
)
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'rocket-paths.ps1')
function Get-ResultDestination([string]$Candidate) {
    $checked = & $rocketPathReader (Join-Path $PSScriptRoot 'config.cjs') --check-output $Candidate
    if ($LASTEXITCODE -ne 0 -or !$checked) { throw 'Choose a result destination on a local data drive outside C:.' }
    return ($checked | ConvertFrom-Json)
}
if ($Action -eq 'SaveResult') {
    $File = Get-ResultDestination $File
}
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName Accessibility
Add-Type -ReferencedAssemblies @([Accessibility.IAccessible].Assembly.Location) -CompilerOptions '/nowarn:1701' -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using Accessibility;
public static class RocketDialogFields {
  [DllImport("oleacc.dll")] static extern int AccessibleObjectFromWindow(IntPtr h,uint id,ref Guid iid,[MarshalAs(UnmanagedType.Interface)]out IAccessible obj);
  [DllImport("user32.dll")] static extern bool IsChild(IntPtr parent,IntPtr child);
  [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr handle);
  static IAccessible Field(IntPtr parent,IntPtr item,int role) {
    if(!IsChild(parent,item) || !IsWindowEnabled(item))throw new InvalidOperationException("Expected an enabled child of the verified dialog.");
    var iid=typeof(IAccessible).GUID;IAccessible itemProvider;
    Marshal.ThrowExceptionForHR(AccessibleObjectFromWindow(item,unchecked((uint)-4),ref iid,out itemProvider));
    if(itemProvider==null || Convert.ToInt32(itemProvider.get_accRole(0))!=role)throw new InvalidOperationException("Unexpected accessibility role.");
    return itemProvider;
  }
  public static void Filename(IntPtr dialog,IntPtr edit,string path){
    var item=Field(dialog,edit,42);item.set_accValue(0,path);
    if(item.get_accValue(0)!=path)throw new InvalidOperationException("File name failed readback.");
  }
  public static void Accept(IntPtr dialog,IntPtr button){
    var item=Field(dialog,button,43);
    if(String.IsNullOrEmpty(item.get_accDefaultAction(0)))throw new InvalidOperationException("File dialog button has no default action.");
    item.accDoDefaultAction(0);
  }
}
'@
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class RocketOwnedDialog {
  public delegate bool Visit(IntPtr h, IntPtr data);
  [DllImport("user32.dll")] static extern bool EnumWindows(Visit callback,IntPtr data);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h,uint command);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h,out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  public static IntPtr[] Find(int pid,IntPtr main) {
    var found=new List<IntPtr>();
    EnumWindows((h,d)=>{
      uint p;GetWindowThreadProcessId(h,out p);
      if(h!=main && p==pid && IsWindowVisible(h)) {
        for(IntPtr w=GetWindow(h,4);w!=IntPtr.Zero;w=GetWindow(w,4)) {
          if(w==main){found.Add(h);break;}
        }
      }
      return true;
    },IntPtr.Zero);
    return found.ToArray();
  }
}
'@
$type=[System.Windows.Automation.ControlType]
$scope=[System.Windows.Automation.TreeScope]::Descendants
$walker=[System.Windows.Automation.TreeWalker]::ControlViewWalker
$expectedExe=$rocketPaths.exe
$session=(Get-Process -Id $PID).SessionId
$app=Get-Process -Id $AppPid
if ($app.Path -ne $expectedExe -or $app.SessionId -ne $session -or !$app.MainWindowHandle -or
    ![RocketOwnedDialog]::IsWindowVisible($app.MainWindowHandle)) {
    throw 'Expected the visible configured RocketSolver main window in the current user session.'
}
$mainHandle=$app.MainWindowHandle
$root=[System.Windows.Automation.AutomationElement]::FromHandle($mainHandle)

function ByType($under,$kind) {
    $condition=[System.Windows.Automation.PropertyCondition]::new(
        [System.Windows.Automation.AutomationElement]::ControlTypeProperty,$kind)
    $under.FindAll($scope,$condition) | Where-Object { !$_.Current.IsOffscreen }
}
function Named($under,$kind,[string[]]$labels) {
    ByType $under $kind | Where-Object { $_.Current.Name -cin $labels }
}
function One($items,[string]$role) {
    $items=@($items | Where-Object { $null -ne $_ })
    if ($items.Count -ne 1) { throw "Expected one visible $role, found $($items.Count)." }
    return $items[0]
}
function InvokeFixed($element) {
    if (!$element.Current.IsEnabled) {throw "Disabled control: $($element.Current.Name)"}
    $pattern=$null
    if (!$element.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern,[ref]$pattern)) {
        throw "No InvokePattern on control: $($element.Current.Name)"
    }
    $pattern.Invoke()
}
function TopDialogs {
    foreach($handle in [RocketOwnedDialog]::Find($AppPid,$mainHandle)) {
        $element=[System.Windows.Automation.AutomationElement]::FromHandle($handle)
        if($element.Current.ClassName -eq '#32770'){ $element }
    }
}
function Snapshot {
    $names=@(ByType $root $type::Text | ForEach-Object {$_.Current.Name})
    $metrics=@($names | Where-Object {
        $_ -match '^(Iterations:|Entropy:|Accuracy:|Running for:|Solver is running|Solver paused|迭代次数[：:]|策略熵[：:]|精度[：:]|已运行[：:]|求解器运行中|求解器已暂停|[\d, ]+ (?:nodes?|个节点)$)'
    })
    $files=@($names | Where-Object { $_ -match '\.rsl$' } | Select-Object -Unique)
    # The tree editor also has a Save button. Only the top toolbar reports
    # whether a solution exists which the user could save before loading a file.
    $saveCommand=@(Named $root $type::Button @('Save','保存') | Where-Object {
        $classes=$_.Current.ClassName -split ' '
        'h-full' -in $classes -and 'px-2' -in $classes
    })
    $canSave=if($saveCommand.Count -eq 1){[bool]$saveCommand[0].Current.IsEnabled}else{$null}
    [ordered]@{appPid=$AppPid;title=$root.Current.Name;metricText=$metrics;visibleFileNames=$files
        toolbarSaveEnabled=$canSave;ownedDialogCount=@(TopDialogs).Count}
}
function WaitNativeDialog($mode) {
    $names=if ($mode -eq 'OpenResult') { '打开求解结果','Open solution','打开','Open' }
        else { '保存求解结果','Save solution','另存为','Save As','保存','Save' }
    $deadline=[datetime]::UtcNow.AddSeconds($TimeoutSeconds)
    while([datetime]::UtcNow -lt $deadline) {
        $dialogs=@(TopDialogs)
        if($dialogs.Count) {
            if ($dialogs.Count -ne 1 -or $dialogs[0].Current.Name -notin $names) {
                throw 'Unexpected owned modal. No response has been sent to it.'
            }
            return $dialogs[0]
        }
        if($mode -eq 'SaveResult' -and !$script:saveOptionsSubmitted) {
            $options=@((ByType $root $type::Window); (ByType $root $type::Pane); (ByType $root $type::Group)) |
                Where-Object { $_.Current.LocalizedControlType -in '对话框','对话','dialog' }
            $matched=@($options | Where-Object {
                @(Named $_ $type::Text @('Save solution','保存求解结果')).Count -and
                @(Named $_ $type::Button @('Save','保存')).Count -eq 1
            })
            if($matched.Count -eq 1) {
                # Preserve the original application's default save depth.
                $script:saveOptionsSubmitted=$true
                InvokeFixed (One (Named $matched[0] $type::Button @('Save','保存')) 'save-options confirmation')
            }
        }
        Start-Sleep -Milliseconds 200
    }
    throw 'The application did not expose an owned native file dialog with the expected title.'
}

if ($Action -eq 'Snapshot') { Snapshot | ConvertTo-Json -Compress; return }
if ($Action -eq 'SelectPage' -and @(TopDialogs).Count) { throw 'Resolve the already-open RocketSolver dialog before switching pages.' }
if ($Action -eq 'SelectPage') {
    if (!$Page) {throw 'SelectPage requires -Page.'}
    $labels=@{Tree=@('Tree','博弈树');Strategy=@('Strategy','策略');Jobs=@('Jobs','批量任务');Settings=@('Settings','设置')}
    # A label with a plain Group ancestor has no callable tab action. Do not
    # fall back to LegacyIAccessible, focus/keys or screen coordinates.
    foreach($kind in @($type::TabItem,$type::Button,$type::Hyperlink)) {
        $found=@(Named $root $kind $labels[$Page])
        if($found.Count) {
            $target=One $found $Page
            $selection=$null
            if ($target.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern,[ref]$selection)) {
                $selection.Select()
                if(!$selection.Current.IsSelected){throw 'Selection did not become active.'}
            } else { InvokeFixed $target }
            [ordered]@{requested=$Page;dispatched=$true;snapshot=(Snapshot)} | ConvertTo-Json -Depth 4 -Compress;return
        }
    }
    throw "Page '$Page' has no named callable UIA tab/button/link. Use original-controls.ps1 -Action Show$Page for its named MSAA semantic action."
}
if (!$File -or $File -notmatch '^[A-Za-z]:[\\/]' -or [IO.Path]::GetExtension($File) -ine '.rsl') {
    throw 'Supply an absolute, local .rsl path.'
}
$fullPath=[IO.Path]::GetFullPath($File)
$parent=[IO.Path]::GetDirectoryName($fullPath)
if (!(Test-Path -LiteralPath $parent -PathType Container)) { throw 'Directory does not exist.' }
$open=($Action -eq 'OpenResult')
if($open -and !(Test-Path -LiteralPath $fullPath -PathType Leaf)){throw 'Input RSL does not exist.'}
if(!$open -and (Test-Path -LiteralPath $fullPath)){throw 'Output already exists; choose a new file.'}
$names=if($open){'Open','打开'}else{'Save','保存'}
if(!@(TopDialogs).Count){
    $commands=@(Named $root $type::Button $names | Where-Object {
        $classes=$_.Current.ClassName -split ' '
        'h-full' -in $classes -and 'px-2' -in $classes
    })
    InvokeFixed (One $commands 'toolbar command')
}
$dialog=WaitNativeDialog $Action
# Common Explorer-style dialogs identify the file-name ComboBox as 1148;
# address bars and search fields must never receive a path.
$candidates=@(ByType $dialog $type::Edit) + @(ByType $dialog $type::Pane | Where-Object {$_.Current.ClassName -eq 'Edit'})
$edits=@($candidates | Where-Object {
    $edit=$_
    if ($edit.Current.AutomationId -eq '1148') {return $true}
    $ancestor=$walker.GetParent($edit)
    while($ancestor -and $ancestor.Current.NativeWindowHandle -ne $dialog.Current.NativeWindowHandle) {
        if ($ancestor.Current.AutomationId -in '1148','FileNameControlHost') {return $true}
        $ancestor=$walker.GetParent($ancestor)
    }
    return $false
})
$edit=One $edits 'file-name editor'
$value=$null
if($edit.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern,[ref]$value)){
    if($value.Current.IsReadOnly){throw 'The file-name editor is read-only.'}
    $value.SetValue($fullPath)
    if ($value.Current.Value -cne $fullPath) {throw 'The file-name editor did not accept the expected path.'}
} else {
    [RocketDialogFields]::Filename($dialog.Current.NativeWindowHandle,$edit.Current.NativeWindowHandle,$fullPath)
}
$buttons=@(ByType $dialog $type::Button) + @(ByType $dialog $type::Pane | Where-Object {$_.Current.ClassName -eq 'Button'})
$commit=One (@($buttons | Where-Object {$_.Current.AutomationId -eq '1' -and
    ($_.Current.Name -replace '\(&?[a-zA-Z]\)|&','') -cin $names})) 'file-dialog accept button'
if (!$open) {
    if ((Get-ResultDestination $fullPath) -ine $fullPath) { throw 'Result directory changed before saving.' }
    if (Test-Path -LiteralPath $fullPath) { throw 'Output appeared before saving; aborting.' }
}
$invoke=$null
if ($commit.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern,[ref]$invoke)) {InvokeFixed $commit}
else {[RocketDialogFields]::Accept($dialog.Current.NativeWindowHandle,$commit.Current.NativeWindowHandle)}
$deadline=[datetime]::UtcNow.AddSeconds($TimeoutSeconds)
$leaf=[IO.Path]::GetFileName($fullPath)
while([datetime]::UtcNow -lt $deadline) {
    if(@(TopDialogs).Count -eq 0) {
        $view=Snapshot
        if($leaf -cin $view.visibleFileNames -and ($open -or (Test-Path -LiteralPath $fullPath -PathType Leaf))) {
            [ordered]@{action=$Action;file=$fullPath;visible=$view;bytes=(Get-Item -LiteralPath $fullPath).Length} |
                ConvertTo-Json -Depth 4 -Compress;return
        }
    }
    Start-Sleep -Milliseconds 200
}
throw 'The requested file was not confirmed by the original window. Any confirmation dialog was left for the user.'
