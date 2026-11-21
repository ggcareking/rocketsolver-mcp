#!/usr/bin/env node
'use strict';
const {Server}=require('@modelcontextprotocol/sdk/server/index.js');
const {StdioServerTransport}=require('@modelcontextprotocol/sdk/server/stdio.js');
const {ListToolsRequestSchema,CallToolRequestSchema}=require('@modelcontextprotocol/sdk/types.js');
const Ajv=require('ajv');
const {schemas}=require('./tool-schemas.cjs');
const {dispatch}=require('./task-tools.cjs');
const {version}=require('../package.json');

const ajv=new Ajv();
const tools=[], validators=new Map();
for(const [key,[inputSchema,description]] of Object.entries(schemas)){
  const name='rocketsolver_'+key;
  tools.push({name,description,inputSchema});
  validators.set(name,{key,validate:ajv.compile(inputSchema)});
}
const server=new Server({name:'rocketsolver-mcp',version},{capabilities:{tools:{}},
  instructions:'Use the local RocketSolver GUI by default. Submit tasks with rocketsolver_start, then poll status and read result. Never claim that a submitted task has finished. Native-only execution requires an explicit user request.'});
server.setRequestHandler(ListToolsRequestSchema,async()=>({tools}));
server.setRequestHandler(CallToolRequestSchema,async({params})=>{
  const spec=validators.get(params.name), args=params.arguments??{};
  try {
    if(!spec)throw Error('Unknown tool.');
    if(!spec.validate(args))throw Error('Invalid arguments: '+ajv.errorsText(spec.validate.errors));
    const data=await dispatch(spec.key,args);
    return {content:[{type:'text',text:JSON.stringify(data)}]};
  } catch(e) {return {isError:true,content:[{type:'text',text:e.message}]};}
});
server.connect(new StdioServerTransport()).catch(e=>{console.error(e.message);process.exitCode=1;});
