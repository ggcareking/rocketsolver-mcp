'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const {createHash, randomUUID} = require('node:crypto');
const {createReadStream} = require('node:fs');
const {isDeepStrictEqual} = require('node:util');
const {prepareJob} = require('./jobs.cjs');

const {build,getConfig,assertResultPath}=require('./config.cjs');
const {userDataDir:dataHome,archive:app}=getConfig();
async function digest(file) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest('hex');
}

async function readGuiConfig(s) {
  const {threadCount,jobsOutDir} = JSON.parse(await fs.readFile(path.join(dataHome,'config.json'),'utf8'));
  const max = await s.maxThreadCount();
  const threads = threadCount ?? Math.max(max >= 16 ? max-2 : max-1,1);
  const inputDir = path.resolve(dataHome,'data/jobs');
  const outputDir = jobsOutDir ?? path.join(inputDir,'output');
  if (!Number.isSafeInteger(threads) || threads < 1 || threads > max || !path.isAbsolute(outputDir))
    throw Error('RocketSolver 的线程数或任务输出目录无效。');
  // The original Jobs page writes both staged job copies and final RSLs.
  // Validate both before creating either directory.
  return {threads,inputDir:assertResultPath(inputDir),outputDir:assertResultPath(outputDir)};
}

function key(file) { return path.resolve(file).toLowerCase(); }
async function existing(file) {
  try {return await fs.lstat(file);}
  catch(error) {if(error.code==='ENOENT') return null; throw error;}
}
async function writablePhysicalDir(dir) {
  await fs.mkdir(dir,{recursive:true});
  return fs.realpath(dir);
}

async function validateSource(file,suffix) {
  if(typeof file!=='string' || !path.isAbsolute(file) || !file.toLowerCase().endsWith(suffix) ||
     !(await fs.stat(file)).isFile()) throw Error('需要绝对路径的 '+suffix+' 文件。');
}

async function checkFresh(s,tree,params) {
  const status = await s.solverStatus();
  if (status?.iterations!==0 || status?.solveTime!==0 || status?.isRunning!==false || status?.lastStreet!==3)
    throw Error('原版批处理会从零初始化，无法保留已有迭代或接续部分保存的结果。');
  // With five known cards there is exactly one board to inspect throughout the tree.
  // Earlier streets can have locks on unseen runouts; checking the root mask is insufficient.
  if(tree.initialStreet!==3 || params?.board?.length!==5)
    throw Error('无法证明所有公共牌分支都没有节点锁。请使用原生任务文件。');
  const pending=['["Root"]'];
  const seen=new Set();
  while(pending.length) {
    const node=pending.pop();
    if(seen.has(node)) throw Error('无法验证重复节点。');
    seen.add(node);
    const children=await s.treeViewChildren(node);
    if(!Array.isArray(children)) throw Error('无法验证全部节点。');
    if(children.length) {
      const [strategy]=await s.strategy(node,params.board,false);
      if(strategy?.locked?.length!==1326 || strategy.locked.some(Boolean))
        throw Error('源文件含节点锁，或无法验证锁掩码，不能转换成 GUI 批处理。');
      for(const child of children) pending.push(child.key);
    }
  }
  if(seen.size!==await s.nodeCount()) throw Error('锁检查未覆盖整棵树。');
  return 'all-river-node-locks-verified';
}

