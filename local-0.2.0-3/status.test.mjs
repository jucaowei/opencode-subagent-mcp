import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js'
import {createServer} from './upgrade/server.js'
import {Journal} from './upgrade/journal.js'

const row=(dir,extra={})=>({id:'ses_status',status:'running',pid:process.pid,directory:dir,autoRecover:false,permissionMode:'plan',...extra})

async function setup(t){
 const dir=mkdtempSync(join(tmpdir(),'status-'))
 t.after(()=>rmSync(dir,{recursive:true,force:true}))
 process.env.OPENCODE_SUBAGENT_STATE_DIR=dir
 const journal=new Journal()
 const {mcp,shutdown}=createServer({opencodeBin:'no-such-binary'})
 const [a,b]=InMemoryTransport.createLinkedPair()
 const c=new Client({name:'observer',version:'1'})
 t.after(async()=>{await c.close();shutdown()})
 await mcp.connect(a)
 await c.connect(b)
 const call=async(name,args={})=>JSON.parse((await c.callTool({name,arguments:args})).content[0].text)
 return {dir,journal,c,call}
}

const hasResultKey=v=>v&&typeof v==='object'&&(Object.prototype.hasOwnProperty.call(v,'result')||Object.values(v).some(hasResultKey))

test('exposes eight tools without wait or agent.auto_recover',async t=>{
 const {c}=await setup(t)
 const {tools}=await c.listTools()
 const names=tools.map(x=>x.name)
 assert.equal(names.length,8)
 assert.ok(!names.includes('wait'))
 assert.ok(!('auto_recover' in tools.find(t=>t.name==='agent').inputSchema.properties))
})

test('status observes completion and returns top-level result only when requested',async t=>{
 const {dir,journal,c,call}=await setup(t)
 const r=row(dir)
 journal.save(r)
 setTimeout(()=>journal.save({...r,status:'completed',result:{agentId:r.id,status:'completed',text:'all good',structured:{files:['a.txt']}}}),30)
 const res=await call('status',{agent_id:r.id,timeout_seconds:2,include_result:true})
 assert.equal(res.status,'completed')
 assert.deepEqual(res.result,{agentId:r.id,status:'completed',text:'all good',structured:{files:['a.txt']}})
})

test('status returns result.error for failed task',async t=>{
 const {dir,journal,call}=await setup(t)
 const r=row(dir)
 journal.save({...r,status:'failed',result:{agentId:r.id,status:'failed',error:'boom'}})
 const res=await call('status',{agent_id:r.id,include_result:true})
 assert.equal(res.status,'failed')
 assert.equal(res.result.error,'boom')
})

test('status and history hide result by default and when include_result is false',async t=>{
 const {dir,journal,call}=await setup(t)
 const r=row(dir)
 journal.save({...r,status:'completed',result:{agentId:r.id,status:'completed',text:'secret-output',structured:{secret:'hidden'}}})
 for (const args of [{agent_id:r.id},{agent_id:r.id,include_result:false}]){
  const res=await call('status',args)
  assert.equal(res.status,'completed')
  assert.equal(hasResultKey(res),false)
  assert.ok(!JSON.stringify(res).includes('secret-output'))
 }
 const history=await call('history',{cwd:dir})
 assert.equal(history[0].id,r.id)
 assert.equal(hasResultKey(history),false)
 assert.ok(!JSON.stringify(history).includes('secret-output'))
})

test('status short timeout returns promptly while task is still running',async t=>{
 const {dir,journal,call}=await setup(t)
 const r=row(dir)
 journal.save(r)
 const start=Date.now()
 const res=await call('status',{agent_id:r.id,timeout_seconds:0.05,include_result:true})
 assert.ok(Date.now()-start<1000)
 assert.equal(res.status,'running')
})

test('interrupted task is not recovered even with autoRecover true',async t=>{
 const {dir,journal,call}=await setup(t)
 const r=row(dir,{pid:-1,autoRecover:true})
 journal.save(r)
 const res=await call('status',{agent_id:r.id,timeout_seconds:0.05,include_result:true})
 assert.equal(res.status,'interrupted')
 assert.equal(journal.get(r.id).pid,-1)
})
