/**
 * End-to-end regression suite for the one-click sync pipeline.
 *
 * Builds a throwaway bare "remote" plus two clones, mounts the plugin against
 * one of them, and drives the real HTTP handlers against real git. Every
 * scenario that matters for data safety has a case here — in particular the
 * autostash conflict that used to publish `<<<<<<<` to the remote.
 *
 * Run with: npm test    (or: node test/e2e-sync.mjs)
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply } from '../index.js'

const ROOT = path.join(os.tmpdir(), `skills-sync-e2e-${process.pid}`)
fs.rmSync(ROOT, { recursive: true, force: true })
fs.mkdirSync(ROOT, { recursive: true })

const REMOTE = path.join(ROOT, 'remote.git')
const ALICE = path.join(ROOT, 'alice')
const BOB = path.join(ROOT, 'bob')

const g = (args, cwd) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

// ── fixture ────────────────────────────────────────────────────────────────
fs.mkdirSync(REMOTE)
execFileSync('git', ['init', '--bare', '--initial-branch=main'], { cwd: REMOTE, stdio: 'ignore' })

fs.mkdirSync(ALICE)
g(['init', '--initial-branch', 'main'], ALICE)
g(['config', 'user.name', 'alice'], ALICE)
g(['config', 'user.email', 'alice@x'], ALICE)
fs.mkdirSync(path.join(ALICE, 'ops-pitfalls'))
fs.writeFileSync(path.join(ALICE, 'ops-pitfalls/SKILL.md'), 'line1\nline2\nline3\n')
g(['add', '-A'], ALICE)
g(['commit', '-m', 'init'], ALICE)
g(['remote', 'add', 'origin', REMOTE], ALICE)
g(['push', '-u', 'origin', 'main'], ALICE)

execFileSync('git', ['clone', REMOTE, BOB], { stdio: 'ignore' })
g(['config', 'user.name', 'bob'], BOB)
g(['config', 'user.email', 'bob@x'], BOB)

// ── mount the plugin against bob's repo ────────────────────────────────────
const routes = new Map()
const logs = []
const ctx = {
  logger: {
    info: (m) => logs.push(['info', m]),
    warn: (m) => logs.push(['warn', m]),
    error: (m) => logs.push(['error', m]),
  },
  webServer: {
    register: ({ path: p, handler }) => {
      routes.set(p, handler)
      return () => routes.delete(p)
    },
  },
  get: (n) => (n === 'configEditor' ? { edit: async () => {} } : undefined),
  fiber: { entry: { options: { config: {} } } },
  effect: (fn) => {
    const dispose = fn()
    return () => dispose?.()
  },
}
apply(ctx, { repoPath: BOB, remoteUrl: REMOTE, branch: 'main', autoSync: false, proxyMode: 'off' })

const call = (p, method = 'GET', body) =>
  new Promise((resolve) => {
    const res = {
      writeHead() {},
      end(chunk) {
        resolve(chunk ? JSON.parse(chunk) : null)
      },
    }
    const req = (async function* () {
      if (body !== undefined) yield Buffer.from(JSON.stringify(body))
    })()
    req.method = method
    routes.get(p)(req, res).catch((error) => resolve({ ok: false, thrown: String(error) }))
  })

const results = []
const check = (name, pass, detail) => {
  results.push({ name, pass, detail })
  console.log(`${pass ? '  PASS' : '  FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}

/** Make the remote move ahead by one commit touching `file`. */
const remoteCommit = (file, content, message) => {
  g(['pull', '--rebase', 'origin', 'main'], ALICE)
  fs.writeFileSync(path.join(ALICE, file), content)
  g(['add', '-A'], ALICE)
  g(['commit', '-m', message], ALICE)
  g(['push', 'origin', 'main'], ALICE)
}

const skillPath = path.join(BOB, 'ops-pitfalls/SKILL.md')

