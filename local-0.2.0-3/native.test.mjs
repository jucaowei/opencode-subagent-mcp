import {test} from 'node:test'
import assert from 'node:assert/strict'
import {buildRuleset} from './upgrade/permissions.js'
import {v2Permissions,restrictV2Rules,parseV2Event} from './upgrade/opencode/v2.js'
import {Runner,Job,MODEL} from './upgrade/runner.js'
import {record} from './upgrade/journal.js'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
const rules=(settings={})=>buildRuleset({mode:'auto',v2:true,nativeDefaults:true,claude:{ask:[],allow:[],deny:[]},...settings})
test('native auto omits blanket grant and protects sensitive actions',()=>{
 const r=v2Permissions(rules())
 assert(!r.some(x=>x.effect==='allow'))
 for(const [action,resource] of [['read','*.env'],['shell','git push *'],['shell','rm *'],['external_directory','*']])
  assert(r.some(x=>x.action===action&&x.resource===resource&&x.effect==='ask'))
})
test('tool allowlist does not enable excluded tools and explicit deny stays last',()=>{
 const r=v2Permissions(restrictV2Rules(rules({nativeDefaults:false,claude:{allow:[],ask:[],deny:['Read(./*.env)']}}),['read']))
 assert.equal(r[0].effect,'deny')
 assert(!r.some(x=>x.action==='edit'))
 assert.equal(r.filter(x=>x.action==='read'&&x.resource==='*.env').at(-1).effect,'deny')
})
test('plan and worktree keep their restrictions',()=>{
 for(const mode of ['auto','plan']){
  const r=v2Permissions(rules({isolated:true,mode}))
  assert.equal(r.filter(x=>x.action==='external_directory').at(-1).effect,'deny')
  if(mode==='plan')assert(!r.some(x=>['shell','edit'].includes(x.action)&&x.effect!=='deny'))
 }
})
test('native save scope survives transport',()=>{
 const event=parseV2Event(JSON.stringify({type:'permission.asked',data:{action:'shell',resources:['git status --short'],save:['git status *']}}))
 assert.deepEqual(event.properties.always,['git status *'])
})
function setup(t,askPermission){
 const root=mkdtempSync(join(tmpdir(),'permission-test-'))
 t.after(()=>rmSync(root,{recursive:true,force:true}))
 process.env.OPENCODE_SUBAGENT_STATE_DIR=root
 const replies=[]
 const runner=new Runner({},async()=>({replyPermission:async(...args)=>replies.push(args[2])}),{askPermission})
 const job=new Job('ses_perm','test',root,MODEL,'auto',{variant:'high'},[])
 runner.track(job)
 runner.owners.set(job.id,job)
 return {runner,job,replies,req:{id:'per_trial',sessionID:job.id,permission:'shell',patterns:['PRIVATE_DATA']}}
}
test('duplicate SSE and polling request gets only one reply, journal has no command or feedback',async t=>{
 const {runner,job,replies,req}=setup(t,()=>({reply:'once',message:'PRIVATE_FEEDBACK'}))
 await Promise.all([runner.handlePermission(req),runner.handlePermission(req)])
 assert.deepEqual(replies,['once'])
 assert.equal(job.permissionsPending,0)
 assert.equal(record(job).permissionEvents.length,1)
 assert(!JSON.stringify(runner.journal.get(job.id)).includes('PRIVATE_'))
})
test('provider resolved requests receive no duplicate answer',async t=>{
 const {runner,job,replies,req}=setup(t,()=>({resolved:true}))
 await runner.handlePermission(req)
 assert.deepEqual(replies,[])
 assert.equal(job.permissionEvents[0].outcome,'resolved_by_provider')
})
test('failure to show a form never grants permission',async t=>{
 const {runner,job,replies,req}=setup(t,()=>{throw Error('offline')})
 await runner.handlePermission(req)
 assert.deepEqual(replies,['reject'])
 assert.equal(job.permissionEvents[0].outcome,'unavailable')
})
test('broad imported grant does not remove auto safeguards',()=>{
 const r=v2Permissions(rules({claude:{allow:['Bash(*)'],deny:[],ask:[]}}))
 assert.equal(r.filter(x=>x.action==='shell'&&['*','git push *'].includes(x.resource)).at(-1).effect,'ask')
})
