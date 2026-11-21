'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {setTimeout: sleep} = require('node:timers/promises');
const {assertResultPath} = require('./config.cjs');
const boardSizes = [0, 3, 4, 5];

function filename(value, suffix) {
  if (typeof value !== 'string' || !value.toLowerCase().endsWith(suffix) ||
      /[<>:"/\\|?*\x00-\x1f]/.test(value) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(value)) {
    throw Error('Expected a plain file name ending in ' + suffix);
  }
  return value;
}

async function newDir(parent, prefix) {
  const workDir = assertResultPath(parent);
  await fs.mkdir(workDir, {recursive:true});
  return fs.mkdtemp(path.join(workDir, prefix));
}

function checkedJobOutput(outputs, value) {
  const physical = assertResultPath(value);
  const rel = path.relative(outputs, physical);
  if (!rel || rel.startsWith('..'+path.sep) || rel==='..' || path.isAbsolute(rel)) throw Error('Unexpected native output location');
  return physical;
}

function cards(board) {
  if (!Array.isArray(board) || new Set(board).size !== board.length ||
      board.some(n => !Number.isInteger(n) || n < 0 || n > 51)) throw Error('Invalid board');
}

async function validFile(file) {
  const st = await fs.stat(file);
  if (!st.isFile() || !st.size) throw Error('Missing or empty file: ' + file);
}

async function prepareJob(native, req, workDir) {
  const name = filename(req.name ?? 'solution.job.rsl', '.job.rsl');
  const tree = native.treeParams();
  const initial = tree?.initialStreet;
  if (!Number.isInteger(initial) || initial < 0 || initial > 3) throw Error('No usable tree loaded');
  const lastStreet = req.lastStreet ?? 3;
  if (!Number.isInteger(lastStreet) || lastStreet < initial || lastStreet > 3) throw Error('Invalid lastStreet');
  const params = req.solverParams ?? JSON.parse(native.solverParams());
  if (!params || !Array.isArray(params.board) || !Array.isArray(params.ranges)) throw Error('Provide solverParams for this tree');
  const boards = req.boards ?? (initial ? [params.board] : []);
  if (!Array.isArray(boards) || (initial === 0 ? boards.length !== 0 : !boards.length)) throw Error('Invalid list of boards for this street');
  for (const board of boards) {
    cards(board);
    if (board.length !== boardSizes[initial]) throw Error('Board length differs from initial street');
  }
  const target = req.target, timeout = req.timeoutSeconds ?? 0;
  if (!Number.isFinite(target) || target < 0 || !Number.isSafeInteger(timeout) || timeout < 0) throw Error('Invalid job target or timeoutSeconds');
  const file = path.join(await newDir(workDir,'prepared-'), name);
  await native.saveSolution(file,'null',JSON.stringify(params),JSON.stringify({target,lastStreet,boards:boards.flat(),timeout}));
  await validFile(file);
  return {file};
}

async function exportSubtree(native, req, workDir) {
  const name = filename(req.name ?? 'subtree.rsl', '.rsl');
  const {node, board} = req;
  if (typeof node !== 'string' || !Array.isArray(JSON.parse(node))) throw Error('Expected a serialized node key');
  cards(board);
  const state = native.pokerTableState(node);
  const tree = native.treeParams();
  const status = native.solverStatus();
  if (!state?.actions?.length || !tree || !status || state.street <= tree.initialStreet ||
      state.street > status.lastStreet + 1 || state.players.some(p => p.acted || (p.withCards && p.stack <= 0)) ||
      board.length < boardSizes[state.street - 1] || board.length > boardSizes[state.street]) {
    throw Error('This node and board cannot be exported as a subtree');
  }
  const file = path.join(await newDir(workDir,'subtree-'), name);
  await native.saveSubtreeToFile(file,node,board);
  await validFile(file);
  return {file};
}

async function hasStopFile(dir) {
  try { await fs.access(path.join(dir,'stop.request')); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

async function readJobLibrary(native, {inputDir,outputDir}) {
  for (const dir of [inputDir,outputDir]) {
    if (typeof dir !== 'string' || !path.isAbsolute(dir) || !(await fs.stat(dir)).isDirectory()) throw Error('Expected existing absolute inputDir and outputDir');
  }
  return native.readJobs(inputDir,outputDir);
}

function validateRequest(request) {
  if (typeof request?.id !== 'string' || !/^[a-z0-9_-]{1,64}$/i.test(request.id) ||
      !Array.isArray(request.pending)) throw Error('Invalid queue request ID or pending list');
  for (const name of request.pending) filename(name,'.job.rsl');
  if (new Set(request.pending.map(n=>n.toLowerCase())).size !== request.pending.length) throw Error('Duplicate job name');
}

async function readJson(file) {
  try { return JSON.parse((await fs.readFile(file,'utf8')).replace(/^\uFEFF/,'')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function publishJson(file,data,exclusive=false) {
  const temp=path.join(path.dirname(file),'.queue-'+randomUUID()+'.tmp');
  await fs.writeFile(temp,JSON.stringify(data),'utf8');
  try {
    if (exclusive) await fs.link(temp,file); else await fs.rename(temp,file);
  } finally { await fs.rm(temp,{force:true}); }
}

async function requestJobQueue(runDir,{id=randomUUID(),pending}) {
  const request={id,pending};
  validateRequest(request);
  if (!path.isAbsolute(runDir) || !/^jobs-[a-zA-Z0-9]{6}$/.test(path.basename(runDir))) throw Error('Expected an absolute jobs run directory');
  const control=assertResultPath(path.join(runDir,'queue.request.json'));
  const receipt=await readJson(path.join(runDir,'receipts','id-'+id+'.json'));
  if (receipt) {
    if (JSON.stringify(receipt.requested)!==JSON.stringify(pending)) throw Error('Request ID already used with different contents');
    return receipt;
  }
  const marker=await readJson(path.join(runDir,'queue.control.json'));
  if (!Number.isSafeInteger(marker?.pid) || marker.pid < 1) throw Error('Queue controller is no longer active');
  try {process.kill(marker.pid,0);} catch {throw Error('Queue controller is no longer active');}
  try {await publishJson(control,request,true);}
  catch(error) {
    if(error.code!=='EEXIST') throw error;
    const existing=await readJson(control);
    if(existing?.id!==id || JSON.stringify(existing?.pending)!==JSON.stringify(pending)) throw Error('Another queue request is pending');
  }
  return {id,state:'submitted'};
}

async function runJobs(native, req, workDir, hooks={}) {
  const {files,threads=16} = req;
  if (!Array.isArray(files) || !files.length) throw Error('Provide at least one .job.rsl');
  if (!Number.isSafeInteger(threads) || threads < 1 || threads > native.maxThreadCount()) throw Error('Invalid thread count');
  if (native.jobStatus()) throw Error('A native job is already active');
  const runDir = await newDir(workDir,'jobs-');
  const inputs = path.join(runDir,'input'), outputs = path.join(runDir,'output');
  await fs.mkdir(inputs); await fs.mkdir(outputs);
  const receipts=path.join(runDir,'receipts');
  await fs.mkdir(receipts);
  const queue = [];
  for (const source of files) {
    if (!path.isAbsolute(source)) throw Error('Expected an absolute job path');
    await validFile(source);
    const dest = path.join(inputs,filename(path.basename(source),'.job.rsl'));
    await fs.copyFile(source,dest,fs.constants.COPYFILE_EXCL);
    queue.push(dest);
  }
  const read = () => native.readJobs(inputs,outputs);
  const rows = await read();
  const matchesQueue = list => Array.isArray(list) && list.length === queue.length && queue.every(p =>
    list.some(item => typeof item.file === 'string' && path.resolve(item.file).toLowerCase() === p.toLowerCase()));
  if (!matchesQueue(rows) || rows.some(row => row.finished)) throw Error('Native job list differs from requested unfinished queue');
  for (const row of rows) checkedJobOutput(outputs,row.outputPath);
  const removed = new Set();
  const removedKeys = new Set();
  let order = queue.slice();
  const control = path.join(runDir,'queue.request.json'), marker=path.join(runDir,'queue.control.json');
  async function applyRequest(status) {
    let request,ack;
    try {
      request=await readJson(control);
      if (!request) return;
      validateRequest(request);
      const prior=await readJson(path.join(receipts,'id-'+request.id+'.json'));
      if(prior) {
        if(JSON.stringify(prior.requested)!==JSON.stringify(request.pending)) throw Error('Request ID already used');
        ack=prior;
      } else {
        if (!status?.file) throw Error('Queue is not running');
        const updated=await read();
        if (!matchesQueue(updated)) throw Error('Job list changed');
        const running=path.resolve(status.file).toLowerCase();
        if (native.jobStatus()?.file !== status.file) return; // Retry after the native transition.
        const candidates=order.filter(file=>file.toLowerCase()!==running && updated.some(row =>
          path.resolve(row.file).toLowerCase()===file.toLowerCase() && !row.finished));
        const byName=new Map(candidates.map(file=>[path.basename(file).toLowerCase(),file]));
        const next=request.pending.map(name=>{
          const file=byName.get(name.toLowerCase());
          if(!file) throw Error('Unknown, removed, active or finished job: '+name);
          return file;
        });
        const kept=new Set(next);
        native.updateJobQueue(next);
        for(const file of candidates) if (!kept.has(file)) {
          removed.add(file); removedKeys.add(file.toLowerCase());
        }
        order=order.filter(file=>!candidates.includes(file)).concat(next);
        ack={id:request.id,state:'applied',requested:request.pending,pending:next.map(f=>path.basename(f)),removed:[...removed].map(f=>path.basename(f))};
      }
    } catch(error) {
      ack={id:request?.id??null,state:'rejected',requested:request?.pending,error:error.message};
    }
    if(typeof ack.id==='string' && /^[a-z0-9_-]{1,64}$/i.test(ack.id)) {
      try {await publishJson(path.join(receipts,'id-'+ack.id+'.json'),ack,true);}
      catch(error){if(error.code!=='EEXIST')throw error;}
    }
    await publishJson(path.join(runDir,'queue.ack.json'),ack);
    await fs.rm(control);
  }
  let active=false, launchError;
  try {
    await publishJson(marker,{pid:process.pid},true);
    await hooks.onStatus?.({phase:'ready',runDir,outputs});
    if (await hooks.shouldStop?.() || await hasStopFile(runDir)) return {phase:'stopped',runDir,outputs};
    const launch = native.startJobs(queue,outputs,threads);
    active=true;
    Promise.resolve(launch).catch(error=>{ launchError=error; });
    let idleSince=Date.now(), currentFile;
    for (;;) {
      if (launchError) throw launchError;
      const status = native.jobStatus();
      await applyRequest(status);
      if (status) {
        idleSince=Date.now();
        if (status.file && status.file !== currentFile) {
          const updated = await read();
          if (!matchesQueue(updated)) throw Error('Unexpected change in native job list');
          const remaining = order.filter(p => updated.some(row => !row.finished &&
            path.resolve(row.file).toLowerCase() === p.toLowerCase()) && path.resolve(status.file).toLowerCase() !== p.toLowerCase());
          native.updateJobQueue(remaining);
          currentFile=status.file;
        }
      } else {
        const final = await read();
        const retained=final.filter(row=>!removedKeys.has(path.resolve(row.file).toLowerCase()));
        if (matchesQueue(final) && retained.every(job => job.finished)) {
          active=false;
          for (const row of final.filter(row=>row.finished)) {
            const st = await fs.stat(checkedJobOutput(outputs,row.outputPath));
            if (st.isDirectory() ? !(await fs.readdir(row.outputPath)).length : !st.isFile() || !st.size) throw Error('Missing native job output');
          }
          return {phase:'completed',runDir,outputs,jobs:retained,removed:[...removed].map(f=>path.basename(f))};
        }
        if (Date.now()-idleSince>15000) throw Error('Native job queue idle with unfinished jobs');
      }
      if (await hooks.shouldStop?.() || await hasStopFile(runDir)) {
        await native.stopJob(); active=false;
        return {phase:'stopped',runDir,outputs,jobs:await read()};
      }
      await hooks.onStatus?.({phase:'running',runDir,outputs,status});
      await sleep(500);
    }
  } finally {
    try {
      if (active) await native.stopJob();
    } finally {
      await fs.rm(marker,{force:true});
      await applyRequest(null);
    }
  }
}

module.exports = {prepareJob,runJobs,exportSubtree,readJobLibrary,requestJobQueue};
