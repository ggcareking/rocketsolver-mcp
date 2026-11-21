'use strict';
const cp=require('node:child_process');
const {promisify}=require('node:util');
const fs=require('node:fs');
const path=require('node:path');
const {setTimeout:sleep}=require('node:timers/promises');
const exec=promisify(cp.execFile);
async function invoke(pid,action,options={}) {
  const page=['OpenResult','SaveResult','Snapshot'].includes(action);
  const script=path.join(__dirname,page?'original-pages.ps1':'original-controls.ps1');
  const args=['-NoProfile','-STA','-File',script,'-WindowPid',String(pid),'-Action',action];
  if(options.file) args.push('-File',options.file);
  const {stdout}=await exec('pwsh.exe',args,{windowsHide:true,timeout:65000,encoding:'utf8',maxBuffer:2**22});
  return JSON.parse(stdout.replace(/^\uFEFF/,'').trim());
}
const hasButton=(ui,names)=>ui.buttons.some(b=>names.includes(b.name)&&b.enabled);
async function ready(pid) {
  const end=Date.now()+30000;
  while(Date.now()<end) {
    const ui=await invoke(pid,'Read');
    if(ui.text.includes('批量任务')||ui.text.includes('Jobs')) return ui;
    await sleep(250);
  }
  throw Error('RocketSolver did not publish its original page controls.');
}
async function configure(pid,q,s) {
  const tree=s.treeParams(),accuracy=tree.players?.length===2&&tree.initialStreet!==0;
  const fields=[['Threads',q.threads,'ShowSettings'],[accuracy?'AccuracyPercent':'Entropy',accuracy?q.target*100:q.target,'ShowTree']];
  const settings=[];
  for(const [field,value,tab] of fields) {
    await invoke(pid,tab);
    const args=['-NoProfile','-STA','-File',path.join(__dirname,'original-config.ps1'),'-WindowPid',String(pid),'-Field',field];
    const read=async(...action)=>JSON.parse((await exec('pwsh.exe',[...args,...action],{windowsHide:true,timeout:15000})).stdout.trim());
    const prior=await read('-Action','Read');
    const verified=Number(prior.value)===value?prior:await read('-Action','Set','-Value',String(value));
    if(Number(verified.value)!==value) throw Error('The original settings control did not confirm '+field);
    settings.push({field,prior:prior.value,value});
  }
  return settings;
}
function checkEmpty(view) {
  if(view?.toolbarSaveEnabled!==false || view.ownedDialogCount!==0 ||
     !Array.isArray(view.visibleFileNames) || view.visibleFileNames.length ||
     !Array.isArray(view.metricText) || view.metricText.length) {
    throw Error('The original window has a solution, unsaved work, an open dialog, or an unverified state. Use a new empty original window.');
  }
}
async function requireEmptyWindow(pid,call=invoke) {
  checkEmpty(await call(pid,'Snapshot'));
}
function presenter(pid,call=invoke) {
  let confirmedFile=null;
  return async(file,tab)=>{
    if(!path.isAbsolute(file)) throw Error('Presentation requires an absolute RSL path.');
    const full=path.resolve(file),leaf=path.basename(full);
    const before=await call(pid,'Snapshot');
    const priorLeaf=confirmedFile && path.basename(confirmedFile);
    if(confirmedFile && (before.ownedDialogCount!==0 || !before.visibleFileNames.includes(priorLeaf)))
      throw Error('The original window changed since the previous verified presentation.');
    if(full.toLowerCase()!==confirmedFile?.toLowerCase()) {
      if(before.visibleFileNames.some(name=>name.toLowerCase()===leaf.toLowerCase()))
        throw Error('The window already shows this filename. Its absolute path cannot be distinguished.');
      if(!confirmedFile) checkEmpty(before);
      const opened=await call(pid,'OpenResult',{file:full});
      if(opened?.action!=='OpenResult' || typeof opened.file!=='string' || path.resolve(opened.file).toLowerCase()!==full.toLowerCase() ||
         !opened.visible?.visibleFileNames?.includes(leaf))
        throw Error('The original file dialog did not confirm the exact requested file.');
      confirmedFile=full;
    }
    await call(pid,tab==='explorer'?'ShowStrategy':'ShowTree');
    const ui=await call(pid,'Read');
    const names=tab==='explorer'?['底池权益','Equity','EV']:['应用下注尺度','Apply bet sizes','撤销','Undo'];
    const verified=ui.text.includes(leaf)&&ui.buttons.some(b=>names.includes(b.name));
    if(!verified) throw Error('The requested solution and original tab were not both visible.');
    return {verified,tab,file,pid,display:ui.text};
  };
}
async function runGuiJobs(s,info,dir,update=()=>{}) {
  const pid=info.guiPid;
  const journal=path.join(dir,'original-gui.jsonl');
  const record=(stage,ui)=>fs.appendFileSync(journal,JSON.stringify({at:new Date().toISOString(),stage,ui})+'\n');
  const key=p=>path.resolve(p).toLowerCase();
  const files=new Set(info.jobs.map(j=>key(j.file)));
  const list=()=>s.readJobs(info.inputDir,info.outputDir);
  await ready(pid);
  await invoke(pid,'ShowJobs');
  let ui=await invoke(pid,'Read');
  const labels=info.jobs.map(j=>j.fileName.replace(/\.job\.rsl$/i,''));
  if(!hasButton(ui,['开始任务','Start jobs']) || !labels.every(n=>ui.text.some(t=>t.includes(n))))
    throw Error('The original Jobs page did not show the expected queue and enabled Start jobs button.');
  const pending=(await list()).filter(j=>!j.finished);
  if(pending.length!==files.size || pending.some(j=>!files.has(key(j.file)))) throw Error('The pending queue changed.');
  record('ready',ui);
  if(fs.existsSync(path.join(dir,'stop.request'))) {
    record('stopped-before-start',ui);
    return {...info,phase:'stopped',observedRunning:false,journal,pendingFiles:pending.map(j=>j.file)};
  }
  // The desktop application uses its current profile when starting the queue.
  const config=await require('./gui-queue.cjs').readGuiConfig(s);
  if(key(config.inputDir)!==key(info.inputDir) || key(config.outputDir)!==key(info.outputDir))
    throw Error('RocketSolver Jobs directories changed after staging. Check the original Jobs settings.');
  await invoke(pid,'StartJobs');
  let observedRunning=false, idle=0,requestedStop=false,lastRecord=0;
  for(;;) {
    ui=await invoke(pid,'Read');
    const running=hasButton(ui,['停止','Stop']);
    if(running && (!observedRunning||Date.now()-lastRecord>=5000)) {record('running',ui);lastRecord=Date.now();}
    observedRunning ||= running;
    const rows=(await list()).filter(j=>files.has(key(j.file)));
    if(rows.length!==files.size) throw Error('The original task list changed during execution.');
    if(!running && rows.every(j=>j.finished)) {
      for(const j of rows) {
        const st=fs.statSync(j.outputPath);
        if(st.isDirectory()?fs.readdirSync(j.outputPath).length===0:!st.isFile()||!st.size) throw Error('Missing job output.');
      }
      record('completed',ui);
      return {...info,phase:'completed',observedRunning,journal,jobs:rows};
    }
    if(!running && ++idle>=5) {
      record('stopped',ui);
      if(requestedStop || observedRunning) return {...info,phase:'stopped',observedRunning,journal,jobs:rows};
      throw Error('Start jobs did not produce an observable running or completed job.');
    }
    if(running) idle=0;
    if(!requestedStop && running && fs.existsSync(path.join(dir,'stop.request'))) {
      await invoke(pid,'StopJobs'); requestedStop=true;
    }
    update({guiPid:pid,phase:running?'running':'checking',text:ui.text});
    await sleep(600);
  }
}
module.exports={invoke,ready,runGuiJobs,configure,requireEmptyWindow,presenter};
