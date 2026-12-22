import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync, unlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'

export function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
}

// Private atomic snapshot includes the latest final response. Never expose it in history.
export class Journal {
  constructor(root = process.env.OPENCODE_SUBAGENT_STATE_DIR ??
    join(homedir(), '.local', 'state', 'opencode-subagent-mcp', 'jobs')) {
    this.root = resolve(root)
    mkdirSync(this.root, {recursive:true, mode:0o700})
  }
  path(id) {
    if (typeof id !== 'string' || !/^ses_[a-zA-Z0-9_-]{1,128}$/.test(id)) throw Error('Invalid agent id')
    return join(this.root, id+'.json')
  }
  save(record) {
    const file = this.path(record.id)
    const tmp = file+'.'+randomUUID()
    writeFileSync(tmp, JSON.stringify(record), {flag:'wx',mode:0o600})
    renameSync(tmp,file)
  }
  get(id) {
    const file = this.path(id)
    try {
      const row = JSON.parse(readFileSync(file,'utf8'))
      if (row?.id===id && typeof row.directory==='string' && typeof row.status==='string') return row
    } catch (e) {
      if (!(e instanceof SyntaxError) && e.code!=='ENOENT') throw e
    }
  }
  list(directory) {
    const cwd=resolve(directory)
    return readdirSync(this.root).filter(f=>/^ses_[a-zA-Z0-9_-]{1,128}\.json$/.test(f))
      .map(f=>this.get(f.slice(0,-5))).filter(r=>r && resolve(r.repoCwd || r.directory)===cwd)
      .sort((a,b)=>b.updatedAt-a.updatedAt)
  }
  async exclusive(id, fn) {
    const lock=this.path(id)+'.lock'
    try { writeFileSync(lock,String(process.pid),{flag:'wx',mode:0o600}) }
    catch (e) {
      if(e.code!=='EEXIST') throw e
      const pid=Number(readFileSync(lock,'utf8'))
      if (!pid || alive(pid)) throw Error('Concurrent resume in progress')
      unlinkSync(lock)
      writeFileSync(lock,String(process.pid),{flag:'wx',mode:0o600})
    }
    try { return await fn() } finally { unlinkSync(lock) }
  }
}

export function visible(row) {
  if (!row) throw Error('No record for this agent. Check the original workspace and id.')
  const { usageBase, result, autoRecover, ...out }=row
  if (out.status==='running' && !alive(out.pid)) {
    out.status='interrupted'
    out.phase='owner exited; inspect with recover(inspect_only=true)'
  }
  return out
}
export function usageBreakdown(u) {
  return {...u, total:u.input+u.output+u.reasoning+u.cacheRead+u.cacheWrite}
}
export function record(job) {
  return {
    id: job.id, pid: process.pid, description:job.description, directory:job.directory, repoCwd:job.repoCwd,
    status:job.status, model:job.result?.model ?? job.model, effort:job.prompt.variant,
    phase:job.status==='running'?job.phase:job.status, startedAt:job.startedAt,
    updatedAt:Date.now(), lastActivity:job.lastActivity, finishedAt:job.finishedAt, turns:job.turns,
    lastTool:job.lastTool, toolsStarted:job.toolsStarted, toolsCompleted:job.toolsCompleted,
    toolFailures:job.toolFailures, writes:job.writes, steers:job.steers,
    retryAt:job.retryAt, permissionsPending:job.permissionsPending, permissionEvents:job.permissionEvents, usageBase:job.usageBase,
    isolated:!!job.worktree, permissionMode:job.permissionMode,
    ...(job.result && {result:job.result,usage:usageBreakdown(job.result.usage)})
  }
}
