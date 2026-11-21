'use strict';
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
const run = promisify(execFile);
const {exe}=require('./config.cjs').getConfig();

// Start a new original window so it reads the queue from disk on mount.
async function openOriginal() {
  const script = `
    $ErrorActionPreference='Stop'
    $exe=$env:ROCKET_ORIGINAL
    $old=@(Get-Process RocketSolver -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
    (New-Object -ComObject Shell.Application).ShellExecute($exe,'',(Split-Path $exe),'open',1)
    $until=[DateTime]::UtcNow.AddSeconds(40)
    do {
      $app=Get-Process RocketSolver -ErrorAction SilentlyContinue | Where-Object {
        $_.Id -notin $old -and $_.Path -eq $exe -and $_.MainWindowHandle -ne [IntPtr]::Zero
      } | Select-Object -First 1
      if($app) { [Console]::WriteLine($app.Id); exit 0 }
      Start-Sleep -Milliseconds 200
    } while([DateTime]::UtcNow -lt $until)
    throw 'No new original RocketSolver window appeared.'
  `;
  const {stdout}=await run('pwsh.exe',['-NoProfile','-Command',script],{
    windowsHide:true,env:{...process.env,ROCKET_ORIGINAL:exe},timeout:48000
  });
  const pid=Number(stdout.trim());
  if(!Number.isSafeInteger(pid)||pid<1) throw Error('Invalid original window identity');
  return pid;
}
module.exports={openOriginal};
