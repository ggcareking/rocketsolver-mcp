param([Parameter(Mandatory)][int]$WindowPid)
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'rocket-paths.ps1')
[Console]::InputEncoding=[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$plan=[Console]::In.ReadToEnd() | ConvertFrom-Json
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$app=Get-Process -Id $WindowPid
if ($app.Path -ne $rocketPaths.exe -or !$app.MainWindowHandle -or $app.SessionId -ne (Get-Process -Id $PID).SessionId) {throw 'Expected a visible original RocketSolver window.'}
$root=[Windows.Automation.AutomationElement]::FromHandle($app.MainWindowHandle)
$scope=[Windows.Automation.TreeScope]::Descendants
$walker=[Windows.Automation.TreeWalker]::RawViewWalker
$type=[Windows.Automation.ControlType]
function Elements($kind) {
  $c=[Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty,$kind)
  $root.FindAll($scope,$c) | Where-Object {!$_.Current.IsOffscreen}
}
function One($items,$name){
  $items=@($items|Where-Object {$null -ne $_})
  if($items.Count -ne 1){throw "Expected one $name, found $($items.Count)."}
  $items[0]
}
function InvokeAction($e) {
  if(!$e.Current.IsEnabled){throw "Disabled: $($e.Current.Name)"}
  $e.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
}
function Canonical([string]$name) {
  $tokens=@{'弃牌'='Fold';'跟注'='Call';'过牌'='Check';'全下'='All-in';'下注'='Bet';'加注'='Raise'}
  $name=$name.Trim()
  foreach($k in $tokens.Keys) {if ($name.StartsWith($k)) {$name=$tokens[$k]+' '+$name.Substring($k.Length);break}}
  (($name -replace '\s+',' ').Trim()).ToLowerInvariant()
}
function Read-Controls {
  $btn=@(Elements $type::Button)
  [void](One ($btn | Where-Object {$_.Current.Name -cin @('锁定策略','Lock strategy')}) 'original Strategy toolbar')
  $back=One ($btn | Where-Object {$_.Current.Name -cin @('Back','返回')}) 'original Back button'
  $actions=@()
  # The published table component emits Back, then exactly one standard button for each native table action.
  $n=$walker.GetNextSibling($back)
  while($n -and $n.Current.ControlType -eq $type::Button -and ($n.Current.ClassName -split ' ') -contains 'btn'){
    $actions+=$n;$n=$walker.GetNextSibling($n)
  }
  $txt=@(Elements $type::Text)
  if(!($txt.Current.Name -ccontains $plan.file)){throw 'Displayed solution filename differs.'}
  [pscustomobject]@{back=$back;actions=$actions;text=$txt;buttons=$btn}
}
function Check-Frame($frame,$ctl,$atRoot) {
  if($ctl.back.Current.IsEnabled -eq $atRoot){throw 'Back state differs.'}
  $actual=@($ctl.actions|ForEach-Object {Canonical $_.Current.Name})
  $expected=@($frame.actions|ForEach-Object {Canonical $_})
  if(($actual -join '|') -cne ($expected -join '|')){throw "Actions differ: [$actual], expected [$expected]."}
  $pot=One ($ctl.text.Current.Name|Where-Object {$_ -match '^(Pot\s*[:：]|底池\s*[:：])\s*[\d., ]+$'}) 'native pot'
  $number=[double]::Parse(($pot -replace '^.*?[:：]|[ ,]',''),[CultureInfo]::InvariantCulture)
  if([Math]::Abs($number-$frame.pot) -gt .000001){throw 'Visible pot differs.'}
  $doc=One (Elements $type::Document) 'RocketSolver document'
  $range=$doc.GetCurrentPattern([Windows.Automation.TextPattern]::Pattern)
  $actor=@()
  foreach($seat in $frame.seats){
    $player=One ($ctl.text | Where-Object {
      $_.Current.Name -ceq $seat -and $walker.GetParent($_).Current.ClassName.StartsWith('w-[28%] h-[17%] absolute')
    }) "table seat $seat"
    $stack=$walker.GetNextSibling($player)
    $background=$range.RangeFromChild($stack).GetAttributeValue([Windows.Automation.TextPattern]::BackgroundColorAttribute)
    if($background -isnot [int]){throw 'Renderer does not expose an unambiguous seat state.'}
    # 1.15.0 y2 renders inactive stack backgrounds bg-zinc-700 (#3f3f46, COLORREF 0x463f3f).
    if ($background -ne 0x463f3f){$actor+=$seat}
  }
  if($actor.Count -ne 1 -or $actor[0] -cne $frame.current){throw "Visible actor [$actor] differs from $($frame.current)."}
  $lock=One ($ctl.buttons|Where-Object {$_.Current.Name -cin @('Lock strategy','锁定策略')}) 'lock button'
  [ordered]@{key=$frame.key;nativeStreet=$frame.street;actor=$actor[0];pot=$number;backEnabled=$ctl.back.Current.IsEnabled;
    actions=@($ctl.actions|ForEach-Object {$_.Current.Name});lockEnabled=$lock.Current.IsEnabled}
}
function Refresh-StrategyProvider {
  # Chromium can retain the previous seat's text background in UI Automation
  # after action labels already changed. Remount the visible accessible page.
  if (!('RocketNativeTabs' -as [type])) {
    Add-Type -AssemblyName Accessibility
    Add-Type -Path (Join-Path $PSScriptRoot 'original-legacy-tabs.cs') -ReferencedAssemblies @([Accessibility.IAccessible].Assembly.Location,'System.Collections') -CompilerOptions '/nowarn:1701'
  }
  foreach($destination in 'Tree','Strategy') {
    $waitUntil=[datetime]::UtcNow.AddSeconds(4)
    while($true) {
      $strategyActive=@(Elements $type::Button | Where-Object {$_.Current.Name -cin @('锁定策略','Lock strategy')}).Count -eq 1
      if($strategyActive -eq ($destination -eq 'Strategy')){break}
      if([datetime]::UtcNow -gt $waitUntil){throw "Could not verify page $destination."}
      try {[void][RocketNativeTabs]::Perform($app.MainWindowHandle,$destination,$true)}
      catch {if([datetime]::UtcNow -gt $waitUntil){throw}}
      Start-Sleep -Milliseconds 210
    }
  }
}
$boardJson=ConvertTo-Json -InputObject @($plan.board) -Compress
$initialJson=ConvertTo-Json -InputObject @($plan.initialBoard) -Compress
$boardState=& (Join-Path $PSScriptRoot 'original-board.ps1') -WindowPid $WindowPid -FileName $plan.file -Action Set -BoardJson $boardJson -InitialBoardJson $initialJson | ConvertFrom-Json
if(!$boardState.verified){throw 'The original board selector did not confirm the requested board.'}
$rootVerified=$false
for($i=0;$i -lt 101;$i++) {
  $c=Read-Controls
  if(!$c.back.Current.IsEnabled){$rootVerified=$true;break}
  InvokeAction $c.back
  Start-Sleep -Milliseconds 120
}
if(!$rootVerified){throw 'Root node was not reached.'}
$evidence=@()
for($i=0;$i -lt $plan.trail.Count;$i++) {
  $frame=$plan.trail[$i];$deadline=[DateTime]::UtcNow.AddSeconds(5);$refreshed=$false
  while($true) {
    try{$c=Read-Controls;$row=Check-Frame $frame $c ($i -eq 0);break}
    catch {
      if([DateTime]::UtcNow -ge $deadline){throw}
      if(!$refreshed -and $_.Exception.Message -like 'Visible actor*') {
        Refresh-StrategyProvider
        $refreshed=$true
      } else {Start-Sleep -Milliseconds 120}
    }
  }
  $evidence+=$row
  if($frame.next) {
    $target=One ($c.actions | Where-Object {(Canonical $_.Current.Name) -ceq (Canonical $frame.next)}) "native action $($frame.next)"
    InvokeAction $target
  }
}
$confirmed=& (Join-Path $PSScriptRoot 'original-board.ps1') -WindowPid $WindowPid -FileName $plan.file -Action Read | ConvertFrom-Json
if((@($confirmed.selectedIds | Sort-Object) -join ',') -ne (@($plan.board|Sort-Object) -join ',')) {throw 'Board selection changed during navigation.'}
$rankNames='23456789TJQKA'
$expectedRanks=@($plan.board | ForEach-Object {[string]$rankNames[[int][Math]::Floor($_/4)]})
$feltDeadline=[DateTime]::UtcNow.AddSeconds(5)
do {
  $final=Read-Controls
  $felt=@($final.text | Where-Object {
    $_.Current.Name -cmatch '^[2-9TJQKA]$' -and
    $walker.GetParent($_).Current.ClassName.StartsWith('w-[55%] absolute top-[40%]')
  } | ForEach-Object {$_.Current.Name})
  $categories=@($final.text.Current.Name|Where-Object {$_ -cin '成牌','听牌','Made hands','Draws'})
  if (($felt -join '|') -ceq ($expectedRanks -join '|') -and (!$felt.Count -or $categories.Count)) {break}
  if ([DateTime]::UtcNow -ge $feltDeadline){throw 'The original felt or strategy categories did not confirm the requested board.'}
  Start-Sleep -Milliseconds 180
} while($true)
[ordered]@{verified=$true;file=$plan.file;key=$evidence[-1].key;board=$boardState.orderedIds;
  boardReadback=$confirmed.selectedIds;feltRanks=$felt;strategyCategories=$categories;trail=$evidence} | ConvertTo-Json -Depth 6 -Compress
