'use strict';
const {OPERATIONS} = require('../advanced.cjs');
const object = (properties, required = []) => ({type:'object', properties, required, additionalProperties:false});
const string = {type:'string',minLength:1};
const enumOf = (...values) => ({type:'string',enum:values});
const positive = {type:'integer',minimum:1};
const seconds = {type:'number',exclusiveMinimum:0};
const target = {type:'number',minimum:0};
const uint = {type:'integer',minimum:0};
const street = {type:'integer',minimum:0,maximum:3};
const board = {type:'array',items:{type:'integer',minimum:0,maximum:51},maxItems:5,uniqueItems:true};
const id = {type:'string',pattern:'^run-[a-zA-Z0-9-]{1,64}$'};
const rsl = {type:'string',pattern:'\\.[rR][sS][lL]$',description:'Absolute path to an existing local RocketSolver file.'};
const job = {type:'string',pattern:'\\.[jJ][oO][bB]\\.[rR][sS][lL]$'};
const gui = {execution:{...enumOf('gui','native'),description:'Default gui. Select native ONLY when the user explicitly asks for an independent native run.'}};
const mode = (action, properties, required=[]) => object({action:{const:action}, ...properties},['action',...required]);
const step = object({
  op:enumOf(...OPERATIONS),args:{type:'array'},
  view:enumOf('summary','full'),actions:{type:'array',items:string},cancelAfterMs:uint,
},['op']);
const saveParams = {lastStreet:{anyOf:[street,{type:'null'}]},solverParams:{type:'object'}};
const modes=[
  mode('inspect',{input:rsl,...gui},['input']),
  mode('solve',{input:rsl,seconds,target,threads:positive,checkpointSeconds:seconds,minFreeBytes:uint,...gui},['input','seconds']),
  mode('plan',{input:rsl,steps:{type:'array',items:step,minItems:1},save:{anyOf:[{type:'boolean'},object(saveParams)]},...gui},['steps']),
  mode('save',{input:rsl,...saveParams,...gui},['input']),
  mode('subtree',{input:rsl,node:string,board,name:string,...gui},['input','node','board']),
  mode('prepareJob',{input:rsl,target,timeoutSeconds:uint,lastStreet:street,boards:{type:'array',items:board},solverParams:{type:'object'},name:string},['input','target']),
  mode('jobs',{files:{type:'array',items:job,minItems:1,uniqueItems:true},threads:positive,...gui},['files']),
  mode('listJobs',{inputDir:string,outputDir:string},['inputDir','outputDir']),
  mode('library',{op:enumOf('list'),kind:enumOf('solutions','ranges','rules')},['op']),
  mode('library',{op:enumOf('config')},['op']),
  mode('library',{op:enumOf('import'),kind:enumOf('ranges','rules'),source:string,name:string},['op','kind','source']),
  mode('library',{op:enumOf('export'),kind:enumOf('solutions','ranges','rules'),name:string},['op','kind','name']),
];

const schemas = {
  doctor:[object({}),'Validate the local installation, build, runtime and GUI prerequisites. Read-only; use before the first run.'],
  catalog:[object({}),'List the installed native interfaces and advanced plan operation names. No account or activation tool is exposed.'],
  start:[object({request:{oneOf:modes}},['request']),'Start one local RocketSolver task. Returns its durable run ID immediately. Use status/result afterward. GUI is the default for solving and plans. Supply complete user-approved inputs; solver outputs go in the managed run directory.'],
  status:[object({runId:id},['runId']),'Read the state and latest bridge progress for a specific run.'],
  result:[object({runId:id,offset:uint,limit:{...positive,maximum:50000}},['runId']),'Read a completed run’s result. Large result.json files are paged as UTF-8 text with byte offsets: pass nextOffset to continue.'],
  stop:[object({runId:id},['runId']),'Request a graceful stop for an active solve or Jobs batch. May take time to pause and save; poll status.'],
  queue:[object({runId:id,id:{type:'string',pattern:'^[a-zA-Z0-9_-]{1,64}$'},pending:{type:'array',uniqueItems:true,items:{...job,pattern:'^[^:/\\\\]+\\.[jJ][oO][bB]\\.[rR][sS][lL]$'}}},['runId','id','pending']),'For an explicitly native running batch only: replace its pending order with these job filenames, omitting any to remove. Use a stable request id for retries. GUI queue reordering is not exposed by this tool.'],
};
module.exports = {schemas};
