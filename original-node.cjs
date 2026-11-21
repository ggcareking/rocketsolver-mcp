'use strict';
const path=require('node:path');
const {spawn}=require('node:child_process');
const position=['BU','CO','MP','EP','U3','U2','U1',null,'BB','SB'];
const normalized=x=>typeof x==='string'?JSON.parse(x):x;

async function selectOriginalNode(s,pid,key,board=[],options={}) {
  if(!Number.isSafeInteger(pid)||pid<1||!path.isAbsolute(options.file??'')) throw Error('Expected a GUI PID and the verified displayed RSL file.');
  if(options.tab && options.tab!=='explorer') return {verified:false,reason:'This control operates on the original Strategy page.'};
  const steps=JSON.parse(key);
  if(!Array.isArray(steps)||steps[0]!=='Root'||steps.length>100) throw Error('Invalid node key.');
  if(!Array.isArray(board)||![0,3,4,5].includes(board.length)||new Set(board).size!==board.length||
      board.some(c=>!Number.isInteger(c)||c<0||c>51)) throw Error('Invalid public cards.');
  const initialBoard=Array.from(await s.initialBoard());
  if(initialBoard.some((card,i)=>board[i]!==card))return {verified:false,reason:'Requested board differs from frozen initial board.'};
  let current='["Root"]';
  const trail=[];
  for(let depth=0;depth<steps.length;depth++){
    const state=normalized(await s.pokerTableState(current));
    if(!state || ![0,1,2,3].includes(state.street)) return {verified:false,reason:'Unknown street.'};
    const children=normalized(await s.treeViewChildren(current));
    if(!Array.isArray(children)) throw Error('Native tree unavailable.');
    const keys=children.map(e=>e.key).sort();
    if(JSON.stringify(keys)!==JSON.stringify(state.actions.map(e=>e.key).sort())) throw Error('Native table and tree disagree.');
    const seats=state.players.map(p=>position[p.position]);
    if(seats.some(p=>!p)) return {verified:false,reason:'Unknown seat label.'};
    const active=state.players.filter(p=>p.isCurrent);
    if(active.length!==1)return {verified:false,reason:'Selection requires a live decision node.'};
    const frame={key:current,street:state.street,current:position[active[0].position],seats,pot:Number(state.pot.toFixed(2)),actions:state.actions.map(c=>c.label)};
    trail.push(frame);
    if(depth+1<steps.length){
      const sub=JSON.stringify(steps.slice(0,depth+2));
      const child=children.find(c=>JSON.stringify(JSON.parse(c.key))===sub);
      if(!child)throw Error('Native tree has no requested child: '+sub);
      frame.next=child.label;
      const nextState=normalized(await s.pokerTableState(child.key));
      if(nextState?.parentKey!==current) throw Error('Native parent mismatch.');
      current=child.key;
    }
  }
  if([0,3,4,5][trail.at(-1).street]!==board.length) return {verified:false,reason:'Board length differs from target street.'};
  return await new Promise((resolve,reject)=>{
    const child=spawn('pwsh.exe',['-NoProfile','-File',path.join(__dirname,'original-node.ps1'),'-WindowPid',String(pid)],
      {windowsHide:true,stdio:['pipe','pipe','pipe']});
    let stdout='',stderr='';
    child.stdout.setEncoding('utf8').on('data',x=>stdout+=x);
    child.stderr.setEncoding('utf8').on('data',x=>stderr+=x);
    child.on('error',reject);
    child.stdin.on('error',reject);
    child.on('close',code=>{
      if(code!==0) return reject(Error(stderr.trim()||'Original GUI selection failed.'));
      try{resolve(JSON.parse(stdout))}catch(e){reject(e)}
    });
    child.stdin.end(JSON.stringify({file:path.basename(options.file),trail,board,initialBoard}));
  });
}
module.exports={selectOriginalNode};
