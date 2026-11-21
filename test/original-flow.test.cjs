'use strict';

const {test}=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const {requireEmptyWindow,presenter}=require('../original-flow.cjs');

const blank=()=>({visibleFileNames:[],metricText:[],toolbarSaveEnabled:false,ownedDialogCount:0});
const first=path.resolve('first','solution.rsl');
const second=path.resolve('second','solution.rsl');
function simulatedWindow(initial=blank()) {
  let view=initial;
  const opened=[];
  async function call(pid,action,options) {
    switch(action) {
      case 'Snapshot': return view;
      case 'OpenResult':
        opened.push(options.file);
        view={...blank(),visibleFileNames:[path.basename(options.file)],toolbarSaveEnabled:true};
        return {action,file:options.file,visible:view};
      case 'ShowTree': return {};
      case 'Read': return {text:view.visibleFileNames,buttons:[{name:'Apply bet sizes'}]};
      default: throw Error('Unexpected action: '+action);
    }
  }
  return {call,opened};
}
test('preflight permits an empty original window and preserves unsaved work and dialogs',async()=>{
  await requireEmptyWindow(1,simulatedWindow().call);
  for(const flags of [{toolbarSaveEnabled:true},{ownedDialogCount:1},{metricText:['Solver paused']},
      {visibleFileNames:['solution.rsl']},{toolbarSaveEnabled:null}]) {
    const w=simulatedWindow({...blank(),...flags});
    await assert.rejects(()=>requireEmptyWindow(1,w.call),/Use a new empty original window/);
    assert.deepEqual(w.opened,[]);
  }
});
test('matching basename in an existing window never verifies an absolute path',async()=>{
  const w=simulatedWindow({...blank(),visibleFileNames:['solution.rsl'],toolbarSaveEnabled:true});
  await assert.rejects(()=>presenter(1,w.call)(second,'builder'),/absolute path cannot be distinguished/);
  assert.deepEqual(w.opened,[]);
});
test('presentation requires exact dialog readback and remembers the confirmed path',async()=>{
  const w=simulatedWindow();
  const show=presenter(1,w.call);
  assert.equal((await show(first,'builder')).verified,true);
  assert.equal((await show(first,'builder')).file,first);
  assert.deepEqual(w.opened,[first]);
  await assert.rejects(()=>show(second,'builder'),/absolute path cannot be distinguished/);
  const w2=simulatedWindow();
  const mismatched=async(pid,action,options)=>{
    const result=await w2.call(pid,action,options);
    return action==='OpenResult'?{...result,file:second}:result;
  };
  await assert.rejects(()=>presenter(1,mismatched)(first,'builder'),/exact requested file/);
});