// ═══ A：正常路径 ══════════════════════════════════════════════════════════
console.log('\n=== A：本地有新文件、远端无变化 → 提交并推送 ===')
fs.writeFileSync(path.join(BOB, 'new-skill.md'), 'fresh skill\n')
let r = await call('/api/skills-sync/sync', 'POST')
check('A1 返回 ok', r?.ok === true, `ok=${r?.ok} step=${r?.step}`)
check('A2 committed=true', r?.committed === true, `committed=${r?.committed}`)
check('A3 pushed=true', r?.pushed === true, `pushed=${r?.pushed}`)
const remoteLogA = g(['log', '--format=%s', 'main'], REMOTE).split('\n')
check('A4 远端已有提交', remoteLogA.some((x) => x.startsWith('chore: sync skills')), remoteLogA[0])
check('A5 远端含新文件', g(['ls-tree', '-r', '--name-only', 'main'], REMOTE).includes('new-skill.md'))
const stampLine = remoteLogA.find((x) => x.startsWith('chore: sync skills')) ?? ''
const localHour = String(new Date().getHours()).padStart(2, '0')
check('A6 提交信息用本地时区', stampLine.includes(` ${localHour}:`), stampLine)

// ═══ B：干净工作区 + 远端领先 ═════════════════════════════════════════════
console.log('\n=== B：远端有新提交、本地干净 → 拉取且不新建提交 ===')
remoteCommit('from-alice.md', 'alice wrote this\n', 'alice adds file')
r = await call('/api/skills-sync/sync', 'POST')
check('B1 返回 ok', r?.ok === true, `ok=${r?.ok} step=${r?.step}`)
check('B2 committed=false', r?.committed === false, `committed=${r?.committed}`)
check('B3 本地已拿到 alice 的文件', fs.existsSync(path.join(BOB, 'from-alice.md')))
check('B4 无残留 stash', !g(['stash', 'list'], BOB).includes('autostash'), g(['stash', 'list'], BOB) || '(空)')

// ═══ C：关键回归 —— autostash 冲突绝不能推上去 ════════════════════════════
console.log('\n=== C【关键】：本地未提交改动与远端冲突 → 必须停下，不推冲突标记 ===')
fs.writeFileSync(skillPath, 'line1-BOB-LOCAL\nline2\nline3\n')
remoteCommit('ops-pitfalls/SKILL.md', 'line1-ALICE-REMOTE\nline2\nline3\n', 'alice edits line1')
const remoteBefore = g(['show', 'main:ops-pitfalls/SKILL.md'], REMOTE)

r = await call('/api/skills-sync/sync', 'POST')
check('C1 未返回 ok', r?.ok === false, `ok=${r?.ok} step=${r?.step}`)
check('C2 标记为 conflict', r?.conflict === true, `conflict=${r?.conflict}`)
check('C3 给出中文原因', Array.isArray(r?.reasons) && r.reasons.length > 0, r?.reasons?.[0])
const remoteAfter = g(['show', 'main:ops-pitfalls/SKILL.md'], REMOTE)
check('C4 远端文件未被污染', !remoteAfter.includes('<<<<<<<'), `含标记=${remoteAfter.includes('<<<<<<<')}`)
check('C5 远端内容未变', remoteAfter === remoteBefore)
check('C6 本地未产生自动提交', g(['log', '-1', '--format=%s'], BOB) !== 'chore: sync skills', g(['log', '-1', '--format=%s'], BOB))

// ═══ D：abort 必须彻底恢复 ════════════════════════════════════════════════
console.log('\n=== D：放弃本地改动 → 工作区必须真正干净 ===')
r = await call('/api/skills-sync/resolve', 'POST', { action: 'abort' })
check('D1 abort 成功', r?.ok === true, `ok=${r?.ok} steps=${(r?.steps ?? []).map((s) => s.step).join(',')}`)
check('D2 无 rebase 残留', !fs.existsSync(path.join(BOB, '.git/rebase-merge')) && !fs.existsSync(path.join(BOB, '.git/rebase-apply')))
check('D3 无 autostash 残留', !g(['stash', 'list'], BOB).includes('autostash'), g(['stash', 'list'], BOB) || '(空)')
check('D4 工作区干净', g(['status', '--porcelain'], BOB) === '', g(['status', '--porcelain'], BOB) || '(干净)')

