import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Runner,Job,MODEL} from './upgrade/runner.js'
import {usageBreakdown} from './upgrade/journal.js'
function fixture(t) {
 const root=mkdtempSync(join(tmpdir(),'delegate-test-'))
 t.after(()=>rmSync(root,{recursive:true,force:true}))
 process.env.OPENCODE_SUBAGENT_STATE_DIR=root
 const oc={apiVersion:2,aborts:0,async abort(){this.aborts++},async recentMessages(){return []},async getSession(){return {}}}
 const runner=new Runner({maxConcurrent:4},async()=>oc,{})
 const job=new Job('ses_trial','test',root,MODEL,'plan',{variant:'high'},[])
 runner.jobs.set(job.id,job)
 runner.track(job)
 return {oc,runner,job}
}
test('long backoff keeps job running',t=>{
 const {oc,runner,job}=fixture(t)
 runner.handleRetry(job.id,{next:Date.now()+3600000,attempt:4})
 assert.equal(runner.snapshot(job.id).phase,'retrying')
 assert.equal(oc.aborts,0)
})
test('auth failures stop retries once',async t=>{
 const {oc,runner,job}=fixture(t)
 for(let i=0;i<2;i++)runner.handleRetry(job.id,{errorType:'provider.auth'})
 assert.equal((await job.done).status,'failed')
 assert.equal(oc.aborts,1)
})
test('reject model substitution and write auto-recovery',async t=>{
 const {runner}=fixture(t)
 await assert.rejects(runner.start({model:'other'}),/installation requires/)
 await assert.rejects(runner.start({model:MODEL,permissionMode:'auto',autoRecover:true}),/read-only/)
})
test('concurrent recovery rejected',async t=>{
 const {runner,job}=fixture(t)
 await runner.journal.exclusive(job.id,()=>assert.rejects(runner.resume(job.id,'continue'),/Concurrent/))
})
test('aborted answer is never a successful result',async t=>{
 const {runner,job}=fixture(t)
 await runner.complete(job,undefined,[{info:{role:'assistant',error:{name:'MessageAbortedError'}},parts:[]}])
 assert.equal(job.status,'stopped')
})
test('token counts include each category once',()=>{
 assert.equal(usageBreakdown({input:1,output:2,reasoning:4,cacheRead:8,cacheWrite:16}).total,31)
})
