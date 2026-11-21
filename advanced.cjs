'use strict';

const {setTimeout: sleep} = require('node:timers/promises');

// Parameters follow the 1.15.0 renderer. Objects marked "json" are encoded
// at the native boundary only; plans contain ordinary JSON.
const shapes = Object.freeze({
  newSolution: ['json','count'], populate: ['key','rules','json'], initialize: ['json'],
  cancelPopulation: [], undoLastPopulation: [], clearTree: ['json'],
  nodeCount: [], treeParams: [], solverParams: [], treeViewChildren: ['listKey'],
  treeViewPossibleChildren: ['key'], isActionLimitReached: ['key'],
  isNodeAddable: ['key','text'], isNodeDeletable: ['key'], addNode: ['key','text'],
  deleteNode: ['key'], pokerTableState: ['key'], parseBetSize: ['text'],
  solverStatus: [], initialBoard: [], maxThreadCount: [], rootEv: [],
  requiredMemory: ['bool','json'], strategy: ['key','board','bool'],
  lockStrategy: ['key','board','matrix','bool','threads','target'],
  panorama: ['key'], holdemRangeString: ['weights'], parseHoldemRange: ['text'],
  unload: [], rangeBreakdown: [], walkTree: ['key','count','positive']
});
const OPERATIONS = Object.freeze(Object.keys(shapes));
const rootKey = '["Root"]';

function requireValue(test, message) {
  if (!test) throw new Error(message);
}
const isCount = n => Number.isSafeInteger(n) && n >= 0;
const isWeight = n => Number.isFinite(n) && n >= 0 && n <= 1;
const isVector = v => Array.isArray(v) || ArrayBuffer.isView(v) && typeof v.length === 'number';
const hasHands = v => isVector(v) && v.length === 1326;
const decode = v => typeof v === 'string' ? JSON.parse(v) : v;
const isKey = k => {
  if (typeof k !== 'string') return false;
  try {const path = JSON.parse(k); return Array.isArray(path) && path[0] === 'Root';}
  catch {return false;}
};

function encode(kind, v) {
  switch (kind) {
    case 'key': requireValue(isKey(v), 'Expected a node key returned by RocketSolver'); break;
    case 'listKey': if (v !== '') return encode('key',v); break;
    case 'text': requireValue(typeof v === 'string','Expected text'); break;
    case 'json': requireValue(v && typeof v === 'object' && !Array.isArray(v),'Expected a settings object'); return JSON.stringify(v);
    case 'rules': requireValue(Array.isArray(v),'Expected an array of population rules'); return JSON.stringify(v);
    case 'count': requireValue(isCount(v),'Expected a nonnegative integer'); break;
    case 'threads':
    case 'positive': requireValue(isCount(v) && v > 0,'Expected a positive integer'); break;
    case 'target': requireValue(Number.isFinite(v) && v >= 0,'Expected a nonnegative target'); break;
    case 'bool': requireValue(typeof v === 'boolean','Expected true or false'); break;
    case 'board':
      requireValue(Array.isArray(v) && [0,3,4,5].includes(v.length) && new Set(v).size === v.length &&
        v.every(card => isCount(card) && card < 52),'Expected 0, 3, 4 or 5 distinct native card indices (0..51)'); break;
    case 'weights': requireValue(hasHands(v) && v.every(isWeight),'Expected 1326 weights in [0,1]'); return JSON.stringify(v);
    case 'reach': requireValue(hasHands(v) && v.every(n => Number.isFinite(n) && n >= 0),'Invalid reach vector'); break;
    case 'matrix': requireValue(Array.isArray(v) && v.length > 0 && v.every(hasHands),'Expected one 1326-element row per action'); break;
    default: throw new Error('Unknown parameter type');
  }
  return v;
}

function prepare(step) {
  const op = step?.op;
  requireValue(typeof op === 'string' && Object.hasOwn(shapes, op),'Unknown plan operation');
  const args = step.args ?? [];
  requireValue(Array.isArray(args),'args must be an array');
  let shape = shapes[op];
  if (op === 'rangeBreakdown') shape = args.length === 2 ? ['key','board'] : ['board','reach','matrix'];
  requireValue(args.length === shape.length, op + ' expects ' + shape.length + ' arguments');
  requireValue(step.view === undefined || op === 'strategy' && ['summary','full'].includes(step.view),'Unsupported view');
  if (step.cancelAfterMs !== undefined) requireValue(op === 'populate' && isCount(step.cancelAfterMs) &&
    step.cancelAfterMs <= 2147483647,'Invalid population cancellation delay');
  if (op === 'lockStrategy') {
    requireValue(Array.isArray(step.actions) && step.actions.length === args[2]?.length &&
      step.actions.every(a => typeof a === 'string'), 'Supply expected action labels in native order');
  }
  const nativeArgs = shape.map((type,i) => encode(type,args[i]));
  if (op === 'rangeBreakdown') {
    const board = args.length === 2 ? args[1] : args[0];
    requireValue(board.length > 0,'Range breakdown requires a postflop board');
    if (args.length === 3) requireValue(args[2].every(row => row.every(isWeight)),'Invalid strategy weights');
  }
  if (op === 'lockStrategy') validateLock(nativeArgs[2]);
  return {...step,op,args:nativeArgs};
}