r = await call('/api/skills-sync/sync', 'POST')
check('D5 abort 后 sync 恢复可用', r?.ok === true, `ok=${r?.ok} step=${r?.step}`)

// ═══ E：并发必须串行 ══════════════════════════════════════════════════════
console.log('\n=== E：并发调用 → 串行执行，都不撞 index.lock ===')
fs.writeFileSync(path.join(BOB, 'concurrent.md'), 'x\n')
const [e1, e2] = await Promise.all([
  call('/api/skills-sync/sync', 'POST'),
  call('/api/skills-sync/sync', 'POST'),
])
check('E1 两个都成功', e1?.ok === true && e2?.ok === true, `e1=${e1?.ok} e2=${e2?.ok}`)
check('E2 都无 index.lock 报错', !JSON.stringify([e1, e2]).includes('index.lock'))
check('E3 无 index.lock 泄漏', !fs.existsSync(path.join(BOB, '.git/index.lock')))

// ═══ F：已提交改动与远端真冲突 ════════════════════════════════════════════
console.log('\n=== F：已提交改动与远端冲突 → rebase 停下并报告 ===')
remoteCommit('ops-pitfalls/SKILL.md', 'line1-ALICE-V2\nline2\nline3\n', 'alice line1 v2')
fs.writeFileSync(skillPath, 'line1-BOB-COMMITTED\nline2\nline3\n')
g(['add', '-A'], BOB)
g(['commit', '-m', 'bob line1 committed'], BOB)

r = await call('/api/skills-sync/sync', 'POST')
check('F1 未返回 ok', r?.ok === false, `ok=${r?.ok} step=${r?.step}`)
check('F2 报告 rebase 冲突', r?.step === 'rebase' || r?.conflict === true, `step=${r?.step}`)
check('F3 列出冲突文件', Array.isArray(r?.unmerged) && r.unmerged.length > 0, (r?.unmerged ?? []).join(','))
check('F4 远端仍未被污染', !g(['show', 'main:ops-pitfalls/SKILL.md'], REMOTE).includes('<<<<<<<'))

// ═══ G：标记未清理时 continue 必须被拒 ════════════════════════════════════
console.log('\n=== G：冲突标记没清干净就点继续 → 拒绝 ===')
r = await call('/api/skills-sync/resolve', 'POST', { action: 'continue' })
check('G1 拒绝继续', r?.ok === false, `ok=${r?.ok}`)
check('G2 指出仍有冲突标记', Array.isArray(r?.markers) && r.markers.length > 0, (r?.markers ?? []).join(','))

// ═══ H：修好后 continue 应完成 ════════════════════════════════════════════
console.log('\n=== H：手工改好后继续 → 完成 rebase 并推送 ===')
fs.writeFileSync(skillPath, 'line1-MERGED\nline2\nline3\n')
r = await call('/api/skills-sync/resolve', 'POST', { action: 'continue' })
check('H1 continue 成功', r?.ok === true, `ok=${r?.ok} steps=${(r?.steps ?? []).map((s) => s.step).join(',')}`)
check('H2 rebase 已结束', !fs.existsSync(path.join(BOB, '.git/rebase-merge')))
check('H3 本地已合入', fs.readFileSync(skillPath, 'utf8').includes('line1-MERGED'))

r = await call('/api/skills-sync/sync', 'POST')
check('H4 continue 后可正常 sync', r?.ok === true, `ok=${r?.ok} step=${r?.step}`)
check('H5 远端已收到合并结果', g(['show', 'main:ops-pitfalls/SKILL.md'], REMOTE).includes('line1-MERGED'))

// ═══ 汇总 ═════════════════════════════════════════════════════════════════
fs.rmSync(ROOT, { recursive: true, force: true })
const failed = results.filter((x) => !x.pass)
console.log(`\n${'='.repeat(60)}`)
console.log(`总计 ${results.length} 项，通过 ${results.length - failed.length}，失败 ${failed.length}`)
for (const f of failed) console.log(`  - ${f.name}${f.detail ? ` (${f.detail})` : ''}`)
process.exit(failed.length > 0 ? 1 : 0)
