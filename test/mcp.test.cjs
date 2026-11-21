'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const os=require('node:os');
const fs=require('node:fs/promises');
const {setTimeout:sleep}=require('node:timers/promises');
const {Client}=require('@modelcontextprotocol/sdk/client/index.js');
const {StdioClientTransport}=require('@modelcontextprotocol/sdk/client/stdio.js');
const project=path.resolve(__dirname,'..');
const isWindows=process.platform==='win32';
const isCDrive=p=>path.parse(p).root.toUpperCase()==='C:\\';

async function testDirectory(kind) {
  const source=kind==='input';
  const candidates=source
    ? [os.tmpdir(),process.env.LOCALAPPDATA]
    : [process.env.ROCKETSOLVER_TEST_TMP,os.tmpdir(),process.env.RUNNER_TEMP,project,'E:\\','D:\\'];
  for(const candidate of candidates.filter(Boolean)) {
    try {
      const physical=await fs.realpath(candidate);
      if(isWindows && (!/^[a-z]:\\/i.test(physical) || isCDrive(physical)!==source)) continue;
      return await fs.mkdtemp(path.join(physical,'Rocket MCP 测试 '));
    } catch(error) {
      if(!['ENOENT','EACCES','EPERM','EROFS'].includes(error.code)) throw error;
    }
  }
  throw Error(source?'A writable C: directory is required for the input fixture.':'Set ROCKETSOLVER_TEST_TMP to a writable directory on a data drive outside C:.');
}

async function connect(root,cwd,env={}) {
  const client=new Client({name:'integration-test',version:'1.0.0'});
  const transport=new StdioClientTransport({
    command:process.execPath, args:[path.join(root,'bin','rocketsolver-mcp.cjs')],
    cwd, env:{...process.env,...env},stderr:'pipe',
  });
  await client.connect(transport);
  return client;
}
async function tool(c,name,args={}) {
  const reply=await c.callTool({name:'rocketsolver_'+name,arguments:args});
  assert.ok(!reply.isError,reply.content[0].text);
  return JSON.parse(reply.content[0].text);
}
async function waitPhase(c,id,phase) {
  for(let i=0;i<150;i++) {
    const state=await tool(c,'status',{runId:id});
    if(state.phase===phase)return state;
    assert.ok(!['failed','worker-exited'].includes(state.phase),JSON.stringify(state));
    await sleep(80);
  }
  assert.fail('Timed out waiting for '+phase);
}

test('stdio discovery works before setup; validation rejects commands, write paths and activation',async()=>{
  const missing=path.join(os.tmpdir(),'rocket-no-profile-'+process.pid+'.json');
  const client=await connect(project,os.tmpdir(),{ROCKETSOLVER_MCP_CONFIG:missing});
  try {
    assert.match(client.getInstructions(), /Never use Computer Use/);
    const {tools}=await client.listTools();
    assert.equal(tools.length,7);
    assert.ok(tools.every(t=>t.name.startsWith('rocketsolver_')));
    for(const [name,args] of [
      ['start',{request:{action:'activate',credential:'not-an-account-key'}}],
      ['start',{request:{action:'plan',steps:[{op:'eval',args:['not executable']} ]}}],
      ['start',{request:{action:'solve',seconds:1,input:'a.rsl',output:'replace.rsl'}}],
      ['start',{request:{action:'solve',seconds:1,input:'relative.rsl'}}],
      ['status',{runId:'../outside'}],
      ['start',{request:{action:'library',op:'config',runtime:'override.exe'}}],
    ]){
      const r=await client.callTool({name:'rocketsolver_'+name,arguments:args});
      assert.equal(r.isError,true);
      assert.doesNotMatch(r.content[0].text,/not-an-account-key/);
    }
    const report=await tool(client,'doctor');
    assert.equal(report.ok,false);
    assert.ok(report.checks.some(c=>c.name==='local-configuration' && !c.ok));
  } finally {await client.close();}
});