async function stageForGui(s,q,dir) {
  if(!path.isAbsolute(dir) || !(await fs.stat(dir)).isDirectory()) throw Error('需要独立的任务记录目录。');
  if(await digest(app)!==build.archiveSha256 || ['readJobs','saveSolution','loadSolution','maxThreadCount'].some(k=>typeof s[k]!=='function'))
    throw Error('当前安装与已核验的 RocketSolver 1.15.0 接口不一致。');
  if(!['solve','jobs'].includes(q.action)) throw Error('原版 Jobs 队列只接受求解任务。');
  const config=await readGuiConfig(s);
  if((q.threads??16)!==config.threads) throw Error('任务要求 '+(q.threads??16)+' 线程，RocketSolver 当前配置为 '+config.threads+' 线程。');
  const inputDir=await writablePhysicalDir(config.inputDir);
  const outputDir=await writablePhysicalDir(config.outputDir);
  const id=randomUUID();
  const stage=await fs.mkdtemp(path.join(dir,'gui-queue-'));
  const previewOut=path.join(stage,'output');
  const previews=path.join(stage,'input');
  await fs.mkdir(previews);await fs.mkdir(previewOut);
  const sources=[],published=[];
  const guard=path.join(inputDir,'.rocket-bridge-staging.lock');
  const lease=await fs.open(guard,'wx');
  try {
    await lease.writeFile(JSON.stringify({id,dir,pid:process.pid}));
    async function checkQueue(expected) {
      const rows=await s.readJobs(inputDir,outputDir);
      if(!Array.isArray(rows)) throw Error('原生任务队列没有返回有效清单。');
      const listed=new Set(rows.map(r=>key(r.file)));
      const entries=await fs.readdir(inputDir,{withFileTypes:true});
      if(entries.some(e=>e.name.toLowerCase().endsWith('.job.rsl') && !listed.has(key(path.join(inputDir,e.name)))))
        throw Error('GUI 任务目录中含原生接口无法读取的任务。');
      const unfinished=rows.filter(r=>!r.finished);
      if(unfinished.length!==expected.length || unfinished.some(row=>!expected.includes(key(row.file))))
        throw Error('原版 GUI 会运行所有待处理项，当前队列还有其他任务。');
      return unfinished;
    }
    await checkQueue([]);
    let lockEvidence;
    if(q.action==='solve') {
      if(!Number.isSafeInteger(q.seconds) || q.seconds<1 || !Number.isFinite(q.target??0) || (q.target??0)<0)
        throw Error('需要正整数运行秒数和有效的原生目标值。');
      if(q.checkpointSeconds!=null || q.minFreeBytes!=null) throw Error('GUI 批处理无法承诺桥的定时检查点或自定义内存阈值。');
      await validateSource(q.input,'.rsl');
      const stable=path.join(stage,'source.rsl');
      await fs.copyFile(q.input,stable,fs.constants.COPYFILE_EXCL);
      await s.loadSolution(stable);
      const tree=await s.treeParams(), params=JSON.parse(await s.solverParams());
      const nodes=await s.nodeCount();
      const accuracy=tree.players?.length===2 && tree.initialStreet!==0;
      if((q.target??0)>(accuracy ? 0.05 : 20)) throw Error('目标值超出当前求解模式范围。');
      lockEvidence=await checkFresh(s,tree,params);
      const {file}=await prepareJob(s,{target:q.target??0,timeoutSeconds:q.seconds,solverParams:params},stage);
      await s.unload();
      const reload=JSON.parse(await s.loadSolution(file));
      if(!isDeepStrictEqual(params,reload) || !isDeepStrictEqual(tree,await s.treeParams()) || nodes!==await s.nodeCount())
        throw Error('新任务文件的求解参数或树读回不一致。');
      sources.push({file,label:path.basename(q.input,'.rsl')});
    } else {
      if(!Array.isArray(q.files) || !q.files.length) throw Error('请提供原生 .job.rsl 文件列表。');
      if(q.target!==undefined || q.seconds!==undefined) throw Error('批处理的目标与时限取自各个任务文件。');
      for(const file of q.files) {await validateSource(file,'.job.rsl');sources.push({file,label:path.basename(file).slice(0,-8)});}
    }
    const staged=[];
    for(const [i,{file,label}] of sources.entries()) {
      const stem=label.replace(/[<>:"/\\|?*\x00-\x1f]/g,'_').slice(0,50);
      const name='求解-'+id.slice(0,8)+'-'+String(i+1).padStart(3,'0')+'-'+stem+'.job.rsl';
      const stageFile=path.join(previews,name);
      await fs.copyFile(file,stageFile,fs.constants.COPYFILE_EXCL);
      staged.push({stageFile,jobFile:path.join(inputDir,name),name});
    }
    const preview=await s.readJobs(previews,previewOut);
    if(preview.length!==staged.length) throw Error('部分任务文件未能通过原生格式验证。');
    for(const item of staged) {
      const row=preview.find(r=>key(r.file)===key(item.stageFile));
      if(!row || row.finished || (q.action==='solve' && (row.timeout!==q.seconds || row.target!==(q.target??0))))
        throw Error('任务目标或时限读回不一致。');
      const rel=path.relative(previewOut,path.resolve(row.outputPath));
      if(!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw Error('输出路径未限定在 GUI 结果目录内。');
      item.outputPath=assertResultPath(path.join(outputDir,rel));
      if(await existing(item.outputPath) || await existing(item.jobFile)) throw Error('任务名称或输出位置已存在。');
    }
    await checkQueue([]);
    for(const item of staged) {
      // Copy to the destination volume before publishing the complete file atomically.
      const temp=path.join(inputDir,'.'+randomUUID()+'.tmp');
      await fs.copyFile(item.stageFile,temp,fs.constants.COPYFILE_EXCL);
      try {await fs.link(temp,item.jobFile); published.push(item);}
      finally {await fs.unlink(temp);}
    }
    const rows=await checkQueue(staged.map(i=>key(i.jobFile)));
    const jobs=staged.map(item=>{
      const row=rows.find(r=>key(r.file)===key(item.jobFile));
      if (!row || key(assertResultPath(row.outputPath))!==key(item.outputPath)) throw Error('原版 Jobs 读回的结果路径与已核验的路径不一致。');
      return {file:row.file,fileName:row.fileName,outputPath:row.outputPath,target:row.target,timeout:row.timeout,boardCount:row.boardCount};
    });
    const info={phase:'queued-awaiting-user',inputDir,outputDir,threads:config.threads,lockEvidence,jobs};
    await fs.writeFile(path.join(stage,'verified.json'),JSON.stringify(info,null,2),{flag:'wx'});
    return info;
  } catch(error) {
    // Keep staged inputs/evidence. Retract only queue entries that still match our exact bytes.
    const pending=[];
    for(const item of published) {
      try {
        if(await digest(item.jobFile)===await digest(item.stageFile) && !(await existing(item.outputPath))) await fs.unlink(item.jobFile);
        else pending.push(item.jobFile);
      } catch {pending.push(item.jobFile);}
    }
    throw Error(error.message+' 记录目录 '+stage+(pending.length?'。需核对已发布项 '+pending.join(', '):''));
  } finally {await lease.close();await fs.unlink(guard);}
}

module.exports={stageForGui,readGuiConfig};