function validateLock(rows) {
  for (let hand = 0; hand < 1326; hand++) {
    if (rows.every(row => row[hand] === -1)) continue;
    const sum = rows.reduce((total,row) => total + row[hand],0);
    requireValue(rows.every(row => isWeight(row[hand])) && Math.abs(sum - 1) <= 1e-6,
      'Invalid lock at hand ' + hand + ': use all -1 for unlocked, otherwise probabilities must sum to one');
  }
}

async function readStrategy(s, key, board, equity) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const result = await s.strategy(key,board,equity);
    if (Array.isArray(result)) {
      const [data,pendingEquity] = result;
      const resolvedEquity = await pendingEquity;
      if (data) return {data,equity:resolvedEquity ?? null};
    }
    if (attempt < 3) await sleep(100 * (attempt + 1));
  }
  throw new Error('No strategy for this node and board');
}

function summarizeStrategy({data,equity}) {
  const weights = data.reach;
  const total = weights.reduce((sum,w) => sum + w,0);
  return {
    actions:data.actions, hands:weights.length, reachSum:total,
    lockedHands:data.locked.reduce((n,v) => n + Number(Boolean(v)),0),
    reachWeightedFrequency:data.strategyPerAction.map(row =>
      total > 0 ? row.reduce((sum,value,i) => sum + value * weights[i],0) / total : null),
    equityAvailable:equity !== null
  };
}

async function walkTree(s, key, maxDepth, limit) {
  const nodes = [{key,depth:0}];
  const seen = new Set([key]);
  let truncated = false;
  for (let i = 0; i < nodes.length && !truncated; i++) {
    const parent = nodes[i];
    if (parent.depth >= maxDepth || parent.isLeaf) continue;
    const children = decode(await s.treeViewChildren(parent.key));
    requireValue(Array.isArray(children),'Unexpected treeViewChildren result');
    for (const child of children) {
      if (seen.has(child.key)) continue;
      if (nodes.length >= limit) {truncated = true; break;}
      requireValue(isKey(child.key),'Invalid native child key');
      seen.add(child.key);
      nodes.push({...child,depth:parent.depth + 1});
    }
  }
  return {nodes,maxDepth,limit,truncated};
}

async function applyStep(s,step) {
  const {op,args} = step;
  switch (op) {
    case 'strategy': {
      const result = await readStrategy(s,...args);
      return step.view === 'summary' ? summarizeStrategy(result) : result;
    }
    case 'rangeBreakdown': {
      if (args.length === 3) return s.rangeBreakdown(args[0],Float64Array.from(args[1]),args[2].map(row => Float64Array.from(row)));
      const [key,board] = args;
      const {data} = await readStrategy(s,key,board,false);
      return s.rangeBreakdown(board,data.reach,data.strategyPerAction);
    }
    case 'lockStrategy': {
      const [key,board,matrix,restart,threads,target] = args;
      requireValue(threads <= s.maxThreadCount(),'Thread count exceeds native maximum');
      const {data} = await readStrategy(s,key,board,false);
      const labels = data.actions.map(a => typeof a === 'string' ? a : a.label);
      requireValue(labels.length === step.actions.length && labels.every((a,i) => a === step.actions[i]),
        'Action labels/order changed since reading the strategy');
      await s.lockStrategy(key,board,matrix.map(row => Float64Array.from(row)),restart,threads,target);
      const after = (await readStrategy(s,key,board,false)).data;
      for (let h = 0; h < 1326; h++) {
        const locked = matrix[0][h] !== -1;
        requireValue(locked === Boolean(after.locked[h]) && (!locked ||
          matrix.every((row,i) => Math.abs(after.strategyPerAction[i][h] - row[h]) <= 1e-6)),
        'Native lock readback differs for hand ' + h + '; specify consistent locks across its abstraction cluster');
      }
      return {applied:true,verifiedHands:1326,actions:labels,restart};
    }
    case 'populate': {
      if (step.cancelAfterMs === undefined) return s.populate(...args);
      const population = s.populate(...args);
      let timer;
      const onCancelError = new Promise((_resolve,reject) => {
        timer = setTimeout(() => Promise.resolve().then(() => s.cancelPopulation()).catch(reject),step.cancelAfterMs);
      });
      try {return await Promise.race([population,onCancelError]);} finally {clearTimeout(timer);}
    }
    case 'addNode': requireValue(s.isNodeAddable(...args),'This action cannot be added at the selected node'); break;
    case 'deleteNode': requireValue(s.isNodeDeletable(...args),'This node cannot be deleted'); break;
    case 'walkTree': return walkTree(s,...args);
    case 'solverParams':
    case 'parseHoldemRange': return decode(await s[op](...args));
  }
  return s[op](...args);
}

async function executePlan(s,plan) {
  requireValue(Array.isArray(plan?.steps) && plan.steps.length > 0,'Provide at least one plan step');
  const steps = plan.steps.map(prepare);
  const results = [];
  for (const [i,step] of steps.entries()) {
    try {
      const value = await applyStep(s,step);
      results.push({op:step.op,value:value ?? null});
    } catch (error) {
      throw new Error('Step ' + (i+1) + ' (' + step.op + '): ' + error.message,{cause:error});
    }
  }
  return {results};
}

module.exports = {executePlan,OPERATIONS,rootKey};
