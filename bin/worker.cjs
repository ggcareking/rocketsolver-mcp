'use strict';
// A separate supervisor records errors that happen before the bridge writes status.json.
const fs=require('node:fs');
const path=require('node:path');
const {spawnSync}=require('node:child_process');
const {getConfig,assertResultPath}=require('../config.cjs');
const id=process.argv[2];
if(!/^run-[a-f0-9-]{36}$/.test(id??'')) throw Error('Invalid reserved run ID.');
const dir=assertResultPath(path.join(getConfig().runsDir,id));
const req=path.join(dir,'mcp-input.json');
const log=fs.openSync(path.join(dir,'mcp-bridge.log'),'wx');
try {
  const task=spawnSync(process.execPath,[path.join(__dirname,'../bridge.cjs'),'request',req],{
    stdio:['ignore',log,log], windowsHide:true, env:{...process.env,ROCKETSOLVER_MCP_RUN_ID:id},
  });
  if(task.error||task.status!==0) throw Error(task.error?.message??'Bridge exited with code '+task.status+'. See mcp-bridge.log in the run directory.');
} catch(e) {
  const target=path.join(dir,'mcp-error.json');
  fs.writeFileSync(target+'.new',JSON.stringify({error:e.message}));
  fs.renameSync(target+'.new',target);
  process.exitCode=1;
} finally {fs.closeSync(log);}