test('worker reads an existing input, saves on the data drive and survives stdio reconnect',async()=>{
  const tmp=await testDirectory('output');
  const plugin=path.join(tmp,'plugin with spaces'), cwd=path.join(tmp,'client');
  const workspaceDir=path.join(tmp,'runs home'), cfg=path.join(tmp,'fixture.json');
  let client, inputDir;
  try {
    inputDir=await testDirectory('input');
    await fs.mkdir(cwd);
    await fs.mkdir(plugin);
    await fs.cp(path.join(project,'bin'),path.join(plugin,'bin'),{recursive:true});
    for(const file of ['package.json','advanced.cjs','config.cjs']) await fs.copyFile(path.join(project,file),path.join(plugin,file));
    await fs.writeFile(cfg,JSON.stringify({schemaVersion:1,nodeSha256:'0'.repeat(64),appDir:tmp,userDataDir:tmp,workspaceDir}));
    const input=path.join(inputDir,'测试.rsl');
    await fs.writeFile(input,'test fixture, never sent to a solver');
    // Substitute only the solver, not the MCP server, SDK transport, or supervisor.
    await fs.writeFile(path.join(plugin,'bridge.cjs'),`
      const fs=require('node:fs'),path=require('node:path');
      const id=process.env.ROCKETSOLVER_MCP_RUN_ID,dir=path.join(require('./config.cjs').getConfig().runsDir,id);
      const request=fs.readFileSync(process.argv[3]); fs.writeFileSync(path.join(dir,'request.json'),request);
      const inputText=fs.readFileSync(JSON.parse(request).input,'utf8');
      const state=phase=>{const f=path.join(dir,'status.json');fs.writeFileSync(f+'.new',JSON.stringify({id,phase,pid:process.pid}));fs.renameSync(f+'.new',f)};
      state('running');
      const limit=setTimeout(()=>process.exit(1),20000);
      const timer=setInterval(()=>{if(!fs.existsSync(path.join(dir,'stop.request')))return;
        fs.writeFileSync(path.join(dir,'result.json'),JSON.stringify({inputText,message:'任务完成🎯'.repeat(16)}));
        state('complete');clearInterval(timer);clearTimeout(limit);
      },100);
    `);
    const env={ROCKETSOLVER_MCP_CONFIG:cfg,NODE_PATH:path.join(project,'node_modules')};
    client=await connect(plugin,cwd,env);
    const {runId,runDirectory}=await tool(client,'start',{request:{action:'solve',input,seconds:60}});
    await client.close();
    client=await connect(plugin,cwd,env);
    await waitPhase(client,runId,'running');
    assert.equal((await tool(client,'stop',{runId})).requested,true);
    await waitPhase(client,runId,'complete');
    const whole=await tool(client,'result',{runId});
    assert.equal(whole.result.inputText,'test fixture, never sent to a solver');
    assert.equal(path.dirname(await fs.realpath(runDirectory)),await fs.realpath(path.join(workspaceDir,'BridgeRuns')));
    if(isWindows) {
      assert.equal(isCDrive(await fs.realpath(input)),true);
      assert.equal(isCDrive(await fs.realpath(path.join(runDirectory,'result.json'))),false);
    }
    let text='',offset=0;
    do {
      const page=await tool(client,'result',{runId,offset,limit:21});
      text+=page.text; offset=page.nextOffset;
    } while(offset!==null);
    assert.deepEqual(JSON.parse(text),whole.result);
    assert.equal((await tool(client,'stop',{runId})).requested,false);
  } finally {
    if(client)await client.close();
    await fs.rm(tmp,{recursive:true,force:true,maxRetries:10,retryDelay:150});
    if(inputDir) {
      await fs.rm(path.join(inputDir,'测试.rsl'),{force:true});
      await fs.rmdir(inputDir);
    }
  }
});

test('rejects C: result paths including existing junctions before creating outputs',{skip:!isWindows},async()=>{
  const {assertResultPath,resolvePaths}=require('../config.cjs');
  const tmp=await testDirectory('output');
  const conf=path.join(tmp,'local.json');
  const settings={schemaVersion:1,nodeSha256:'0'.repeat(64),workspaceDir:tmp,userDataDir:tmp,appDir:tmp};
  const link=path.join(tmp,'BridgeRuns');
  const previous=process.env.ROCKETSOLVER_MCP_CONFIG;
  let target,linked=false;
  try {
    target=await testDirectory('input');
    const nested=path.join(target,'new','results');
    assert.throws(()=>resolvePaths({...settings,workspaceDir:nested}),/C:/i);
    assert.doesNotThrow(()=>assertResultPath(path.join(tmp,'new','results')));
    await fs.writeFile(conf,JSON.stringify(settings));
    process.env.ROCKETSOLVER_MCP_CONFIG=conf;
    const {readGuiConfig}=require('../gui-queue.cjs');
    const checkJobs=async outputDir=>{
      await fs.writeFile(path.join(tmp,'config.json'),JSON.stringify({threadCount:16,jobsOutDir:outputDir}));
      await assert.rejects(()=>readGuiConfig({maxThreadCount:()=>16}),/C:/i);
    };
    await checkJobs(nested);
    await fs.symlink(target,link,'junction');
    linked=true;
    const redirected=path.join(link,'new','results');
    assert.throws(()=>assertResultPath(redirected),/C:/i);
    assert.throws(()=>resolvePaths(settings),/C:/i);
    await checkJobs(redirected);
    assert.deepEqual(await fs.readdir(target),[]);
  } finally {
    if(previous===undefined)delete process.env.ROCKETSOLVER_MCP_CONFIG;
    else process.env.ROCKETSOLVER_MCP_CONFIG=previous;
    if(linked)await fs.unlink(link);
    if(target)await fs.rmdir(target);
    await fs.rm(tmp,{recursive:true,force:true,maxRetries:10,retryDelay:150});
  }
});
