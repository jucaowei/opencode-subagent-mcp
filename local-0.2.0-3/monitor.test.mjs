import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js'
import {createServer} from './upgrade/server.js'
import {Journal} from './upgrade/journal.js'
test('status long poll observes completion and never resumes interrupted tasks',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'monitor-'))
 t.after(()=>rmSync(dir,{recursive:true,force:true}))
 process.env.OPENCODE_SUBAGENT_STATE_DIR=dir
 const journal=new Journal()
 const row={id:'ses_monitor',status:'running',pid:process.pid,directory:dir,autoRecover:true,permissionMode:'plan'}
 journal.save(row)
 const {mcp,shutdown}=createServer({opencodeBin:'no-such-binary'})
 const [a,b]=InMemoryTransport.createLinkedPair()
 const c=new Client({name:'observer',version:'1'})
 t.after(async()=>{await c.close();shutdown()})
 await mcp.connect(a)
 await c.connect(b)
 const read=async()=>JSON.parse((await c.callTool({name:'status',arguments:{agent_id:row.id,timeout_seconds:2}})).content[0].text)
 setTimeout(()=>journal.save({...row,status:'completed'}),50)
 assert.equal((await read()).status,'completed')
 journal.save({...row,pid:-1})
 assert.equal((await read()).status,'interrupted')
 assert.equal(journal.get(row.id).pid,-1)
})
