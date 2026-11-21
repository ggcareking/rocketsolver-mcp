param(
    [Parameter(Mandatory)][int]$WindowPid,
    [Parameter(Mandatory)][ValidateSet('Read','Set')][string]$Action,
    [Parameter(Mandatory)][string]$FileName,
    [string]$BoardJson,
    [string]$InitialBoardJson
)
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'rocket-paths.ps1')
$proc=Get-Process -Id $WindowPid
if($proc.Path -ne $rocketPaths.exe -or $proc.MainWindowHandle -eq [IntPtr]::Zero) {throw 'Expected the configured RocketSolver window.'}
if([IO.Path]::GetFileName($FileName) -ne $FileName -or [IO.Path]::GetExtension($FileName) -ne '.rsl') {throw 'Supply the displayed RSL file name.'}
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$root=[Windows.Automation.AutomationElement]::FromHandle($proc.MainWindowHandle)
$ranks='23456789TJQKA';$suits='hsdc'
$borders=@('border-hearts-600','border-spades-450','border-diamonds-600','border-clubs-600')
$texts=@('text-hearts-500','text-spades-450','text-diamonds-500','text-clubs-500')
function Parse-Cards([string]$json) {
    $a=ConvertFrom-Json -InputObject $json -NoEnumerate
    if($a -isnot [array] -or $a.Count -notin 0,3,4,5){throw 'Expected a board of length 0, 3, 4 or 5.'}
    $seen=@{}
    foreach($v in $a) {
        if(($v -isnot [long] -and $v -isnot [int]) -or $v -lt 0 -or $v -gt 51 -or $seen.ContainsKey([int]$v)){throw 'Invalid/duplicate native card index.'}
        $seen[[int]$v]=$true
        [int]$v
    }
}
function Card-SetKey($ids){ (@($ids) | Sort-Object) -join ',' }
function Get-Deck {
    $elements=@($root.FindAll([Windows.Automation.TreeScope]::Descendants,[Windows.Automation.Condition]::TrueCondition) | Where-Object {!$_.Current.IsOffscreen})
    if(!($elements | Where-Object {$_.Current.ControlType -eq [Windows.Automation.ControlType]::Text -and $_.Current.Name -ceq $FileName})) {
        throw 'The expected RSL is not displayed.'
    }
    $cards=@($elements | Where-Object {$_.Current.ControlType -eq [Windows.Automation.ControlType]::Button -and
        $_.Current.Name -cmatch '^[2-9TJQKA]$' -and ($_.Current.ClassName -split '\s+') -ccontains 'aspect-[5/6]'})
    if($cards.Count -ne 52){throw 'Expected the 52-card Strategy board selector.'}
    $deck=@{}
    # The shipped selector iterates four suits and thirteen ranks, before CSS
    # reverses the visual rank order. Verify each button's OWN suit and rank.
    for($i=0;$i -lt 52;$i++){
        $s=[int][Math]::Floor($i/13);$r=$i%13;$c=$cards[$i];$tokens=@($c.Current.ClassName -split '\s+')
        $selected=@($tokens | Where-Object {$_ -cin 'h','s','d','c'})
        $outline=@($tokens | Where-Object {$_ -cin $borders})
        $ink=@($tokens | Where-Object {$_ -cin $texts})
        $on=($selected.Count -eq 1 -and $selected[0] -ceq [string]$suits[$s] -and !$outline.Count -and !$ink.Count)
        $off=(!$selected.Count -and $outline.Count -eq 1 -and $outline[0] -ceq $borders[$s] -and $ink.Count -eq 1 -and $ink[0] -ceq $texts[$s])
        if ($c.Current.Name -cne [string]$ranks[$r] -or (!$on -and !$off)) {throw 'Card identity did not agree with the native suit/rank order.'}
        $id=$r*4+$s
        $deck[$id]=@{element=$c;selected=$on;frozen=($tokens -ccontains 'cursor-auto')}
    }
    return $deck
}
function Selected($deck){ $deck.Keys | Where-Object {$deck[$_].selected} | Sort-Object }
function Toggle-Verified([int]$id,[int[]]$prior,[bool]$add) {
    $current=Get-Deck
    if ((Card-SetKey @(Selected $current)) -cne (Card-SetKey $prior)) {throw 'Board changed during selection.'}
    $card=$current[$id];$pattern=$null
    if($card.selected -eq $add -or $card.frozen -or !$card.element.Current.IsEnabled -or
        !$card.element.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern,[ref]$pattern)){throw "Card $id cannot be toggled."}
    $pattern.Invoke()
    $expected=if($add){@($prior)+$id}else{@($prior | Where-Object {$_ -ne $id})}
    $deadline=[DateTime]::UtcNow.AddSeconds(3)
    do {
        $fresh=Get-Deck
        if((Card-SetKey @(Selected $fresh)) -ceq (Card-SetKey @($expected))) {return}
        Start-Sleep -Milliseconds 100
    } while([DateTime]::UtcNow -lt $deadline)
    throw "Original GUI did not confirm the change to card $id."
}
$deck=Get-Deck
$before=@(Selected $deck)
$frozen=@($deck.Keys|Where-Object {$deck[$_].frozen}|Sort-Object)
$result=[ordered]@{windowPid=$WindowPid;file=$FileName;action=$Action;identifiedButtons=52;selectedIds=$before;frozenIds=$frozen}
if($Action -eq 'Set') {
    $target=@(Parse-Cards $BoardJson);$initial=@(Parse-Cards $InitialBoardJson)
    if((Card-SetKey $initial) -cne (Card-SetKey $frozen) -or $initial.Count -gt $target.Count){throw 'Frozen initial board differs from native input or requested board.'}
    for($i=0;$i -lt $initial.Count;$i++){if($target[$i] -ne $initial[$i]){throw 'Requested board must begin with the frozen native board in order.'}}
    $known=@($before)
    # Start from the frozen prefix so that turn and river sequence is unambiguous,
    # even when a previous view happened to select the same unordered set.
    foreach($id in $before){ if($id -notin $initial){Toggle-Verified $id $known $false;$known=@($known|Where-Object {$_ -ne $id})} }
    for($i=$initial.Count;$i -lt $target.Count;$i++){$id=$target[$i];Toggle-Verified $id $known $true;$known=@($known)+$id}
    $result.selectedIds=@(Selected (Get-Deck))
    if((Card-SetKey $result.selectedIds) -cne (Card-SetKey $target)){throw 'Board differs in final GUI readback.'}
    $result.orderedIds=$target
    $result.verified=$true
}
$result | ConvertTo-Json -Compress -Depth 4
