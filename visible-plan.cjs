'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const {executePlan,OPERATIONS} = require('./advanced.cjs');

const changed = new Set(['newSolution','addNode','deleteNode','populate','undoLastPopulation',
  'clearTree','initialize','lockStrategy','cancelPopulation']);
const strategyPage = new Set(['initialize','lockStrategy','strategy','rangeBreakdown','panorama','rootEv','initialBoard','solverStatus']);
const nodeQueries = new Set(['lockStrategy','strategy','panorama','treeViewChildren','treeViewPossibleChildren',
  'pokerTableState','walkTree','populate','addNode','deleteNode','isNodeAddable','isNodeDeletable','isActionLimitReached']);
const noFileView = new Set(['unload','parseBetSize','parseHoldemRange','holdemRangeString','maxThreadCount']);
const names = {newSolution:'新建树',addNode:'新增动作',deleteNode:'删除动作',populate:'填充树',
  undoLastPopulation:'撤销填充',clearTree:'清空树',initialize:'初始化',lockStrategy:'锁定策略',
  cancelPopulation:'取消填充'};

function jsonify(value) {
  return JSON.stringify(value,(_,v)=>typeof v==='bigint'?v.toString():ArrayBuffer.isView(v)?Array.from(v):v,2);
}
async function solverStatus(s) {
  try {return await s.solverStatus();}
  catch(error) {if (/not initialized/i.test(error.message)) return null;throw error;}
}

// The caller supplies a private engine and an original-application presenter.
// In particular, never unload/reload the private engine between steps: doing so
// drops in-memory features such as undoLastPopulation.
async function runVisiblePlan(s,q,dir,hooks) {
  if(typeof hooks?.present!=='function') throw Error('A verified original GUI presenter is required.');
  if(!path.isAbsolute(dir) || !Array.isArray(q.steps) || !q.steps.length) throw Error('Invalid visible plan.');
  if(q.steps.some(step=>!OPERATIONS.includes(step?.op))) throw Error('Unknown native plan operation.');
  const frames=await fs.mkdtemp(path.join(dir,'原版界面-'));
  const id=path.basename(frames).split('-').pop();
  const results=[],presentations=[];
  let file=null,shownFile=null,shownTab=null,visibleStep=null,sourceMetadata=null,activeSettings=null;
  async function save(index,label,options={}) {
    const status=await solverStatus(s);
    if(status?.isRunning) await s.stop();
    const street=Object.hasOwn(options,'lastStreet')?options.lastStreet:status?.lastStreet??null;
    if(street!==null && (!Number.isInteger(street)||street<0||street>3)) throw Error('Invalid snapshot street.');
    let params=null;
    if(street===null) {
      if(options.solverParams!=null) params=options.solverParams;
      else if(status) params=JSON.parse(await s.solverParams());
      else params=sourceMetadata;
    }
    const name=id+'-'+String(index).padStart(3,'0')+'-'+label+'.rsl';
    const dest=path.join(frames,name);
    await s.saveSolution(dest,JSON.stringify(street),JSON.stringify(params),'null');
    if(!(await fs.stat(dest)).size) throw Error('Empty RSL snapshot: '+dest);
    if(status?.isRunning && activeSettings) await s.run(activeSettings.threads,activeSettings.target);
    return dest;
  }
  async function show(step,index,tab,force=false) {
    const args=step.args??[];
    const key=(nodeQueries.has(step.op) || step.op==='rangeBreakdown'&&args.length===2) ? args[0] : null;
    const board=key && Array.isArray(args[1]) ? args[1] : null;
    const frame={index,op:step.op,mode:'snapshot',tab,file,requestedNode:key||null,requestedBoard:board,
      guiFileVerified:false,nodeSelectionVerified:false};
    if(file) {
      if(force || shownFile!==file || shownTab!==tab) {
        frame.gui=await hooks.present(file,tab,{...frame});
        if(frame.gui?.verified!==true) throw Error('RocketSolver did not confirm the displayed file and page for '+file);
        shownFile=file;shownTab=tab;
      }
      frame.guiFileVerified=true;
      if(key && hooks.select) {
        const selection=await hooks.select(key,board??[],{...frame});
        frame.nodeSelectionVerified=selection?.verified===true;
        frame.selection=selection;
      }
      visibleStep=index;
    } else {
      frame.note='No saved tree/solution is available for this step.';
    }
    presentations.push(frame);
    await fs.writeFile(path.join(frames,'display-history.json'),jsonify(presentations));
  }
  if(q.input) {
    if(!path.isAbsolute(q.input)||path.extname(q.input).toLowerCase()!=='.rsl') throw Error('Expected absolute input RSL.');
    file=path.join(frames,id+'-000-输入.rsl');
    await fs.copyFile(q.input,file,fs.constants.COPYFILE_EXCL);
    const meta=await s.loadSolution(file);
    if(typeof meta==='string') sourceMetadata=JSON.parse(meta);
    await show({op:'loadSolution'},0,strategyPage.has(q.steps[0].op)?'explorer':'builder');
  }
  try {
    for(const [i,step] of q.steps.entries()) {
      const index=i+1;
      const one=await executePlan(s,{steps:[step]});
      results.push(one.results[0]);
      // Preserve results from successful steps even if a later native/UI call fails.
      await fs.writeFile(path.join(frames,'step-'+String(index).padStart(3,'0')+'.json'),jsonify(one.results[0]),{flag:'wx'});
      if(step.op==='newSolution') sourceMetadata=null;
      if(step.op==='lockStrategy' && step.args[3]) activeSettings={threads:step.args[4],target:step.args[5]};
      if(changed.has(step.op)) file=await save(index,names[step.op]);
      if(step.op==='unload') { file=null;sourceMetadata=null;activeSettings=null; }
      if(noFileView.has(step.op)) {
        presentations.push({index,op:step.op,mode:'native-result',guiFileVerified:false,
          note:'此操作没有相应的 RSL 页面变更，保留上一次已加载的原版窗口。'});
      } else await show(step,index,strategyPage.has(step.op)?'explorer':'builder');
    }
    // End any explicitly requested restart before delivering the final saved state.
    const last=q.steps.length;
    let running=false;
    if(file) running=(await solverStatus(s))?.isRunning===true;
    if(running) await s.stop();
    let output=null;
    if(q.save || running) {
      if(!file) throw Error('No in-memory solution to save.');
      const opts=typeof q.save==='object'?q.save:{};
      if(running || Object.keys(opts).length || !changed.has(q.steps.at(-1).op))
        file=await save(last+1,'最终结果',opts);
      output=file;
      if(shownFile!==file) await show({op:'saveSolution'},last+1,shownTab??'builder');
    }
    await fs.writeFile(path.join(frames,'display-history.json'),jsonify(presentations));
    return {results,presentations,mode:'native-steps-original-gui-snapshots',frames,
      lastPresented:shownFile,visibleStep,...(output?{output}:{})};
  } catch(error) {
    try {if(file && (await solverStatus(s))?.isRunning) await s.stop();} catch {}
    throw Error('计划在已核验显示的步骤 '+String(visibleStep??'无')+' 之后中断。现场 '+frames+'。'+error.message,{cause:error});
  }
}

module.exports={runVisiblePlan};
