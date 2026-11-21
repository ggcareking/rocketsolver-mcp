'use strict';

const fs=require('node:fs');
const path=require('node:path');
const {spawnSync}=require('node:child_process');
const {build,configPath,getConfig,hashFile}=require('./config.cjs');
const {checkTools,verifyRuntime}=require('./setup.cjs');

function doctor(configFile) {
  const result={ok:false,config:configPath(configFile),supportedBuild:build.version,checks:[]};
  function check(name,test) {
    try { const detail=test(); result.checks.push({name,ok:true,...(detail?{detail}:{})});return true; }
    catch(error) {result.checks.push({name,ok:false,error:error.message});return false;}
  }
  check('platform-and-powershell',checkTools);
  let p;
  if(!check('local-configuration',()=>{p=getConfig(configFile);return {appDir:p.appDir,userDataDir:p.userDataDir,workspaceDir:p.workspaceDir};}))
    return result;
  const trusted=check('installed-build',()=>{
    if(!fs.statSync(p.exe).isFile()||hashFile(p.archive)!==build.archiveSha256) throw Error('Unsupported installation fingerprint.');
    return build.archiveSha256;
  });
  const cache=check('local-runtime',()=>verifyRuntime(p));
  check('original-profile',()=>{
    fs.accessSync(path.join(p.userDataDir,'config.json'),fs.constants.R_OK);
    if(!fs.statSync(path.join(p.userDataDir,'data')).isDirectory())throw Error('Expected RocketSolver profile data directory.');
  });
  check('runs-directory',()=>{fs.accessSync(p.runsDir,fs.constants.R_OK|fs.constants.W_OK);return p.runsDir;});
  if(trusted&&cache)check('native-read-only-probe',()=>{
    const script="const s=require(process.argv[1]);console.log(JSON.stringify({methods:Object.keys(s).filter(k=>typeof s[k]==='function').length,maxThreads:s.maxThreadCount()}));";
    const probe=spawnSync(p.runtime,['-e',script,p.addon],{cwd:p.appDir,encoding:'utf8',windowsHide:true,timeout:20000});
    if(probe.error||probe.status!==0)throw Error(probe.error?.message??'Native probe failed to load.');
    const parsed=JSON.parse(probe.stdout);
    if(!Number.isSafeInteger(parsed.maxThreads)||parsed.maxThreads<1||parsed.methods!==41)throw Error('Unexpected native API shape.');
    return parsed;
  });
  result.ok=result.checks.every(check=>check.ok);
  return result;
}
if(require.main===module) {
  try {
    const argv=process.argv.slice(2).filter(a=>a!=='--json');
    if(argv.length && (argv.length!==2||argv[0]!=='--config'))throw Error('Usage: node doctor.cjs [--config FILE] [--json]');
    const result=doctor(argv.length?path.resolve(argv[1]):undefined);
    console.log(JSON.stringify(result,null,2));if(!result.ok)process.exitCode=1;
  } catch(error){console.log(JSON.stringify({ok:false,error:error.message}));process.exitCode=1;}
}
module.exports={doctor};
