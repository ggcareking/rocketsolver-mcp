'use strict';
// Original-window jobs run in RocketSolver itself. Node-API prepares or verifies files.
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const {build,getConfig,hashFile,assertResultPath} = require('./config.cjs');
const {runtime,addon,archive,runsDir:runs,appDir,userDataDir,nodeSha256} = getConfig();
// The entire subprocess tree inherits a known Node executable even when a GUI MCP host has a limited PATH.
process.env.ROCKETSOLVER_MCP_HOST_NODE = process.execPath;
function optionalState(read) {
  try {return read();} catch {return null;} // UI also permits a tree with no initialized solver.
}
async function saveToNewFile(s,dir,options) {
  const status=optionalState(()=>s.solverStatus());
  if(status?.isRunning) await s.stop();
  const street=Object.hasOwn(options,'lastStreet')?options.lastStreet:(status?3:null);
  if (street!==null && (!Number.isInteger(street)||street<0||street>3)) throw Error('Invalid save street.');
  const output=path.join(dir,'solution.rsl');
  const params=street===null?(options.solverParams??optionalState(()=>JSON.parse(s.solverParams()))):null;
  const nodes=s.nodeCount();
  await s.saveSolution(output,JSON.stringify(street),JSON.stringify(params),'null');
  await s.unload(); await s.loadSolution(output);
  const reloaded=s.nodeCount();
  if(street===3 && nodes!==reloaded) throw Error('Reloaded node count differs.');
  return {output,nodes:reloaded,requestedLastStreet:street};
}
function write(file, value) {
  const tmp = file + '.new';
  fs.writeFileSync(tmp, JSON.stringify(value, (_, v) =>
    typeof v === 'bigint' ? v.toString() : ArrayBuffer.isView(v) ? Array.from(v) : v, 2), {flush:true});
  fs.renameSync(tmp, file);
}
function takeLease(file,id) {
  try {
    fs.writeFileSync(file,JSON.stringify({id,pid:process.pid,at:new Date().toISOString()}),{flag:'wx',flush:true});
  } catch(error) {
    if(error.code!=='EEXIST') throw error;
    throw Error('Another RocketSolver task holds '+file+'. Check its status before retrying.');
  }
}
async function main() {
  const [cmd, arg] = process.argv.slice(2);
  if (cmd === 'status' || cmd === 'stop' || cmd==='queue') {
    if (!arg || !/^run-[a-zA-Z0-9-]+$/.test(arg)) throw Error('Provide the run ID.');
    const dir = path.join(runs, arg);
    const state = JSON.parse(fs.readFileSync(path.join(dir,'status.json')));
    const active=()=>['running','queued-awaiting-user'].includes(state.phase);
    if (active()) {
      try { process.kill(state.pid,0); } catch { state.phase = 'worker-exited'; }
    }
    if (cmd === 'stop' && active()) {
      const action=JSON.parse(fs.readFileSync(path.join(dir,'request.json'))).action;
      if(!['solve','jobs'].includes(action)) throw Error('This request does not have a background solve or job queue.');
      fs.closeSync(fs.openSync(assertResultPath(path.join(dir,'stop.request')),'a'));
    }
    if(cmd==='queue') {
      if(state.phase!=='running' || !state.status?.runDir) throw Error('No active batch for this ID.');
      await require('./jobs.cjs').requestJobQueue(state.status.runDir,JSON.parse(fs.readFileSync(process.argv[4],'utf8').replace(/^\uFEFF/,'')));
    }
    console.log(JSON.stringify(state)); return;
  }
  if (hashFile(runtime)!==nodeSha256) throw Error('Local Node cache changed. Run node doctor.cjs.');
  if (path.resolve(process.execPath).toLowerCase() !== runtime.toLowerCase()) {
    const child = cp.spawnSync(runtime,[__filename,...process.argv.slice(2)],{stdio:'inherit',windowsHide:true});
    if (child.error) throw child.error;
    process.exitCode = child.status ?? 1; return;
  }
  if (hashFile(archive) !== build.archiveSha256 ||
      hashFile(addon) !== build.addonSha256)
    throw Error('Installation changed. Recheck the installed ABI with REA.');
  process.chdir(appDir);
  const s = require(addon);
  if (cmd === 'catalog') {
    const advanced=require('./advanced.cjs').OPERATIONS;
    const routes=Object.fromEntries(advanced.map(k=>[k,'plan']));
    for (const [route,methods] of Object.entries({
      inspect:['loadSolution'],save:['saveSolution'],solve:['run','stop'],subtree:['saveSubtreeToFile'],
      jobs:['readJobs','updateJobQueue','startJobs','stopJob','jobStatus'],activate:['activate']
    })) for(const k of methods) routes[k]=route;
    const nativeMethods=Object.keys(s).filter(k=>typeof s[k]==='function');
    const interfaces=nativeMethods.map(name=>({name,entry:routes[name]??null}));
    console.log(JSON.stringify({version:build.version,maxThreads:s.maxThreadCount(),nativeMethods,advanced,interfaces},null,2)); return;
  }
  // Only an explicit account operation reads a credential via private stdin.
  // No account keys, responses or native exception texts go into run records.
  if (cmd === 'activate') {
    if(process.stdin.isTTY || arg!==undefined) throw Error('Activation expects only private piped input.');
    const credential=fs.readFileSync(0,'utf8').trim();
    if(!credential) throw Error('No activation credential supplied.');
    try {
      const reply=JSON.parse(await s.activate(credential));
      if(!reply || typeof reply!=='object') throw Error();
      console.log(JSON.stringify({nativeResponseReceived:true,code:reply.code==='OK'?'OK':null}));
    } catch {throw Error('Native activation failed.');}
    return;
  }
  if (cmd !== 'request' || !path.isAbsolute(arg ?? '')) throw Error('Use catalog | request ABSOLUTE.json | status ID | stop ID');
  const q = JSON.parse(fs.readFileSync(arg,'utf8').replace(/^\uFEFF/,''));
  fs.mkdirSync(runs,{recursive:true});
  const reserved=process.env.ROCKETSOLVER_MCP_RUN_ID;
  if(reserved && !/^run-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(reserved)) throw Error('Invalid reserved MCP run ID.');
  const dir=reserved?path.join(runs,reserved):fs.mkdtempSync(path.join(runs,'run-'));
  if(reserved) {
    const info=fs.lstatSync(dir);
    if(!info.isDirectory()||info.isSymbolicLink()||fs.existsSync(path.join(dir,'status.json')))
      throw Error('Invalid or already used MCP run directory.');
  }
  const id = path.basename(dir);
  const stopFile = path.join(dir,'stop.request');
  const state = (phase, details={}) => write(path.join(dir,'status.json'),{id,pid:process.pid,phase,at:new Date().toISOString(),...details});
  fs.writeFileSync(path.join(dir,'request.json'),JSON.stringify(q,null,2),{flag:'wx',flush:true});
  state('running'); console.log(JSON.stringify({id,dir}));
  const leases=[];
  try {
    if(!q || typeof q!=='object' || Array.isArray(q)) throw Error('Expected a RocketSolver request object.');
    const visible=q.execution!=='native' && ['jobs','solve','plan','inspect','save','subtree'].includes(q.action);
    const usesCompute=['solve','jobs'].includes(q.action) || (q.action==='plan' && Array.isArray(q.steps) &&
      q.steps.some(step=>['newSolution','addNode','deleteNode','populate','initialize','lockStrategy','clearTree','undoLastPopulation'].includes(step?.op)));
    if (visible) {
      // Different workspaces can still drive windows sharing the same original profile.
      const file=path.join(userDataDir,'.rocketsolver-mcp-gui.lock');
      takeLease(file,id);leases.push(file);
    }
    if (visible || usesCompute) {
      const file=path.join(runs,'compute.lock');
      takeLease(file,id);leases.push(file);
    }
    if (q.input !== undefined && (!path.isAbsolute(q.input) || !q.input.toLowerCase().endsWith('.rsl') || !fs.statSync(q.input).isFile()))
      throw Error('Expected an existing absolute RSL path.');
    if (['inspect','save','subtree','prepareJob'].includes(q.action) && !q.input) throw Error('Missing input RSL.');
    if (q.action==='jobs' && q.execution!=='native') {
      const queued=await require('./gui-queue.cjs').stageForGui(s,q,dir);
      const file=path.join(dir,'result.json');
      write(file,queued); state('queued-awaiting-user',{file});
      queued.guiPid=await require('./open-original.cjs').openOriginal();
      write(file,queued);
      const completed=await require('./original-flow.cjs').runGuiJobs(s,queued,dir,status=>state('running',{status}));
      write(file,completed); state(completed.phase==='completed'?'complete':completed.phase,{file});
      console.log(JSON.stringify({id,file,phase:completed.phase})); return;
    }
    let guiPid;
    const ui=require('./original-flow.cjs');
    if(visible) {
      if(q.windowPid!==undefined && (!Number.isSafeInteger(q.windowPid)||q.windowPid<1)) throw Error('Invalid original window PID.');
      guiPid=q.windowPid??await require('./open-original.cjs').openOriginal();
      await ui.ready(guiPid);
      await ui.requireEmptyWindow(guiPid);
    }
    if (q.input && q.action !== 'solve' && !(visible&&q.action==='plan')) await s.loadSolution(q.input);
    let result;
    switch(q.action) {
      case 'inspect':
        result={nodes:s.nodeCount(),tree:s.treeParams(),solver:optionalState(()=>JSON.parse(s.solverParams())),status:optionalState(()=>s.solverStatus())}; break;
      case 'solve':
        result=visible?await require('./gui-solve.cjs').runOriginalSolve(s,q,dir,guiPid,{...ui,onStatus:status=>state('running',{status})}):
          await require('./solve.cjs').solve(s,{...q,threads:q.threads??16,output:path.join(dir,'solution.rsl'),stopFile,onStatus:value=>state('running',{status:value})}); break;
      case 'plan':
        if(visible) {
          const select=(key,board,frame)=>require('./original-node.cjs').selectOriginalNode(s,guiPid,key,board,{file:frame.file,tab:frame.tab});
          result=await require('./visible-plan.cjs').runVisiblePlan(s,q,dir,{present:ui.presenter(guiPid),select});
          result.guiPid=guiPid; break;
        }
        result=await require('./advanced.cjs').executePlan(s,q);
        if(q.save) Object.assign(result,await saveToNewFile(s,dir,typeof q.save==='object'?q.save:{}));
        else if(optionalState(()=>s.solverStatus())?.isRunning) await s.stop();
        break;
      case 'save': result=await saveToNewFile(s,dir,q); break;
      case 'library': result=await require('./library.cjs').library(q,dir); break;
      case 'prepareJob': result=await require('./jobs.cjs').prepareJob(s,q,dir); break;
      case 'jobs': result=await require('./jobs.cjs').runJobs(s,q,dir,{onStatus:value=>state('running',{status:value}),shouldStop:()=>fs.existsSync(stopFile)}); break;
      case 'listJobs': result=await require('./jobs.cjs').readJobLibrary(s,q); break;
      case 'subtree': result=await require('./jobs.cjs').exportSubtree(s,q,dir); break;
      default: throw Error('Unknown request action.');
    }
    if(visible && ['inspect','save','subtree'].includes(q.action))
      result.gui=await ui.presenter(guiPid)(result.output??result.file??q.input,'builder');
    const file = path.join(dir,'result.json'); write(file,result); state('complete',{file}); console.log(JSON.stringify({id,file}));
  } catch(e) {state('failed',{error:e.message});throw e;}
  finally {
    for(const file of leases.reverse()) {
      const owner=JSON.parse(fs.readFileSync(file,'utf8'));
      if(owner.id===id && owner.pid===process.pid) fs.unlinkSync(file);
    }
  }
}
main().catch(e=>{console.error(e.message);process.exitCode=1});
