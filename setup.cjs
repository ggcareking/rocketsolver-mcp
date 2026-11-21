'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {randomUUID} = require('node:crypto');
const {build,configPath,resolvePaths,sha256,hashFile} = require('./config.cjs');

function args(argv) {
  const o={};
  for(let i=0;i<argv.length;i++) {
    const option=argv[i];
    if(option==='--help'||option==='-h'){o.help=true;continue;}
    if (!['--app-dir','--workspace-dir','--user-data-dir','--config'].includes(option) ||
        !argv[i+1] || argv[i+1].startsWith('--') || o[option]) throw Error('Invalid setup option: '+option);
    o[option]=path.resolve(argv[++i]);
  }
  return o;
}
function existingDir(dir) {
  return fs.realpathSync.native(dir);
}
function discoverApp() {
  const dirs=[
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA,'RocketSolver'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA,'Programs','rocket_solver'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles,'RocketSolver'),
  ].filter(Boolean);
  const supported=new Set();
  for (const dir of dirs) {
    const archive=path.join(dir,'resources','app.asar');
    if(fs.existsSync(archive)&&hashFile(archive)===build.archiveSha256) supported.add(existingDir(dir));
  }
  if(supported.size!==1) throw Error('Cannot select one supported installation. Specify --app-dir with the RocketSolver.exe directory. Only the tested 1.15.0 build is supported.');
  return [...supported][0];
}
function extractAddon(bytes) {
  if(sha256(bytes)!==build.archiveSha256) throw Error('Unsupported RocketSolver build. Installed ASAR does not match the tested 1.15.0 package.');
  const headerSize=bytes.readUInt32LE(12), bodyAt=8+bytes.readUInt32LE(4);
  if(headerSize>bodyAt-16 || bodyAt>bytes.length) throw Error('Malformed ASAR index.');
  const root=JSON.parse(bytes.toString('utf8',16,16+headerSize));
  const pkg=root.files?.['package.json'];
  const entry=root.files?.crates?.files?.neon?.files?.['index.node'];
  function member(e) {
    if (!e || e.link || e.unpacked || !/^\d+$/.test(e.offset) || !Number.isSafeInteger(e.size) || e.size<1)
      throw Error('Unsupported packed member in this install.');
    const start=bodyAt+Number(e.offset),end=start+e.size;
    if (!Number.isSafeInteger(start)||start<bodyAt||end>bytes.length) throw Error('Invalid packed member range.');
    return bytes.subarray(start,end);
  }
  if(JSON.parse(member(pkg).toString('utf8')).version!==build.version) throw Error('Unexpected application version.');
  const addon=member(entry);
  if(entry.integrity?.algorithm!=='SHA256'||entry.integrity.hash!==build.addonSha256||sha256(addon)!==build.addonSha256)
    throw Error('Installed native module does not match its integrity declaration and compatibility record.');
  return addon;
}
function checkTools() {
  if(process.platform!=='win32'||process.arch!=='x64'||Number(process.versions.node.split('.')[0])<22)
    throw Error('Windows x64 and x64 Node.js 22 or later are required.');
  const ps=spawnSync('pwsh.exe',['-NoProfile','-NonInteractive','-Command','if ($PSVersionTable.PSVersion.Major -lt 7) {exit 1}'],{windowsHide:true,encoding:'utf8',timeout:15000});
  if(ps.error||ps.status!==0) throw Error('PowerShell 7 (pwsh.exe) must be on PATH.');
}
function verifyRuntime(p) {
  if(hashFile(p.runtime)!==p.nodeSha256 || hashFile(p.addon)!==build.addonSha256 ||
     existingDir(path.join(p.runtimeDir,'data')).toLowerCase()!==existingDir(p.dataDir).toLowerCase())
    throw Error('The local runtime changed or its data junction points to another installation. Use a clean workspace or restore the original files.');
}
function prepare(argv) {
  const o=args(argv);
  if(o.help){console.log('node setup.cjs [--app-dir DIR] [--user-data-dir DIR] [--workspace-dir DIR] [--config FILE]');return;}
  checkTools();
  const file=configPath(o['--config']);
  let prior={};
  if(fs.existsSync(file)) {
    prior=JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
    // Permit an old system-drive profile to be repaired in a single setup run.
    resolvePaths({...prior, workspaceDir:o['--workspace-dir'] ?? prior.workspaceDir});
  }
  const appDir=existingDir(o['--app-dir']??prior.appDir??discoverApp());
  const userDataDir=existingDir(o['--user-data-dir']??prior.userDataDir??path.join(process.env.APPDATA,'rocket_solver'));
  if(!fs.statSync(path.join(appDir,'RocketSolver.exe')).isFile() || !fs.statSync(path.join(appDir,'data')).isDirectory())
    throw Error('Expected RocketSolver.exe and solver data under --app-dir.');
  if(!fs.existsSync(path.join(userDataDir,'config.json')))
    throw Error('Cannot find the RocketSolver profile. Open the installed desktop application once or specify --user-data-dir.');
  // Preserve explicitly configured workspaces and prefer E: for a new setup.
  const layoutRoot=path.dirname(userDataDir);
  const relocated=path.dirname(appDir).toLowerCase()===layoutRoot.toLowerCase() && fs.existsSync(path.join(layoutRoot,'BridgeRuns'));
  const defaultWorkspace=fs.existsSync('E:\\') ? 'E:\\RocketSolver' : (relocated ? layoutRoot : path.join(layoutRoot,'RocketSolverMcpData'));
  const workspaceDir=path.resolve(o['--workspace-dir']??prior.workspaceDir??defaultWorkspace);
  const settings={schemaVersion:1,appDir,userDataDir,workspaceDir,nodeSha256:hashFile(process.execPath)};
  const p=resolvePaths(settings);
  const addon=extractAddon(fs.readFileSync(p.archive));
  const root=path.dirname(p.runtimeDir);
  fs.mkdirSync(root,{recursive:true});
  if(!fs.existsSync(p.runtimeDir)) {
    const stage=fs.mkdtempSync(path.join(root,'.setup-'));
    const link=path.join(stage,'data');
    try {
      fs.copyFileSync(process.execPath,path.join(stage,'node.exe'),fs.constants.COPYFILE_EXCL);
      fs.writeFileSync(path.join(stage,'index.node'),addon,{flag:'wx'});
      fs.symlinkSync(existingDir(p.dataDir),link,'junction');
      try {fs.renameSync(stage,p.runtimeDir);}
      catch(e) {if(!fs.existsSync(p.runtimeDir)) throw e;} // concurrent setup validated below
    } finally {
      // Never descend into the data junction; its target is the original install.
      if(fs.existsSync(stage)) {
        if(fs.lstatSync(link,{throwIfNoEntry:false})) fs.unlinkSync(link);
        for (const name of ['node.exe','index.node']) {
          const f=path.join(stage,name);if(fs.existsSync(f)) fs.unlinkSync(f);
        }
        fs.rmdirSync(stage);
      }
    }
  }
  verifyRuntime(p);
  const probe=spawnSync(p.runtime,['-e',"const s=require(process.argv[1]);console.log(s.maxThreadCount())",p.addon],
    {cwd:p.appDir,encoding:'utf8',windowsHide:true,timeout:20000});
  if(probe.status!==0||!/^\d+$/.test(probe.stdout?.trim()??'')) throw Error('The local Node runtime failed to load the supported native module.');
  fs.mkdirSync(p.runsDir,{recursive:true});
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const tmp=file+'.'+randomUUID()+'.tmp';
  fs.writeFileSync(tmp,JSON.stringify(settings,null,2)+'\n',{flag:'wx'});
  try {fs.renameSync(tmp,file);} finally {if(fs.existsSync(tmp)) fs.unlinkSync(tmp);}
  return {ok:true,config:file,appDir,workspaceDir,runsDir:p.runsDir,version:build.version,maxThreads:Number(probe.stdout.trim())};
}
if(require.main===module) {
  try {const result=prepare(process.argv.slice(2));if(result) console.log(JSON.stringify(result,null,2));}
  catch(error){console.error(error.message);process.exitCode=1;}
}
module.exports={prepare,checkTools,extractAddon,verifyRuntime};
