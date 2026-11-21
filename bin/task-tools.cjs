'use strict';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const {spawn, execFile} = require('node:child_process');
const {promisify} = require('node:util');
const {once} = require('node:events');
const {randomUUID} = require('node:crypto');
const {getConfig,assertResultPath} = require('../config.cjs');
const root = path.dirname(__dirname);
const runFile = promisify(execFile);
const readJson = async file => JSON.parse((await fsp.readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
const optionalJson = async file => {
  try {return await readJson(file);} catch(e) {if(e.code==='ENOENT') return null; throw e;}
};

async function cli(script,args) {
  try {
    const {stdout}=await runFile(process.execPath,[path.join(root,script),...args],{
      cwd:root, windowsHide:true, encoding:'utf8', maxBuffer:2**20, timeout:30000,
    });
    return JSON.parse(stdout.trim());
  } catch(e) {
    // doctor intentionally returns nonzero alongside a structured diagnostic.
    if(script==='doctor.cjs' && e.stdout) return JSON.parse(e.stdout.trim());
    throw Error(String(e.stderr||e.message).slice(0,1500));
  }
}

function rejectSpecial(value) {
  if (value && typeof value==='object') for (const [k,v] of Object.entries(value)) {
    if (['__proto__','prototype','constructor'].includes(k)) throw Error('Unsupported request property.');
    rejectSpecial(v);
  }
}
async function existingLocal(value,suffix,directory=false) {
  function assertLocal(p) {
    if (!path.isAbsolute(p) || /^(?:\\\\|\/\/)/.test(p) || p.includes('\0') ||
        (process.platform==='win32' && (!/^[a-z]:[\\/]/i.test(p) || p.slice(2).includes(':'))))
      throw Error('Provide an absolute path on a local drive.');
  }
  assertLocal(value);
  const physical=await fsp.realpath(value);
  assertLocal(physical);
  const stat=await fsp.stat(physical);
  if (!(directory?stat.isDirectory():stat.isFile()) || (suffix && !physical.toLowerCase().endsWith(suffix)))
    throw Error('Invalid local RocketSolver input type.');
  return physical;
}
async function validateRequest(q) {
  rejectSpecial(q);
  if (Buffer.byteLength(JSON.stringify(q))>8*1024*1024) throw Error('Request exceeds 8 MiB.');
  if(q.name && (/[<>:"\\|?*\x00-\x1f]/.test(q.name) || q.name.split('/').some(v=>!v||v==='.'||v==='..')))
    throw Error('Invalid asset name.');
  if(q.input) q.input=await existingLocal(q.input,'.rsl');
  if(q.files) q.files=await Promise.all(q.files.map(f=>existingLocal(f,'.job.rsl')));
  if(q.source) q.source=await existingLocal(q.source,q.kind==='rules'?'.rsr':'.txt');
  if(q.inputDir) q.inputDir=await existingLocal(q.inputDir,null,true);
  if(q.outputDir) q.outputDir=await existingLocal(q.outputDir,null,true);
}
async function directory(id) {
  if (!/^run-[a-zA-Z0-9-]{1,64}$/.test(id)) throw Error('Invalid run ID.');
  const {runsDir}=getConfig();
  const base=await fsp.realpath(runsDir);
  const dir=path.join(base,id);
  if ((await fsp.lstat(dir)).isSymbolicLink() || path.relative(base,await fsp.realpath(dir))!==id)
    throw Error('Run must be in the configured run directory.');
  return dir;
}
function isAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid<1) return false;
  try {process.kill(pid,0); return true;} catch(e) {return e.code==='EPERM';}
}
async function state(id) {
  const dir=await directory(id);
  const stopped=await optionalJson(path.join(dir,'mcp-error.json'));
  const live=await optionalJson(path.join(dir,'status.json'));
  if(live) {
    if(['running','queued-awaiting-user'].includes(live.phase) && (stopped || !isAlive(live.pid)))
      return {...live,phase:'worker-exited',error:stopped?.error??'Worker process is no longer running.'};
    return live;
  }
  if(stopped) return {id,phase:'failed',error:stopped.error};
  const worker=await readJson(path.join(dir,'mcp-worker.json'));
  return {id,phase:isAlive(worker.pid)?'starting':'worker-exited',at:worker.at};
}
async function start(q) {
  await validateRequest(q);
  const {runsDir}=getConfig();
  await fsp.mkdir(runsDir,{recursive:true});
  const id='run-'+randomUUID(), dir=path.join(runsDir,id);
  await fsp.mkdir(dir);
  await fsp.writeFile(path.join(dir,'mcp-input.json'),JSON.stringify(q),{flag:'wx'});
  const child=spawn(process.execPath,[path.join(__dirname,'worker.cjs'),id],{
    cwd:root, detached:true, windowsHide:true, stdio:'ignore',
  });
  // No stdio or IPC handles tie this worker's lifetime to the MCP client.
  await once(child,'spawn');
  child.unref();
  const at=new Date().toISOString();
  await fsp.writeFile(path.join(dir,'mcp-worker.json'),JSON.stringify({pid:child.pid,at}),{flag:'wx'});
  return {runId:id,phase:'submitted',runDirectory:dir};
}

async function result(id,offset=0,limit=24000) {
  const latest=await state(id);
  if(!['complete','completed','stopped'].includes(latest.phase)) throw Error('Result is not final: '+latest.phase);
  const dir=await directory(id);
  const file=path.join(dir,'result.json');
  if((await fsp.lstat(file)).isSymbolicLink()) throw Error('Invalid result file.');
  const handle=await fsp.open(file,'r');
  try {
    const {size}=await handle.stat();
    if(offset>size) throw Error('Result offset out of range.');
    const bytes=Buffer.alloc(Math.min(size-offset,limit+4));
    const {bytesRead}=await handle.read(bytes,0,bytes.length,offset);
    if(bytesRead && (bytes[0]&0xc0)===0x80) throw Error('Offset must be a UTF-8 character boundary.');
    let end=Math.min(bytesRead,limit);
    while(end<bytesRead && (bytes[end]&0xc0)===0x80) end++;
    const text=bytes.toString('utf8',0,end), nextOffset=offset+end<size?offset+end:null;
    return offset===0 && nextOffset===null ? {runId:id,result:JSON.parse(text)} : {runId:id,offset,nextOffset,totalBytes:size,text};
  } finally {await handle.close();}
}
async function dispatch(tool,args) {
  switch(tool) {
    case 'doctor': return cli('doctor.cjs',[]);
    case 'catalog': {
      const c=await cli('bridge.cjs',['catalog']);
      return {...c, nativeMethods:c.nativeMethods.filter(n=>n!=='activate'),interfaces:c.interfaces.filter(e=>e.name!=='activate')};
    }
    case 'start': return start(args.request);
    case 'status': return state(args.runId);
    case 'result': return result(args.runId,args.offset,args.limit);
    case 'stop': {
      const id=args.runId, dir=await directory(id);
      const s=await state(id);
      if(!['starting','running','queued-awaiting-user'].includes(s.phase)) return {runId:id,phase:s.phase,requested:false};
      const q=await optionalJson(path.join(dir,'request.json')) ?? await readJson(path.join(dir,'mcp-input.json'));
      if(!['solve','jobs'].includes(q.action)) throw Error('Only solve and jobs support graceful stopping.');
      await fsp.writeFile(assertResultPath(path.join(dir,'stop.request')),'',{flag:'a'});
      return {runId:id,phase:s.phase,requested:true};
    }
    case 'queue': {
      const dir=await directory(args.runId);
      const q=await readJson(path.join(dir,'request.json'));
      const s=await state(args.runId);
      if(q.action!=='jobs'||q.execution!=='native'||s.phase!=='running'||!s.status?.runDir)
        throw Error('This operation requires a running, explicitly native Jobs batch.');
      const batch=await fsp.realpath(s.status.runDir);
      if(path.dirname(batch).toLowerCase()!==dir.toLowerCase()) throw Error('Invalid batch directory.');
      return require('../jobs.cjs').requestJobQueue(batch,{id:args.id,pending:args.pending});
    }
    default: throw Error('Unknown RocketSolver tool.');
  }
}
module.exports={dispatch};
