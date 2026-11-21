'use strict';

const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {isDeepStrictEqual}=require('node:util');
const {performance}=require('node:perf_hooks');
const {setTimeout:sleep}=require('node:timers/promises');

const startNames=['开始','继续','Start','Continue'];
const pauseNames=['暂停','Pause'];
function enabled(ui,names) {return ui.buttons.some(b=>b.enabled && names.includes(b.name));}
async function exists(file) {
  try {await fs.lstat(file);return true;}
  catch(e) {if(e.code==='ENOENT') return false;throw e;}
}

async function runOriginalSolve(s,q,dir,pid,{invoke,ready,configure,onStatus=()=>{}}) {
  const {input,seconds,target=0,threads=16,checkpointSeconds=600,
    minFreeBytes=Math.min(8*2**30,Math.max(2*2**30,Math.ceil(os.totalmem()*.05)))}=q;
  if(!path.isAbsolute(dir) || typeof input!=='string' || !path.isAbsolute(input) || path.extname(input).toLowerCase()!=='.rsl')
    throw Error('GUI solve requires an absolute input RSL and run directory.');
  if(!Number.isFinite(seconds)||seconds<=0 || !Number.isFinite(checkpointSeconds)||checkpointSeconds<=0 ||
     !Number.isFinite(target)||target<0 || !Number.isSafeInteger(minFreeBytes)||minFreeBytes<0 ||
     !Number.isSafeInteger(threads)||threads<1||threads>await s.maxThreadCount()) throw Error('Invalid GUI solve settings.');
  if(os.freemem()<minFreeBytes) throw Error('Insufficient available memory before loading the solution.');
  const runId=path.basename(dir),inputCopy=path.join(dir,runId+'-输入.rsl'),output=path.join(dir,runId+'-结果.rsl');
  const journal=path.join(dir,'original-solve.jsonl'),stopFile=path.join(dir,'stop.request');
  const note=(stage,data={})=>fs.appendFile(journal,JSON.stringify({at:new Date().toISOString(),stage,...data})+'\n');
  if(await exists(output)) throw Error('Output already exists.');
  await fs.copyFile(input,inputCopy,fs.constants.COPYFILE_EXCL);
  async function inspect(file) {
    await s.loadSolution(file);
    const status=await s.solverStatus();
    if(status?.isRunning!==false || status.lastStreet!==3 || !Number.isSafeInteger(status.iterations) || status.iterations<0)
      throw Error('Expected a complete initialized RSL saved through River.');
    return {status,tree:await s.treeParams(),params:JSON.parse(await s.solverParams()),nodes:await s.nodeCount()};
  }
  const original=await inspect(inputCopy),before=original.status;
  const accuracy=original.tree.players?.length===2 && original.tree.initialStreet!==0;
  if(target>(accuracy?0.05:20)) throw Error('Invalid target for current solver mode.');
  await ready(pid);
  const initialUi=await invoke(pid,'Read');
  if(enabled(initialUi,pauseNames)||enabled(initialUi,['Stop','停止'])) throw Error('Original window already has a running task.');
  const opened=await invoke(pid,'OpenResult',{file:inputCopy});
  if(!opened?.visible?.visibleFileNames?.includes(path.basename(inputCopy))) throw Error('GUI did not confirm the exact input copy.');
  await invoke(pid,'ShowTree');
  const config=await configure(pid,{...q,threads,target},s);
  await s.unload();
  // Settings may be edited on a different tab; return to the solver controls.
  await invoke(pid,'ShowTree');
  await note('configured',{inputCopy,config});
  let currentFile=inputCopy,reloaded=before,mayBeRunning=false,observedRunning=false;
  let latestCheckpoint=null,checkpointCount=0,totalSolveMs=0;
  async function readOwned() {
    const ui=await invoke(pid,'Read');
    if(!Array.isArray(ui.text)||!ui.text.includes(path.basename(currentFile)))
      throw Error('Original window no longer confirms the expected RSL: '+path.basename(currentFile));
    return ui;
  }
  async function pause() {
    let ui=await readOwned();
    if(enabled(ui,pauseNames)) {
      await invoke(pid,'Stop');
      const end=performance.now()+30000;
      do {
        ui=await readOwned();
        if(!enabled(ui,pauseNames)&&enabled(ui,startNames)) break;
        if(performance.now()>=end) throw Error('Original solver did not confirm its paused state.');
        await sleep(150);
      } while(true);
    }
    if(enabled(ui,pauseNames)||!enabled(ui,startNames)) throw Error('Cannot verify a stopped original solver.');
    mayBeRunning=false;
    await note('paused',{ui});
  }
  async function save(file) {
    if(await exists(file)) throw Error('Refusing to overwrite '+file);
    const ui=await invoke(pid,'SaveResult',{file});
    if(!ui?.visible?.visibleFileNames?.includes(path.basename(file))) throw Error('GUI did not confirm the saved filename.');
    currentFile=file;
    const saved=await inspect(file);
    await s.unload();
    if(!isDeepStrictEqual(original.tree,saved.tree)||!isDeepStrictEqual(original.params,saved.params)||
      original.nodes!==saved.nodes||saved.status.iterations<reloaded.iterations||saved.status.solveTime<reloaded.solveTime)
      throw Error('Reloaded GUI output has inconsistent iterations, topology, or solver parameters.');
    const metric=(ui.visible.metricText??[]).map(text=>/^(?:Iterations|迭代次数)\s*[:：]\s*([\d,\s]+)$/iu.exec(text)).find(Boolean);
    if(metric && Number(metric[1].replace(/[\s,]/gu,''))!==saved.status.iterations)
      throw Error('The displayed iteration count differs from the saved solver result.');
    reloaded=saved.status;
    await note('verified-save',{file,reloaded,ui});
  }
  let reason=null;
  try {
    let ui=await readOwned();
    if(!enabled(ui,startNames)||enabled(ui,pauseNames)) throw Error('Original solver is not ready to run.');
    // The budget covers active solver time. Exclude time spent saving and reopening checkpoints.
    while(!reason) {
      if(await exists(stopFile)) {reason='stop-request';break;}
      if(os.freemem()<minFreeBytes) {reason='memory-reserve';break;}
      if(totalSolveMs>=seconds*1000) {reason='time-limit';break;}
      if(!enabled(await readOwned(),startNames)) throw Error('Original solver Run button is unavailable.');
      let started=performance.now(),runningThisSegment=false;
      mayBeRunning=true; // Dispatch may succeed even if the action acknowledgement times out.
      await invoke(pid,'Run');
      const checkpointAt=started+checkpointSeconds*1000,end=started+seconds*1000-totalSolveMs;
      let lastRecord=-Infinity;
      for(;;) {
        ui=await readOwned();
        const now=performance.now(),running=enabled(ui,pauseNames);
        if(running) {
          observedRunning=true;runningThisSegment=true;
          if(now-lastRecord>=5000) {await note('running',{ui});lastRecord=now;}
        } else if(enabled(ui,startNames) && (runningThisSegment||now-started>3500)) {
          if(!runningThisSegment&&target===0) throw Error('Run produced no verified running state.');
          reason='engine-or-user-stopped';
        }
        await onStatus({guiPid:pid,phase:running?'running':'checking',text:ui.text,
          elapsedSeconds:(totalSolveMs+now-started)/1000,latestCheckpoint});
        if(await exists(stopFile)) reason='stop-request';
        if(os.freemem()<minFreeBytes) reason='memory-reserve';
        if(!reason && now>=end) reason='time-limit';
        if(reason || now>=checkpointAt) break;
        await sleep(Math.min(350,end-now,checkpointAt-now));
      }
      await pause();
      totalSolveMs+=performance.now()-started;
      if(!reason && totalSolveMs>=seconds*1000) reason='time-limit';
      if(!reason) {
        const file=path.join(dir,runId+'-检查点-'+(++checkpointCount)+'.rsl');
        await save(file);latestCheckpoint=file;
      }
    }
    if (currentFile===inputCopy && totalSolveMs===0) {
      // No run was dispatched. The original window already shows this saved copy.
      return {output:inputCopy,before,after:before,reloaded:before,reason,seconds,threads,target,
        observedRunning,journal,guiPid:pid,latestCheckpoint,wallSeconds:0};
    }
    await save(output);
    if(reloaded.iterations===before.iterations && reason==='time-limit' && target===0)
      throw Error('No native iteration progress in saved GUI output.');
    return {output,before,after:reloaded,reloaded,reason,seconds,threads,target,observedRunning,journal,
      guiPid:pid,latestCheckpoint,wallSeconds:totalSolveMs/1000,engineSeconds:(reloaded.solveTime-before.solveTime)/1000};
  } catch(error) {
    if(mayBeRunning) {
      try {await pause();}
      catch(pauseError) {throw Error(error.message+'; pause could not be confirmed: '+pauseError.message,{cause:error});}
    }
    throw Error(error.message+(latestCheckpoint?' Last verified checkpoint: '+latestCheckpoint:''),{cause:error});
  }
}

module.exports={runOriginalSolve};
