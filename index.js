/**
 * Skills Sync — Host plugin.
 *
 * Responsibilities:
 *   1. Serve the floating-button RPCs (pull / push / state).
 *   2. Serve the Settings page RPCs (read config, save config, test connection,
 *      create the remote repository when it does not exist).
 *   3. Keep the git token in the credential store, never in configuration.
 *   4. Contribute a system-prompt section that tells the agent where
 *      self-authored skills must be archived.
 *   5. Synchronize `<repo>/.global-rules/AGENTS.md` bidirectionally with
 *      local client global instruction files (`~/.dsh/AGENTS.md`, etc.).
 */
import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import { promisify } from 'node:util'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  detectProxy,
  gitProxyConfig,
  parseProxyUrl,
  proxyFetch,
  proxyFromEnv,
  testProxy,
} from './proxy.js'

const execFileAsync = promisify(execFile)

/** Absolute directory of this plugin, used by the self-update endpoint. */
const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url))

export const name = 'skills-sync'

/** Services this plugin needs; it stays inactive when one is absent. */
export const inject = ['webServer']

/** Credential record key holding the git access token. */
const CREDENTIAL_KEY = 'skills-sync/git-token'

function normalizeConfig(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const str = (value, fallback) => (typeof value === 'string' && value.length > 0 ? value : fallback)
  return {
    repoPath: str(input.repoPath, ''),
    remoteUrl: str(input.remoteUrl, ''),
    branch: str(input.branch, 'main'),
    provider: str(input.provider, 'github'),
    username: str(input.username, ''),
    private: input.private !== false,
    autoCreateRepo: input.autoCreateRepo !== false,
    routePrefix: str(input.routePrefix, '/api/skills-sync'),
    discipline: input.discipline !== false,
    autoSync: input.autoSync !== false,
    syncGlobalRules: input.syncGlobalRules !== false,
    userHome: str(input.userHome, ''),
    syncInterval: typeof input.syncInterval === 'number' && input.syncInterval >= 60 ? input.syncInterval : 300, // 默认 5 分钟
    // ── network proxy ────────────────────────────────────────────────────
    // mode: 'off'      → force direct, overriding any proxy in env/.gitconfig
    //       'custom'   → use proxyUrl
    //       'auto'     → reuse an already-working proxy, else probe local ports
    //       'inherit'  → leave git to its own configuration, fetch honours env
    proxyMode: ['off', 'custom', 'auto', 'inherit'].includes(input.proxyMode) ? input.proxyMode : 'auto',
    proxyUrl: str(input.proxyUrl, ''),
  }
}

// ── global rules (`<repo>/.global-rules/AGENTS.md` ↔ `~/.dsh/AGENTS.md`) ──

const GLOBAL_RULES_REL = path.join('.global-rules', 'AGENTS.md')
const GLOBAL_RULES_SCRIPT_REL = path.join('.global-rules', 'sync_global_rules.py')
const GLOBAL_RULES_HOOKS = ['post-merge', 'post-rewrite', 'post-checkout']
const GLOBAL_RULES_HOOK_MARKER = '# Managed by .global-rules/sync_global_rules.py'
const GLOBAL_RULES_HOOK_BODY = [
  '#!/bin/sh',
  GLOBAL_RULES_HOOK_MARKER,
  'REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || exit 0',
  'SCRIPT="$REPO_ROOT/.global-rules/sync_global_rules.py"',
  '[ -f "$SCRIPT" ] || exit 0',
  'if command -v py >/dev/null 2>&1; then',
  '  py -3 "$SCRIPT" --from-hook >/dev/null 2>&1 || true',
  'elif command -v python3 >/dev/null 2>&1; then',
  '  python3 "$SCRIPT" --from-hook >/dev/null 2>&1 || true',
  'elif command -v python >/dev/null 2>&1; then',
  '  python "$SCRIPT" --from-hook >/dev/null 2>&1 || true',
  'fi',
  'exit 0',
  '',
].join('\n')

function normalizeLfBuffer(raw) {
  let slice = raw
  if (slice.length >= 3 && slice[0] === 0xef && slice[1] === 0xbb && slice[2] === 0xbf) {
    slice = slice.subarray(3)
  }
  let text = slice.toString('utf8').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  if (!text.endsWith('\n')) text += '\n'
  return Buffer.from(text, 'utf8')
}

function sha256Upper(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex').toUpperCase()
}

async function isFile(filePath) {
  try {
    return (await fs.stat(filePath)).isFile()
  } catch {
    return false
  }
}

async function isDir(dirPath) {
  try {
    return (await fs.stat(dirPath)).isDirectory()
  } catch {
    return false
  }
}

async function atomicWriteFile(destPath, data) {
  await fs.mkdir(path.dirname(destPath), { recursive: true })
  const tmpPath = path.join(
    path.dirname(destPath),
    `.${path.basename(destPath)}.tmp.${process.pid}.${Date.now()}`,
  )
  await fs.writeFile(tmpPath, data)
  await fs.rename(tmpPath, destPath)
}

function resolveGlobalRulesHome(cfg, effectiveRepoPath) {
  if (!cfg.syncGlobalRules) return null
  if (cfg.userHome) return cfg.userHome
  // Guard throwaway temp repos (e.g. unit/e2e fixtures without `userHome`) from
  // touching the host user's real `~/.dsh/AGENTS.md`.
  const tmpRoot = path.resolve(os.tmpdir())
  const resolvedRepo = path.resolve(effectiveRepoPath)
  const relToTmp = path.relative(tmpRoot, resolvedRepo)
  if (relToTmp && !relToTmp.startsWith('..') && !path.isAbsolute(relToTmp)) {
    return null
  }
  return os.homedir()
}

function globalRulePaths(repoDir, homeDir, customUserHome) {
  const dshHome = !customUserHome && process.env.DSH_HOME
    ? process.env.DSH_HOME
    : path.join(homeDir, '.dsh')
  const agentsHome = !customUserHome && process.env.DSH_AGENTS_HOME
    ? process.env.DSH_AGENTS_HOME
    : path.join(homeDir, '.agents')
  return {
    sourceFile: path.join(repoDir, GLOBAL_RULES_REL),
    hookScript: path.join(repoDir, GLOBAL_RULES_SCRIPT_REL),
    stateFile: path.join(agentsHome, '.global-rules-sync-state.json'),
    backupRoot: path.join(agentsHome, '.skill-repo-backup'),
    dshFile: path.join(dshHome, 'AGENTS.md'),
    targets: [
      { client: 'dsh', file: path.join(dshHome, 'AGENTS.md'), alwaysCreateDir: true },
      { client: 'agents', file: path.join(agentsHome, 'AGENTS.md'), alwaysCreateDir: true },
      { client: 'claude', file: path.join(homeDir, '.claude', 'CLAUDE.md'), alwaysCreateDir: false },
      { client: 'codex', file: path.join(homeDir, '.codex', 'AGENTS.md'), alwaysCreateDir: false },
    ],
  }
}

async function readLastSyncedSha(stateFile) {
  try {
    const raw = await fs.readFile(stateFile, 'utf8')
    const parsed = JSON.parse(raw)
    return typeof parsed?.last_synced_sha256 === 'string' ? parsed.last_synced_sha256 : ''
  } catch {
    return ''
  }
}

async function saveLastSyncedSha(stateFile, sha, syncedPaths) {
  const payload = `${JSON.stringify(
    {
      last_synced_sha256: sha,
      updated_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      targets: syncedPaths,
    },
    null,
    2,
  )}\n`
  await atomicWriteFile(stateFile, Buffer.from(payload, 'utf8'))
}

async function backupRuleFile(backupRoot, filePath, tag) {
  const now = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const ts = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  const dir = path.join(backupRoot, `global-rules-${ts}`)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  const dst = path.join(dir, `${tag}-${path.basename(filePath)}`)
  await fs.copyFile(filePath, dst)
  return dst
}

/**
 * True only when `~/.dsh/AGENTS.md` was genuinely edited on THIS machine after
 * the last recorded sync while `<repo>/.global-rules/AGENTS.md` stayed at
 * `last_synced_sha256`. Prevents a fresh machine's stale `AGENTS.md` (where
 * `last_synced_sha256` is empty) from clobbering the remote source of truth.
 */
async function hasPendingLocalRuleEdit(repoDir, homeDir, customUserHome) {
  if (!homeDir) return false
  const paths = globalRulePaths(repoDir, homeDir, customUserHome)
  if (!(await isFile(paths.sourceFile)) || !(await isFile(paths.dshFile))) return false
  const lastSha = await readLastSyncedSha(paths.stateFile)
  if (!lastSha) return false
  const [srcRaw, dshRaw] = await Promise.all([
    fs.readFile(paths.sourceFile),
    fs.readFile(paths.dshFile),
  ])
  const srcSha = sha256Upper(normalizeLfBuffer(srcRaw))
  const dshSha = sha256Upper(normalizeLfBuffer(dshRaw))
  return srcSha === lastSha && dshSha !== lastSha
}

async function ensureGlobalRulesGitHooks(repoDir, paths) {
  if (!(await isFile(paths.hookScript))) return
  const hooksDir = path.join(repoDir, '.git', 'hooks')
  if (!(await isDir(path.join(repoDir, '.git')))) return
  await fs.mkdir(hooksDir, { recursive: true })
  const hookBuf = Buffer.from(GLOBAL_RULES_HOOK_BODY, 'utf8')
  for (const hookName of GLOBAL_RULES_HOOKS) {
    const hp = path.join(hooksDir, hookName)
    if (await isFile(hp)) {
      const existing = await fs.readFile(hp, 'utf8').catch(() => '')
      if (existing.includes(GLOBAL_RULES_HOOK_MARKER)) continue
      await backupRuleFile(paths.backupRoot, hp, `git-hook-${hookName}`)
      const merged = `${existing.trimEnd()}\n\n${GLOBAL_RULES_HOOK_BODY.replace(/^#!\/bin\/sh\n/, '')}`
      await atomicWriteFile(hp, normalizeLfBuffer(Buffer.from(merged, 'utf8')))
    } else {
      await atomicWriteFile(hp, hookBuf)
    }
    try {
      await fs.chmod(hp, 0o755)
    } catch {
      /* chmod is advisory on Windows */
    }
  }
}

/**
 * Distribute `<repo>/.global-rules/AGENTS.md` to `~/.dsh/AGENTS.md` and other
 * installed local AI clients after a pull/rebase/bootstrap.
 */
async function distributeGlobalRulesAfterPull(repoDir, homeDir, customUserHome, logger) {
  if (!homeDir) return { synced: false }
  try {
    const paths = globalRulePaths(repoDir, homeDir, customUserHome)
    if (!(await isFile(paths.sourceFile))) return { synced: false }

    const srcRaw = await fs.readFile(paths.sourceFile)
    const srcBuf = normalizeLfBuffer(srcRaw)
    const srcSha = sha256Upper(srcBuf)
    const lastSha = await readLastSyncedSha(paths.stateFile)
    const syncedPaths = []

    for (const target of paths.targets) {
      const parentDir = path.dirname(target.file)
      if (!target.alwaysCreateDir && !(await isDir(parentDir))) continue
      if (await isFile(target.file)) {
        const curRaw = await fs.readFile(target.file)
        if (Buffer.compare(curRaw, srcBuf) === 0) {
          syncedPaths.push(target.file)
          continue
        }
        const curSha = sha256Upper(normalizeLfBuffer(curRaw))
        if (curSha !== srcSha && curSha !== lastSha) {
          await backupRuleFile(paths.backupRoot, target.file, `${target.client}-before-sync`)
        }
      }
      await atomicWriteFile(target.file, srcBuf)
      syncedPaths.push(target.file)
    }

    await ensureGlobalRulesGitHooks(repoDir, paths)
    await saveLastSyncedSha(paths.stateFile, srcSha, syncedPaths)
    return { synced: true, sha256: srcSha, targets: syncedPaths }
  } catch (error) {
    logger?.warn?.(`skills-sync: global rules distribute failed: ${error instanceof Error ? error.message : String(error)}`)
    return { synced: false }
  }
}

/**
 * Reconcile local `~/.dsh/AGENTS.md` edits into `<repo>/.global-rules/AGENTS.md`
 * right before staging/committing on push or one-click sync.
 */
async function reconcileGlobalRulesBeforeCommit(repoDir, homeDir, customUserHome, logger) {
  if (!homeDir) return { harvested: false }
  try {
    const paths = globalRulePaths(repoDir, homeDir, customUserHome)
    if (!(await isFile(paths.sourceFile))) return { harvested: false }

    const lastSha = await readLastSyncedSha(paths.stateFile)
    if (!lastSha) {
      // First time `.global-rules/AGENTS.md` was created in this repo before any sync:
      // distribute to local clients if `~/.dsh/AGENTS.md` is absent so state is seeded.
      if (!(await isFile(paths.dshFile))) {
        await distributeGlobalRulesAfterPull(repoDir, homeDir, customUserHome, logger)
      }
      return { harvested: false }
    }

    const srcRaw = await fs.readFile(paths.sourceFile)
    const srcBuf = normalizeLfBuffer(srcRaw)
    const srcSha = sha256Upper(srcBuf)

    if (await isFile(paths.dshFile)) {
      const dshRaw = await fs.readFile(paths.dshFile)
      const dshBuf = normalizeLfBuffer(dshRaw)
      const dshSha = sha256Upper(dshBuf)

      if (srcSha === lastSha && dshSha !== lastSha) {
        // User edited `~/.dsh/AGENTS.md` directly -> harvest into repo source.
        await backupRuleFile(paths.backupRoot, paths.sourceFile, 'repo-source-before-harvest')
        await atomicWriteFile(paths.sourceFile, dshBuf)
        await distributeGlobalRulesAfterPull(repoDir, homeDir, customUserHome, logger)
        return { harvested: true, sha256: dshSha }
      }

      if (dshSha === lastSha && srcSha !== lastSha) {
        // Repo source `.global-rules/AGENTS.md` was edited directly -> refresh local clients too.
        await distributeGlobalRulesAfterPull(repoDir, homeDir, customUserHome, logger)
        return { harvested: false, distributedLocalEdit: true, sha256: srcSha }
      }
    } else {
      await distributeGlobalRulesAfterPull(repoDir, homeDir, customUserHome, logger)
    }
    return { harvested: false }
  } catch (error) {
    logger?.warn?.(`skills-sync: global rules reconcile failed: ${error instanceof Error ? error.message : String(error)}`)
    return { harvested: false }
  }
}

/**
 * Decide which proxy to use for one operation.
 *
 * `auto` never guesses blindly: it prefers whatever the process environment
 * already points at, and only probes the well-known local ports when there is
 * nothing configured. The resolved proxy is cached so a sync cycle does not
 * re-probe on every git call.
 */
function createProxyResolver(getConfig, logger) {
  let cached
  let cacheKey

  function key() {
    const cfg = getConfig()
    return `${cfg.proxyMode}|${cfg.proxyUrl}`
  }

  return {
    invalidate() {
      cached = undefined
      cacheKey = undefined
    },
    /** @returns {Promise<{proxy: object|undefined, disabled: boolean, source: string}>} */
    async resolve() {
      // Capture the key up front: detecting a proxy awaits, and a save that
      // lands during that await would otherwise store the old result under the
      // new key, making the new settings silently ignored until a restart.
      const requestKey = key()
      if (cacheKey === requestKey && cached !== undefined) return cached

      const cfg = getConfig()
      let result
      if (cfg.proxyMode === 'off') {
        // `null` means "explicitly no proxy" — it becomes an empty -c value.
        result = { proxy: null, disabled: true, source: 'off' }
      } else if (cfg.proxyMode === 'custom') {
        const parsed = parseProxyUrl(cfg.proxyUrl)
        result = parsed
          ? { proxy: parsed, disabled: false, source: 'custom' }
          : { proxy: undefined, disabled: false, source: 'custom-invalid' }
        if (!parsed && cfg.proxyUrl) {
          logger.warn(`skills-sync: proxyUrl is not a usable address: ${cfg.proxyUrl}`)
        }
      } else if (cfg.proxyMode === 'inherit') {
        result = { proxy: undefined, disabled: false, source: 'inherit' }
      } else {
        // auto
        const fromEnv = proxyFromEnv()
        if (fromEnv) {
          result = { proxy: fromEnv, disabled: false, source: 'env' }
        } else {
          const detected = await detectProxy()
          result = detected
            ? { proxy: detected, disabled: false, source: 'detected' }
            : { proxy: undefined, disabled: false, source: 'direct' }
          if (detected) logger.info(`skills-sync: detected proxy ${detected.url}`)
        }
      }

      // Do not cache a result that was computed for an outdated configuration.
      if (requestKey === key()) {
        cached = result
        cacheKey = requestKey
      }
      return result
    },
  }
}

/** Run one git command in the repository and never throw. */
async function git(repoPath, args, extraEnv, proxyArgs) {
  try {
    const prefix = proxyArgs && proxyArgs.length > 0 ? proxyArgs : []
    const { stdout, stderr } = await execFileAsync('git', ['-C', repoPath, ...prefix, ...args], {
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        LC_ALL: 'C',
        ...(extraEnv ?? {}),
      },
    })
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() }
  } catch (error) {
    return {
      ok: false,
      stdout: typeof error.stdout === 'string' ? error.stdout.trim() : '',
      stderr: typeof error.stderr === 'string' ? error.stderr.trim() : '',
      message: error instanceof Error ? error.message : String(error),
      code: typeof error.code === 'number' ? error.code : undefined,
    }
  }
}

/** Read the working-tree state the UI needs. */
async function readState(repoPath, branch, rulesCtx) {
  const status = await git(repoPath, ['status', '--porcelain'])
  const dirty = status.ok ? status.stdout.split('\n').filter((line) => line.length > 0) : []
  if (rulesCtx?.homeDir && (await hasPendingLocalRuleEdit(repoPath, rulesCtx.homeDir, rulesCtx.customUserHome))) {
    dirty.push(' M .global-rules/AGENTS.md (~/.dsh/AGENTS.md)')
  }

  const revParse = await git(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD'])
  const current = revParse.ok ? revParse.stdout : ''

  let behind = 0
  let ahead = 0
  const upstream = await git(repoPath, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])
  if (upstream.ok && upstream.stdout) {
    const counts = await git(repoPath, ['rev-list', '--left-right', '--count', `@{u}...HEAD`])
    if (counts.ok && counts.stdout) {
      const [left, right] = counts.stdout.split(/\s+/)
      behind = Number.parseInt(left ?? '0', 10) || 0
      ahead = Number.parseInt(right ?? '0', 10) || 0
    }
  }

  const last = await git(repoPath, ['log', '-1', '--format=%h %s'])
  const remote = await git(repoPath, ['remote', 'get-url', 'origin'])

  return {
    branch: current || branch,
    dirtyCount: dirty.length,
    dirtyFiles: dirty.slice(0, 20),
    ahead,
    behind,
    lastCommit: last.ok ? last.stdout : '',
    remoteUrl: remote.ok ? stripCredentials(remote.stdout) : '',
    hasUpstream: upstream.ok && upstream.stdout.length > 0,
  }
}

/**
 * Detect a git operation that is still in progress or a working tree that must
 * not be committed.
 *
 * `git pull --rebase --autostash` has a dangerous failure mode: when the stash
 * is re-applied on top of the rebased branch and conflicts, git exits 0 while
 * writing conflict markers into the working tree. A naive "add -A && commit &&
 * push" then commits `<<<<<<< Updated upstream` to the remote. Every caller
 * that is about to commit must run this first and abort on any finding.
 *
 * Returns `{ blocked, reasons[], unmerged[], rebaseInProgress, stashEntries }`.
 */
async function inspectHazards(repoPath) {
  const reasons = []
  const unmergedFiles = await git(repoPath, ['diff', '--name-only', '--diff-filter=U'])
  const unmerged = unmergedFiles.ok
    ? unmergedFiles.stdout.split('\n').map((line) => line.trim()).filter(Boolean)
    : []

  const rebaseMerge = await git(repoPath, ['rev-parse', '--git-path', 'rebase-merge'])
  const rebaseApply = await git(repoPath, ['rev-parse', '--git-path', 'rebase-apply'])
  // `--git-path` answers with a repository-relative path, so it must be
  // resolved against the repository and not against the Host's cwd.
  const rebaseInProgress =
    (await hasPath(repoPath, rebaseMerge)) || (await hasPath(repoPath, rebaseApply))

  const stashList = await git(repoPath, ['stash', 'list', '--format=%gd %gs'])
  const stashEntries = stashList.ok
    ? stashList.stdout.split('\n').map((line) => line.trim()).filter(Boolean)
    : []

  if (rebaseInProgress) {
    reasons.push('仓库停留在未完成的 rebase 中，必须先解决或中止（git rebase --abort）')
  }
  if (unmerged.length > 0) {
    reasons.push(`存在未合并的冲突文件 ${unmerged.length} 个：${unmerged.slice(0, 5).join(', ')}`)
  }
  if (stashEntries.some((entry) => /autostash/i.test(entry))) {
    reasons.push('存在未成功回填的 autostash（stash@{0}: autostash），工作区可能含冲突标记')
  }

  // Last line of defence: refuse to commit anything that already contains
  // conflict markers, however they got there.
  const markers = await findConflictMarkers(repoPath)
  if (markers.length > 0) {
    reasons.push(`文件含冲突标记（<<<<<<< / >>>>>>>）${markers.length} 个：${markers.slice(0, 5).join(', ')}`)
  }

  return { blocked: reasons.length > 0, reasons, unmerged, rebaseInProgress, stashEntries, markers }
}

/** Resolve a `git rev-parse --git-path` result and test whether it exists. */
async function hasPath(repoPath, result) {
  if (!result.ok || !result.stdout) return false
  try {
    await fs.access(path.resolve(repoPath, result.stdout))
    return true
  } catch {
    return false
  }
}

/** `YYYY-MM-DD HH:mm:ss` in local time, for commit messages. */
function formatLocalStamp(date) {
  const pad = (value) => String(value).padStart(2, '0')
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  )
}

/** Files in the working tree that contain unresolved conflict markers. */
async function findConflictMarkers(repoPath) {
  // `git grep` exits 1 when nothing matches, which is the healthy case.
  const found = await git(repoPath, ['grep', '-l', '-I', '-E', '^(<<<<<<< |>>>>>>> )', '--', '.'])
  if (!found.ok || !found.stdout) return []
  return found.stdout.split('\n').map((line) => line.trim()).filter(Boolean)
}

function json(res, statusCode, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 64 * 1024) throw new Error('request body too large')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return {}
  }
}

/**
 * Parse `https://github.com/owner/name(.git)` into its parts.
 *
 * Tolerates URLs that already carry credentials, including the malformed
 * `user:tok@user:tok@host` form produced when a token is injected twice: the
 * host is whatever follows the LAST `@`, so repeated credentials collapse
 * instead of being mistaken for a port.
 */
function parseRemote(url) {
  const trimmed = String(url ?? '').trim()
  const scheme = /^https?:\/\/(.+)$/.exec(trimmed)
  if (!scheme) return undefined
  const rest = scheme[1]
  const slash = rest.indexOf('/')
  if (slash < 0) return undefined
  let authority = rest.slice(0, slash)
  const pathPart = rest.slice(slash + 1)
  const at = authority.lastIndexOf('@')
  if (at >= 0) authority = authority.slice(at + 1)
  // Drop a trailing port so `host:443` compares equal to `host`.
  authority = authority.replace(/:\d+$/, '')
  const segments = pathPart.split('/').filter(Boolean)
  if (segments.length < 2) return undefined
  const owner = segments[0]
  const repo = segments[1].replace(/\.git$/, '')
  if (!authority || !owner || !repo) return undefined
  return { host: authority, owner, repo }
}

/** Build an authenticated remote URL without exposing the token to the UI. */
function authedRemote(url, token, username) {
  const parsed = parseRemote(url)
  if (!parsed || !token) return url
  const user = username || parsed.owner
  return `https://${encodeURIComponent(user)}:${encodeURIComponent(token)}@${parsed.host}/${parsed.owner}/${parsed.repo}.git`
}

/** Strip credentials from a remote URL, for display and logging. */
function stripCredentials(url) {
  const parsed = parseRemote(url)
  if (!parsed) return String(url ?? '')
  return `https://${parsed.host}/${parsed.owner}/${parsed.repo}.git`
}

/** Ask the hosting API whether the repository exists and is reachable. */
async function probeRepo(parsed, token, username, proxy) {
  if (!parsed) return { ok: false, reason: '仓库地址格式无法识别' }
  const { host, owner, repo } = parsed
  const apiBase = host.includes('github')
    ? `https://api.${host}`
    : host.includes('gitee')
      ? 'https://gitee.com/api/v5'
      : `https://${host}/api/v4`

  const headers = { accept: 'application/json', 'user-agent': 'dsh-skills-sync' }
  if (token) {
    if (host.includes('gitee')) headers.authorization = `token ${token}`
    else headers.authorization = `Bearer ${token}`
  }

  const url = host.includes('gitee')
    ? `${apiBase}/repos/${owner}/${repo}`
    : host.includes('github')
      ? `${apiBase}/repos/${owner}/${repo}`
      : `${apiBase}/projects/${encodeURIComponent(`${owner}/${repo}`)}`

  try {
    const response = await proxyFetch(url, { headers, proxy })
    if (response.status === 200) {
      const data = response.json() ?? {}
      return {
        ok: true,
        exists: true,
        private: Boolean(data.private ?? data.visibility === 'private'),
        defaultBranch: data.default_branch ?? data.default_branch ?? 'main',
        via: proxy ? proxy.url : 'direct',
      }
    }
    if (response.status === 404) return { ok: true, exists: false, via: proxy ? proxy.url : 'direct' }
    return { ok: false, reason: `HTTP ${response.status}`, status: response.status, via: proxy ? proxy.url : 'direct' }
  } catch (error) {
    return {
      ok: false,
      reason: proxyErrorMessage(error, proxy),
      via: proxy ? proxy.url : 'direct',
      proxyFailed: proxy !== undefined,
    }
  }
}

/** Create the repository on the hosting service. */
async function createRepo(parsed, token, isPrivate, description, proxy) {
  if (!parsed) return { ok: false, reason: '仓库地址格式无法识别' }
  const { host, owner, repo } = parsed

  if (host.includes('github')) {
    // The repository owner may be the authenticated user or an organisation.
    const me = await proxyFetch('https://api.github.com/user', {
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json' },
      proxy,
    })
    if (!me.ok) return { ok: false, reason: `无法读取账号信息（HTTP ${me.status}）` }
    const login = (me.json() ?? {}).login
    const endpoint = login === owner ? 'https://api.github.com/user/repos' : `https://api.github.com/orgs/${owner}/repos`
    const response = await proxyFetch(endpoint, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name: repo, private: isPrivate, description }),
      proxy,
    })
    if (!response.ok) {
      return { ok: false, reason: `HTTP ${response.status}: ${response.text.slice(0, 300)}` }
    }
    const data = response.json() ?? {}
    return { ok: true, url: data.html_url }
  }

  if (host.includes('gitee')) {
    const response = await proxyFetch('https://gitee.com/api/v5/user/repos', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        access_token: token,
        name: repo,
        private: isPrivate,
        description,
        auto_init: false,
      }),
      proxy,
    })
    if (!response.ok) {
      return { ok: false, reason: `HTTP ${response.status}: ${response.text.slice(0, 300)}` }
    }
    const data = response.json() ?? {}
    return { ok: true, url: data.html_url }
  }

  return { ok: false, reason: `暂不支持自动创建 ${host} 上的仓库` }
}

/** Turn a network error into a hint the user can act on. */
function proxyErrorMessage(error, proxy) {
  const raw = error instanceof Error ? error.message : String(error)
  const code = error?.cause?.code ?? error?.code ?? ''
  const detail = code ? `${code}: ${raw}` : raw
  if (!proxy) {
    return `${detail}（未使用代理。如果访问 GitHub 需要代理，请在设置中配置代理地址。）`
  }
  return `${detail}（已通过代理 ${proxy.url}）`
}

export function apply(ctx, rawConfig) {
  // `cfg` is reassigned after the Settings page saves, so every closure below
  // sees the new values without a restart.
  let cfg = normalizeConfig(rawConfig)
  const base = cfg.routePrefix.replace(/\/+$/, '')
  const disposers = []
  const proxyResolver = createProxyResolver(() => cfg, ctx.logger)

  /** Proxy flags for git; resolved once per operation. */
  async function gitProxy() {
    const resolved = await proxyResolver.resolve()
    return gitProxyConfig(resolved.proxy)
  }

  /** The proxy object for HTTP calls, or `undefined` for a direct connection. */
  async function httpProxy() {
    const resolved = await proxyResolver.resolve()
    return resolved.proxy ?? undefined
  }

  /** `git` with the configured proxy flags already applied. */
  async function runGit(repoPath, args, extraEnv) {
    return git(repoPath, args, extraEnv, await gitProxy())
  }

  // ── auto-sync task ──────────────────────────────────────────────────────

  let lastSyncTime = null
  let nextSyncTime = Date.now() + (cfg.syncInterval * 1000)
  let syncTaskId = null

  /**
   * Serialise every git-mutating operation (auto sync, pull, push, one-click
   * sync). Without this the timer can fire while the user presses the button,
   * and both sides then race for `.git/index.lock` — one of them dies with
   * "Unable to create ... index.lock" at a random point.
   */
  let gitChain = Promise.resolve()
  let gitBusy = null
  let gitWaiting = 0

  /**
   * Run `task` while holding the single git mutex.
   *
   * Callers queue rather than fail: the startup sync fires without being
   * awaited, so a reject-style lock would turn the user's very first click into
   * a spurious "another operation is running" error. Serialising instead means
   * the click simply waits for the startup pass to finish.
   *
   * A timeout still exists so a wedged git process cannot block the button
   * forever.
   */
  async function withGitLock(label, task, { timeoutMs = 120000 } = {}) {
    gitWaiting += 1
    const queued = gitChain.then(async () => {
      gitBusy = label
      try {
        return await task()
      } finally {
        gitBusy = null
      }
    })
    // Keep the chain alive even when a task rejects, otherwise one failure
    // would poison every later acquisition.
    gitChain = queued.then(() => {}, () => {})
    let timer
    try {
      const guard = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('lock-timeout')), timeoutMs)
        timer.unref?.()
      })
      return await Promise.race([queued, guard])
    } catch (error) {
      if (error instanceof Error && error.message === 'lock-timeout') {
        return { ok: false, busy: true, reason: `另一个 git 操作（${gitBusy ?? '未知'}）等待超时，请稍后重试` }
      }
      throw error
    } finally {
      clearTimeout(timer)
      gitWaiting -= 1
    }
  }

  /** Current lock state, for the UI. */
  function gitLockState() {
    return { busy: gitBusy !== null, holder: gitBusy, waiting: gitWaiting }
  }

  /** Perform a single sync cycle: fetch + pull if needed */
  async function performSync(reason = 'auto') {
    return withGitLock('auto-sync', () => performSyncInner(reason));
  }

  async function performSyncInner(reason = 'auto') {
    try {
      // Everything that can throw belongs inside the try, including the helper
      // lookup: this function is called without await, so a synchronous throw
      // would become a rejected promise nobody handles.
      const path = repoPath()
      const token = await readToken()

      ctx.logger.info(`skills-sync: starting ${reason} sync at ${new Date().toISOString()}`)
      const proxyState = await proxyResolver.resolve()
      ctx.logger.info(
        `skills-sync: network ${proxyState.disabled ? 'direct (proxy disabled)' : (proxyState.proxy?.url ?? 'direct')} · source=${proxyState.source}`,
      )

      // Make sure the repository exists (creates the directory and initialises
      // git when this is a fresh machine). Without this the first `git fetch`
      // fails with "not a git repository" on every new install.
      if (cfg.remoteUrl) {
        const ensured = await ensureRepo(path, cfg, token)
        if (!ensured.ok) {
          ctx.logger.warn(`skills-sync: repository bootstrap failed: ${JSON.stringify(ensured.steps)}`)
          return { ok: false, reason: 'bootstrap', steps: ensured.steps }
        }
      } else {
        // No remote configured yet: still make sure the directory exists so the
        // agent's archive discipline points at a real path.
        try {
          await fs.mkdir(path, { recursive: true })
        } catch {
          /* a pre-existing directory is fine */
        }
      }

      // Heal a malformed remote URL. A previous version re-injected the token on
      // every sync, producing `user:tok@user:tok@host`, which git parses as a
      // port and rejects. Rewrite it from the configured remote whenever the
      // stored URL disagrees with what we would build now.
      if (cfg.remoteUrl) {
        const currentUrl = await runGit(path, ['remote', 'get-url', 'origin'])
        const intended = token ? authedRemote(cfg.remoteUrl, token, cfg.username) : cfg.remoteUrl
        if (currentUrl.ok && currentUrl.stdout && currentUrl.stdout !== intended) {
          const atCount = (currentUrl.stdout.match(/@/g) ?? []).length
          if (atCount > 1 || parseRemote(currentUrl.stdout)?.host !== parseRemote(intended)?.host) {
            const fixed = await runGit(path, ['remote', 'set-url', 'origin', intended])
            ctx.logger.warn(
              `skills-sync: healed malformed remote URL (${atCount} '@') -> ${stripCredentials(intended)}${fixed.ok ? '' : ` (set-url failed: ${fixed.stderr})`}`,
            )
          }
        }
      }

      // Fetch latest from all remotes
      const fetch = await runGit(path, ['fetch', '--all', '--prune'])
      if (!fetch.ok) {
        ctx.logger.warn(`skills-sync: fetch failed: ${fetch.stderr}`)
        return { ok: false, reason: 'fetch', ...fetch }
      }

      // Check if we need to pull (only if upstream exists and differs)
      const upstream = await runGit(path, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])
      if (upstream.ok && upstream.stdout.length > 0) {
        const diff = await runGit(path, ['rev-list', '--left-right', '--count', '@{u}...HEAD'])
        if (diff.ok && diff.stdout) {
          const [behind] = diff.stdout.split(/\s+/).map(Number.parseInt)

          // Only pull if there are behind commits (remote has new changes).
          // Never use --autostash here: a stash-pop conflict makes git exit 0
          // while writing conflict markers into the tree, which a later
          // add -A && commit would happily publish.
          if (behind > 0) {
            const dirty = await runGit(path, ['status', '--porcelain'])
            const hasLocal = dirty.ok && dirty.stdout.trim().length > 0
            if (hasLocal) {
              const stash = await runGit(path, ['stash', 'push', '-u', '-m', 'skills-sync: auto autostash'])
              if (!stash.ok) {
                ctx.logger.warn(`skills-sync: stash failed: ${stash.stderr}`)
                return { ok: false, reason: 'stash', ...stash }
              }
            }
            const rebase = await runGit(path, ['rebase', `origin/${cfg.branch}`])
            if (!rebase.ok) {
              const hazards = await inspectHazards(path)
              ctx.logger.warn(`skills-sync: rebase failed: ${rebase.stderr}`)
              return { ok: false, reason: 'rebase', conflict: hazards.blocked, ...rebase }
            }
            if (hasLocal) {
              const pop = await runGit(path, ['stash', 'pop'])
              if (!pop.ok) {
                const hazards = await inspectHazards(path)
                ctx.logger.warn(`skills-sync: stash pop conflict: ${hazards.reasons.join('; ')}`)
                return { ok: false, reason: 'stash-pop', conflict: true, reasons: hazards.reasons }
              }
            }
          }
        }
      }

      await distributeGlobalRulesAfterPull(path, rulesHome(path), Boolean(cfg.userHome), ctx.logger)

      lastSyncTime = Date.now()
      nextSyncTime = Date.now() + (cfg.syncInterval * 1000)

      ctx.logger.info(`skills-sync: ${reason} sync completed successfully`)
      return { ok: true, reason, lastSyncTime, nextSyncTime }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      ctx.logger.error(`skills-sync: ${reason} sync error: ${message}`)
      return { ok: false, reason, message }
    }
  }

  /** Start (or restart) the periodic sync task */
  function startSyncTask({ immediate = true } = {}) {
    if (syncTaskId) clearInterval(syncTaskId)

    syncTaskId = setInterval(() => {
      if (!cfg.autoSync) {
        nextSyncTime = Date.now() + (cfg.syncInterval * 1000)
        return
      }
      // Never leave the promise unhandled: an unhandled rejection terminates
      // the Host process.
      void performSync('scheduled').catch((error) => {
        ctx.logger.warn(`skills-sync: scheduled sync rejected: ${error instanceof Error ? error.message : String(error)}`)
      })
    }, cfg.syncInterval * 1000)

    // Do not keep the process alive just for this timer.
    syncTaskId.unref?.()

    if (!immediate) return

    void performSync('startup').catch((error) => {
      ctx.logger.warn(`skills-sync: startup sync rejected: ${error instanceof Error ? error.message : String(error)}`)
    })
  }
  
  /** Stop the periodic sync task */
  function stopSyncTask() {
    if (syncTaskId) {
      clearInterval(syncTaskId)
      syncTaskId = null
    }
  }
  
  // Stop sync task when plugin deactivates. The task itself is started further
  // down, after the helpers it calls have been initialized.
  disposers.push(stopSyncTask)

  /**
   * The effective repository path: the configured one, or the DSH agents home
   * skills directory when the user left it empty.
   */
  const repoPath = () => {
    if (cfg.repoPath) return cfg.repoPath
    const baseHome = cfg.userHome || os.homedir()
    const agentsHome = (!cfg.userHome && process.env.DSH_AGENTS_HOME) || path.join(baseHome, '.agents')
    return path.join(agentsHome, 'skills')
  }

  const rulesHome = (effectiveRepo = repoPath()) => resolveGlobalRulesHome(cfg, effectiveRepo)
  const currentState = (effectiveRepo = repoPath()) =>
    readState(effectiveRepo, cfg.branch, {
      homeDir: rulesHome(effectiveRepo),
      customUserHome: Boolean(cfg.userHome),
    })

  /**
   * Ensure a git repository exists at `path`:
   * - Create directory if missing
   * - If not a git repo: init + add remote + fetch origin/<branch>
   * Returns { ok, steps[] }.
   */
  async function ensureRepo(path, cfg, token) {
    const steps = []
    // 1. create directory if missing
    try {
      await fs.mkdir(path, { recursive: true })
      steps.push({ step: 'mkdir', ok: true, created: true })
    } catch (err) {
      // mkdir failure is non-fatal; continue to see if repo already exists
      steps.push({ step: 'mkdir', ok: false, error: err.message })
    }
    // 2. check if it's a git repo
    const hasGit = await runGit(path, ['rev-parse', '--git-dir'])
    if (hasGit.ok) {
      // Already a repo. Only touch the remote when it is missing or when a
      // token must be injected: rewriting an identical URL on every sync just
      // churns `.git/config` and produces noise in the diff.
      const currentUrl = await runGit(path, ['remote', 'get-url', 'origin'])
      const authed = token ? authedRemote(cfg.remoteUrl, token, cfg.username) : cfg.remoteUrl
      const missing = !currentUrl.ok
      const needsToken = Boolean(token) && !currentUrl.stdout.includes('@')
      if (missing || needsToken) {
        const setUrl = missing
          ? await runGit(path, ['remote', 'add', 'origin', authed])
          : await runGit(path, ['remote', 'set-url', 'origin', authed])
        steps.push({ step: missing ? 'remote-add' : 'remote-set', ...setUrl })
      }
      return { ok: true, steps, created: false }
    }
    // 3. not a repo: initialize
    const init = await runGit(path, ['init', '--initial-branch', cfg.branch])
    steps.push({ step: 'init', ...init })
    if (!init.ok) {
      return { ok: false, steps }
    }
    // 4. add remote
    const url = token ? authedRemote(cfg.remoteUrl, token, cfg.username) : cfg.remoteUrl
    const remoteAdd = await runGit(path, ['remote', 'add', 'origin', url])
    steps.push({ step: 'remote-add', ...remoteAdd })
    if (!remoteAdd.ok) {
      return { ok: false, steps }
    }
    // 5. fetch remote branch
    const fetch = await runGit(path, ['fetch', 'origin', '--prune'])
    steps.push({ step: 'fetch', ...fetch })
    if (!fetch.ok) {
      return { ok: false, steps }
    }
    // 6. point the local branch at the remote one when it exists. A brand-new
    // empty remote has no commit yet: keep the fresh local branch and let the
    // caller push the first commit instead of failing here.
    const remoteRef = await runGit(path, ['rev-parse', '--verify', '--quiet', `origin/${cfg.branch}`])
    if (!remoteRef.ok || !remoteRef.stdout) {
      steps.push({ step: 'checkout', ok: true, skipped: '远端分支尚不存在' })
      return { ok: true, steps, created: true, empty: true }
    }
    const checkout = await runGit(path, ['checkout', '-B', cfg.branch, `origin/${cfg.branch}`])
    steps.push({ step: 'checkout', ...checkout })
    return { ok: checkout.ok, steps, created: true }
  }

  /** Read the token from the credential store; never from configuration. */
  const readToken = async () => {
    const credentials = ctx.get('credentials')
    if (credentials === undefined) return ''
    try {
      const record = await credentials.readRecord(CREDENTIAL_KEY)
      const payload = record?.payload
      if (payload && typeof payload.token === 'string') return payload.token
    } catch {
      /* treat an unreadable record as absent */
    }
    return ''
  }

  // ── start the periodic sync task ─────────────────────────────────────────
  // Placement matters: `performSync` reads `repoPath` and `readToken`, which are
  // `const` initializers above. Calling this before they are initialized throws
  // a TDZ ReferenceError inside an async function, which escapes as an unhandled
  // rejection and terminates the Host process on startup.
  startSyncTask()

  // ── floating-button RPCs ─────────────────────────────────────────────────

  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: `${base}/state`,
    async handler(req, res) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { allow: 'GET, HEAD' })
        res.end()
        return
      }
      const state = await currentState()
      const resolved = await proxyResolver.resolve()
      json(res, 200, {
        ok: true,
        state: {
          ...state,
          // Auto-sync status
          autoSyncEnabled: cfg.autoSync,
          syncIntervalSeconds: cfg.syncInterval,
          lastSyncTime: lastSyncTime ? new Date(lastSyncTime).toISOString() : null,
          nextSyncTime: cfg.autoSync ? new Date(nextSyncTime).toISOString() : null,
          lastSyncAgo: lastSyncTime ? Math.floor((Date.now() - lastSyncTime) / 1000) : null,
          nextSyncIn: cfg.autoSync ? Math.max(0, Math.floor((nextSyncTime - Date.now()) / 1000)) : null,
          // Network proxy actually in force for this process.
          proxy: {
            mode: cfg.proxyMode,
            effective: resolved.proxy === null ? null : (resolved.proxy?.url ?? null),
            source: resolved.source,
            disabled: resolved.disabled,
          },
        },
      })
    },
  }))

  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: `${base}/proxy`,
    async handler(req, res) {
      if (req.method === 'GET' || req.method === 'HEAD') {
        const resolved = await proxyResolver.resolve()
        json(res, 200, {
          ok: true,
          proxy: {
            mode: cfg.proxyMode,
            url: cfg.proxyUrl,
            // Never echo proxy credentials.
            effective: resolved.proxy === null ? null : (resolved.proxy?.url ?? null),
            source: resolved.source,
            disabled: resolved.disabled,
            tunnelable: resolved.proxy ? resolved.proxy.tunnelable !== false : null,
            env: proxyFromEnv()?.url ?? null,
          },
        })
        return
      }

      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'GET, HEAD, POST' })
        res.end()
        return
      }

      const body = await readBody(req)
      const mode = ['off', 'custom', 'auto', 'inherit'].includes(body.mode) ? body.mode : cfg.proxyMode
      const url = typeof body.url === 'string' ? body.url.trim() : cfg.proxyUrl

      if (mode === 'custom') {
        const parsed = parseProxyUrl(url)
        if (!parsed) {
          json(res, 200, {
            ok: false,
            reason: '代理地址无法识别。可填 http://127.0.0.1:7890、127.0.0.1:7890 或端口号 7890。',
          })
          return
        }
      }

      const entry = ctx.fiber?.entry
      const editor = ctx.get('configEditor')
      if (entry === undefined || editor === undefined) {
        json(res, 500, { ok: false, reason: '当前 profile 不支持保存配置' })
        return
      }

      const next = { proxyMode: mode, proxyUrl: url }
      try {
        await editor.edit(entry, (currentValue) => ({ ...currentValue, ...next }))
      } catch (error) {
        json(res, 500, { ok: false, reason: error instanceof Error ? error.message : String(error) })
        return
      }

      cfg = normalizeConfig({ ...cfg, ...next })
      proxyResolver.invalidate()
      const resolved = await proxyResolver.resolve()
      json(res, 200, {
        ok: true,
        proxy: {
          mode: cfg.proxyMode,
          url: cfg.proxyUrl,
          effective: resolved.proxy === null ? null : (resolved.proxy?.url ?? null),
          source: resolved.source,
          disabled: resolved.disabled,
        },
      })
    },
  }))

  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: `${base}/proxy/test`,
    async handler(req, res) {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' })
        res.end()
        return
      }
      const body = await readBody(req)
      const mode = ['off', 'custom', 'auto', 'inherit'].includes(body.mode) ? body.mode : cfg.proxyMode
      const raw = typeof body.url === 'string' ? body.url.trim() : cfg.proxyUrl

      // `off` → assert the direct connection works, so a user who disables the
      // proxy learns immediately whether GitHub is reachable without it.
      if (mode === 'off') {
        const direct = await proxyFetch('https://api.github.com/rate_limit', { proxy: null, timeoutMs: 8000 })
          .then((response) => ({ ok: response.ok, status: response.status }))
          .catch((error) => ({ ok: false, reason: proxyErrorMessage(error, null) }))
        json(res, 200, { ok: direct.ok, direct, url: null, mode })
        return
      }

      let target
      if (mode === 'inherit') {
        target = proxyFromEnv()
        if (!target) {
          json(res, 200, { ok: false, mode, reason: '环境中没有代理变量（HTTPS_PROXY / ALL_PROXY）', env: null })
          return
        }
      } else if (mode === 'auto') {
        target = proxyFromEnv() ?? (await detectProxy())
        if (!target) {
          json(res, 200, { ok: false, mode, reason: '未探测到可用的本地代理端口', detected: [] })
          return
        }
      } else {
        target = parseProxyUrl(raw)
        if (!target) {
          json(res, 200, { ok: false, mode, reason: '代理地址无法识别' })
          return
        }
      }

      const result = await testProxy(target)
      json(res, 200, { ...result, mode, proxy: target.url })
    },
  }))

  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: `${base}/pull`,
    async handler(req, res) {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' })
        res.end()
        return
      }
      await readBody(req)
      return withGitLock('pull', async () => {
      const path = repoPath()
      const token = await readToken()

      // Bootstrap the repository when it is missing or not yet a git repo.
      // A fresh machine has no ~/.agents/skills at all, so without this the
      // first pull fails with "fatal: not a git repository".
      if (cfg.remoteUrl) {
        const ensured = await ensureRepo(path, cfg, token)
        if (!ensured.ok) {
          json(res, 500, { ok: false, step: 'bootstrap', steps: ensured.steps, state: await currentState(path) })
          return
        }
      } else {
        try {
          await fs.mkdir(path, { recursive: true })
        } catch {
          /* ignore */
        }
        json(res, 400, { ok: false, step: 'config', reason: '尚未配置远程仓库地址', state: await currentState(path) })
        return
      }

      // Inject the token only when the stored URL has none. Re-injecting it on
      // every pull is what produced the malformed `user:tok@user:tok@host` form
      // that git rejects as a bad port.
      if (token) {
        const url = await runGit(path, ['remote', 'get-url', 'origin'])
        const stored = url.ok ? url.stdout : ''
        if (stored && !stored.includes('@')) {
          const healed = await runGit(path, ['remote', 'set-url', 'origin', authedRemote(cfg.remoteUrl, token, cfg.username)])
          if (!healed.ok) {
            json(res, 500, { ok: false, step: 'remote', ...healed, state: await currentState(path) })
            return
          }
        }
      }

      const fetch = await runGit(path, ['fetch', '--all', '--prune'])
      if (!fetch.ok) {
        json(res, 500, { ok: false, step: 'fetch', ...fetch, state: await currentState(path) })
        return
      }

      // `git pull` needs an upstream; a repository bootstrapped from an empty
      // remote has none yet, and a repo with local-only commits may not either.
      // Fall back to an explicit reset onto the remote branch in that case.
      const upstream = await runGit(path, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])
      if (!upstream.ok || !upstream.stdout) {
        const remoteRef = await runGit(path, ['rev-parse', '--verify', '--quiet', `origin/${cfg.branch}`])
        if (!remoteRef.ok) {
          json(res, 200, {
            ok: true,
            step: 'pull',
            message: '远端仓库还没有提交，无需拉取',
            state: await currentState(path),
          })
          return
        }
        const set = await runGit(path, ['branch', '--set-upstream-to', `origin/${cfg.branch}`, cfg.branch])
        if (!set.ok) {
          json(res, 500, { ok: false, step: 'upstream', ...set, state: await currentState(path) })
          return
        }
      }

      const pull = await runGit(path, ['pull', '--rebase', '--autostash'])
      if (!pull.ok) {
        const hazards = await inspectHazards(path)
        if (hazards.blocked) {
          json(res, 409, {
            ok: false,
            step: 'pull',
            blocked: true,
            conflict: true,
            reasons: hazards.reasons,
            unmerged: hazards.unmerged,
            ...pull,
            state: await currentState(path),
          })
          return
        }
      }
      if (pull.ok) {
        await distributeGlobalRulesAfterPull(path, rulesHome(path), Boolean(cfg.userHome), ctx.logger)
      }
      json(res, pull.ok ? 200 : 500, { ok: pull.ok, step: 'pull', ...pull, state: await currentState(path) })
      })
    },
  }))

  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: `${base}/push`,
    async handler(req, res) {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' })
        res.end()
        return
      }
      await readBody(req)
      return withGitLock('push', async () => {
      const path = repoPath()
      const token = await readToken()

      // Bootstrap the repository when it is missing or not yet a git repo.
      if (cfg.remoteUrl) {
        const ensured = await ensureRepo(path, cfg, token)
        if (!ensured.ok) {
          json(res, 500, { ok: false, step: 'bootstrap', steps: ensured.steps, state: await currentState(path) })
          return
        }
      } else {
        try {
          await fs.mkdir(path, { recursive: true })
        } catch {
          /* ignore */
        }
        json(res, 400, { ok: false, step: 'config', reason: '尚未配置远程仓库地址', state: await currentState(path) })
        return
      }

      // Committing a half-resolved rebase would publish conflict markers.
      const hazards = await inspectHazards(path)
      if (hazards.blocked) {
        json(res, 409, {
          ok: false,
          step: 'guard',
          blocked: true,
          conflict: true,
          reasons: hazards.reasons,
          unmerged: hazards.unmerged,
          markers: hazards.markers,
          state: await currentState(path),
        })
        return
      }

      await reconcileGlobalRulesBeforeCommit(path, rulesHome(path), Boolean(cfg.userHome), ctx.logger)

      const add = await runGit(path, ['add', '-A'])
      if (!add.ok) {
        json(res, 500, { ok: false, step: 'add', ...add, state: await currentState(path) })
        return
      }

      const status = await runGit(path, ['status', '--porcelain'])
      const dirty = status.ok ? status.stdout.trim() : ''
      let committed = false
      if (dirty.length > 0) {
        const stamp = formatLocalStamp(new Date())
        const commit = await runGit(path, ['commit', '-m', `chore: sync skills ${stamp}`])
        if (!commit.ok) {
          json(res, 500, { ok: false, step: 'commit', ...commit, state: await currentState(path) })
          return
        }
        committed = true
      }

      let push
      if (token && cfg.remoteUrl) {
        push = await runGit(path, ['push', authedRemote(cfg.remoteUrl, token, cfg.username), `HEAD:${cfg.branch}`])
      } else {
        push = await runGit(path, ['push'])
      }
      json(res, push.ok ? 200 : 500, {
        ok: push.ok,
        step: 'push',
        committed,
        ...push,
        state: await currentState(path),
      })
      })
    },
  }))

  // ── one-click sync: pull, then commit, then push ─────────────────────────
  //
  // This is the "no dialog" button: it runs the whole cycle in one request and
  // reports a single verdict. The pipeline aborts at the first hazard instead
  // of pushing through it — see inspectHazards() for why that matters.

  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: `${base}/sync`,
    async handler(req, res) {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' })
        res.end()
        return
      }
      const body = await readBody(req)

      const result = await withGitLock('sync', async () => {
        const path = repoPath()
        const token = await readToken()
        const steps = []

        if (!cfg.remoteUrl) {
          try {
            await fs.mkdir(path, { recursive: true })
          } catch {
            /* ignore */
          }
          return { status: 400, payload: { ok: false, step: 'config', reason: '尚未配置远程仓库地址' } }
        }

        const ensured = await ensureRepo(path, cfg, token)
        steps.push({ step: 'ensure', ok: ensured.ok })
        if (!ensured.ok) {
          return { status: 500, payload: { ok: false, step: 'bootstrap', steps: ensured.steps } }
        }

        // A repository left mid-rebase by an earlier crash blocks everything.
        const before = await inspectHazards(path)
        if (before.rebaseInProgress || before.unmerged.length > 0) {
          return {
            status: 409,
            payload: {
              ok: false,
              step: 'preflight',
              blocked: true,
              conflict: true,
              reasons: before.reasons,
              unmerged: before.unmerged,
              rebaseInProgress: before.rebaseInProgress,
            },
          }
        }

        const fetch = await runGit(path, ['fetch', '--all', '--prune'])
        steps.push({ step: 'fetch', ok: fetch.ok })
        if (!fetch.ok) {
          return { status: 500, payload: { ok: false, step: 'fetch', ...fetch } }
        }

        await reconcileGlobalRulesBeforeCommit(path, rulesHome(path), Boolean(cfg.userHome), ctx.logger)

        // Pull with an explicit stash instead of --autostash: a stash-pop
        // conflict must be visible as its own step, not hidden inside a pull
        // that still exits 0.
        const status = await runGit(path, ['status', '--porcelain'])
        const dirtyBefore = status.ok ? status.stdout.trim() : ''
        let stashed = false
        if (dirtyBefore.length > 0) {
          const stash = await runGit(path, ['stash', 'push', '-u', '-m', 'skills-sync: pre-pull autostash'])
          steps.push({ step: 'stash', ok: stash.ok })
          if (!stash.ok) {
            return { status: 500, payload: { ok: false, step: 'stash', ...stash } }
          }
          stashed = true
        }

        const upstream = await runGit(path, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])
        if (!upstream.ok || !upstream.stdout) {
          const remoteRef = await runGit(path, ['rev-parse', '--verify', '--quiet', `origin/${cfg.branch}`])
          if (remoteRef.ok) {
            await runGit(path, ['branch', '--set-upstream-to', `origin/${cfg.branch}`, cfg.branch])
          }
        }

        const rebase = await runGit(path, ['rebase', `origin/${cfg.branch}`])
        steps.push({ step: 'rebase', ok: rebase.ok })
        if (!rebase.ok) {
          const hazards = await inspectHazards(path)
          return {
            status: 409,
            payload: {
              ok: false,
              step: 'rebase',
              blocked: true,
              conflict: true,
              reasons: hazards.reasons,
              unmerged: hazards.unmerged,
              rebaseInProgress: hazards.rebaseInProgress,
              ...rebase,
            },
          }
        }

        if (stashed) {
          const pop = await runGit(path, ['stash', 'pop'])
          steps.push({ step: 'stash-pop', ok: pop.ok })
          if (!pop.ok) {
            const hazards = await inspectHazards(path)
            return {
              status: 409,
              payload: {
                ok: false,
                step: 'stash-pop',
                blocked: true,
                conflict: true,
                reasons: hazards.reasons.length > 0 ? hazards.reasons : ['本地改动与远端改动冲突，stash 回填失败'],
                unmerged: hazards.unmerged,
                markers: hazards.markers,
                ...pop,
              },
            }
          }
        }

        // Everything that follows commits, so re-check the hazards now.
        const hazards = await inspectHazards(path)
        if (hazards.blocked) {
          return {
            status: 409,
            payload: {
              ok: false,
              step: 'guard',
              blocked: true,
              conflict: true,
              reasons: hazards.reasons,
              unmerged: hazards.unmerged,
              markers: hazards.markers,
            },
          }
        }

        await distributeGlobalRulesAfterPull(path, rulesHome(path), Boolean(cfg.userHome), ctx.logger)

        const add = await runGit(path, ['add', '-A'])
        steps.push({ step: 'add', ok: add.ok })
        if (!add.ok) {
          return { status: 500, payload: { ok: false, step: 'add', ...add } }
        }

        const staged = await runGit(path, ['diff', '--cached', '--quiet'])
        let committed = false
        if (!staged.ok) {
          const stamp = formatLocalStamp(new Date())
          const commit = await runGit(path, ['commit', '-m', `chore: sync skills ${stamp}`])
          steps.push({ step: 'commit', ok: commit.ok })
          if (!commit.ok) {
            return { status: 500, payload: { ok: false, step: 'commit', ...commit } }
          }
          committed = true
        }

        const ahead = await runGit(path, ['rev-list', '--count', `origin/${cfg.branch}..HEAD`])
        const aheadCount = ahead.ok ? Number.parseInt(ahead.stdout, 10) || 0 : 0

        let pushed = false
        if (aheadCount > 0) {
          const target = token
            ? authedRemote(cfg.remoteUrl, token, cfg.username)
            : 'origin'
          const push = await runGit(path, ['push', target, `HEAD:${cfg.branch}`])
          steps.push({ step: 'push', ok: push.ok })
          if (!push.ok) {
            return { status: 500, payload: { ok: false, step: 'push', committed, ...push } }
          }
          pushed = true
        } else {
          steps.push({ step: 'push', ok: true, skipped: '没有待推送的提交' })
        }

        lastSyncTime = Date.now()
        nextSyncTime = Date.now() + (cfg.syncInterval * 1000)
        return {
          status: 200,
          payload: {
            ok: true,
            step: 'done',
            committed,
            pushed,
            pulled: stashed || aheadCount === 0,
            steps,
            state: await currentState(path),
          },
        }
      })

      if (result.busy) {
        json(res, 429, {
          ok: false,
          busy: true,
          reason: result.reason,
          state: await currentState(),
        })
        return
      }

      json(res, result.status ?? 500, {
        ...result.payload,
        state: result.payload?.state ?? (await currentState()),
      })
    },
  }))

  // ── conflict recovery ────────────────────────────────────────────────────
  //
  // When the one-click sync stops on a conflict, the user needs a way out that
  // does not require a terminal. `action: 'abort'` throws away the local side
  // and returns to the remote state; `action: 'continue'` accepts the files the
  // user (or the agent) already fixed and finishes the rebase.

  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: `${base}/resolve`,
    async handler(req, res) {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' })
        res.end()
        return
      }
      const body = await readBody(req)
      const action = body.action === 'continue' ? 'continue' : 'abort'

      const result = await withGitLock('resolve', async () => {
        const path = repoPath()
        const steps = []
        const hazards = await inspectHazards(path)

        if (action === 'abort') {
          if (hazards.rebaseInProgress) {
            const abort = await runGit(path, ['rebase', '--abort'])
            steps.push({ step: 'rebase-abort', ok: abort.ok })
            if (!abort.ok) return { status: 500, payload: { ok: false, step: 'rebase-abort', ...abort } }
          }
          // Drop an autostash that was never applied back, so the next sync
          // does not trip over it again. Do this before the reset: once the
          // tree is clean the stash entry is the only thing still holding the
          // local edits we are deliberately discarding.
          const autostash = hazards.stashEntries.filter((entry) => /autostash/i.test(entry))
          if (autostash.length > 0) {
            const drop = await runGit(path, ['stash', 'drop'])
            steps.push({ step: 'stash-drop', ok: drop.ok })
          }
          // `checkout -- .` refuses to run while the index holds unmerged
          // entries ("error: path ... is unmerged"), so a stash-pop conflict
          // would survive the abort. Reset is the only thing that clears them.
          const reset = await runGit(path, ['reset', '--hard', 'HEAD'])
          steps.push({ step: 'reset', ok: reset.ok })
          if (!reset.ok) return { status: 500, payload: { ok: false, step: 'reset', ...reset } }
          const clean = await runGit(path, ['clean', '-fd'])
          steps.push({ step: 'clean', ok: clean.ok })
          return {
            status: 200,
            payload: { ok: true, action, steps, state: await readState(path, cfg.branch) },
          }
        }

        // continue: the conflict markers must be gone and the index staged.
        const remaining = await findConflictMarkers(path)
        if (remaining.length > 0) {
          return {
            status: 409,
            payload: {
              ok: false,
              action,
              blocked: true,
              conflict: true,
              reasons: [`仍有文件含冲突标记：${remaining.slice(0, 5).join(', ')}`],
              markers: remaining,
            },
          }
        }
        const add = await runGit(path, ['add', '-A'])
        steps.push({ step: 'add', ok: add.ok })
        if (!add.ok) return { status: 500, payload: { ok: false, step: 'add', ...add } }

        const cont = await runGit(path, ['rebase', '--continue'], { GIT_EDITOR: 'true' })
        steps.push({ step: 'rebase-continue', ok: cont.ok })
        if (!cont.ok) {
          return { status: 409, payload: { ok: false, action, blocked: true, conflict: true, steps, ...cont } }
        }
        return {
          status: 200,
          payload: { ok: true, action, steps, state: await readState(path, cfg.branch) },
        }
      })

      if (result.busy) {
        json(res, 429, { ok: false, busy: true, reason: result.reason })
        return
      }
      json(res, result.status, result.payload)
    },
  }))

  // ── settings page RPCs ───────────────────────────────────────────────────

  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: `${base}/config`,
    async handler(req, res) {
      if (req.method === 'GET' || req.method === 'HEAD') {
        const credentials = ctx.get('credentials')
        let tokenConfigured = false
        if (credentials !== undefined) {
          try {
            const described = await credentials.describeRecord(CREDENTIAL_KEY)
            tokenConfigured = Boolean(described?.configured)
          } catch {
            /* absent */
          }
        }
        const entry = ctx.fiber?.entry
        const current = entry?.options?.config ?? {}
        json(res, 200, {
          ok: true,
          config: { ...normalizeConfig(current), tokenConfigured },
          defaults: {
            repoPath: repoPath(),
          },
        })
        return
      }

      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'GET, HEAD, POST' })
        res.end()
        return
      }

      const body = await readBody(req)
      const entry = ctx.fiber?.entry
      const editor = ctx.get('configEditor')
      if (entry === undefined || editor === undefined) {
        json(res, 500, { ok: false, reason: '当前 profile 不支持保存配置' })
        return
      }

      const next = {
        repoPath: typeof body.repoPath === 'string' ? body.repoPath : cfg.repoPath,
        remoteUrl: typeof body.remoteUrl === 'string' ? body.remoteUrl : cfg.remoteUrl,
        branch: typeof body.branch === 'string' && body.branch ? body.branch : cfg.branch,
        provider: typeof body.provider === 'string' ? body.provider : cfg.provider,
        username: typeof body.username === 'string' ? body.username : cfg.username,
        private: typeof body.private === 'boolean' ? body.private : cfg.private,
        autoCreateRepo: typeof body.autoCreateRepo === 'boolean' ? body.autoCreateRepo : cfg.autoCreateRepo,
        discipline: typeof body.discipline === 'boolean' ? body.discipline : cfg.discipline,
        autoSync: typeof body.autoSync === 'boolean' ? body.autoSync : cfg.autoSync,
        syncInterval: typeof body.syncInterval === 'number' && body.syncInterval >= 60 
          ? body.syncInterval 
          : cfg.syncInterval,
        proxyMode: ['off', 'custom', 'auto', 'inherit'].includes(body.proxyMode) ? body.proxyMode : cfg.proxyMode,
        proxyUrl: typeof body.proxyUrl === 'string' ? body.proxyUrl : cfg.proxyUrl,
      }

      // The token goes to the credential store, never into configuration.
      if (typeof body.token === 'string' && body.token.length > 0) {
        const credentials = ctx.get('credentials')
        if (credentials === undefined) {
          json(res, 500, { ok: false, reason: '凭据服务不可用，token 未保存' })
          return
        }
        await credentials.modifyRecord(CREDENTIAL_KEY, async () => ({
          kind: 'grant',
          payload: { token: body.token },
        }))
      }

      try {
        await editor.edit(entry, (currentValue) => ({ ...currentValue, ...next }))
      } catch (error) {
        json(res, 500, {
          ok: false,
          reason: error instanceof Error ? error.message : String(error),
        })
        return
      }

      // Apply the saved values to this running instance: the config editor only
      // rewrites the profile file, so without this the new proxy settings would
      // not take effect until the Host restarts.
      const before = { interval: cfg.syncInterval, auto: cfg.autoSync }
      cfg = normalizeConfig({ ...cfg, ...next })
      proxyResolver.invalidate()

      // The timer captured the old interval when it was created; rebuild it so a
      // changed interval takes effect immediately.
      if (before.interval !== cfg.syncInterval || before.auto !== cfg.autoSync) {
        nextSyncTime = Date.now() + (cfg.syncInterval * 1000)
        startSyncTask({ immediate: false })
      }

      json(res, 200, { ok: true, config: cfg })
    },
  }))

  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: `${base}/test`,
    async handler(req, res) {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' })
        res.end()
        return
      }
      const body = await readBody(req)
      const url = typeof body.remoteUrl === 'string' && body.remoteUrl ? body.remoteUrl : cfg.remoteUrl
      const token = typeof body.token === 'string' && body.token ? body.token : await readToken()
      const username = typeof body.username === 'string' ? body.username : cfg.username

      const parsed = parseRemote(url)
      if (!parsed) {
        json(res, 200, { ok: false, reason: '仓库地址格式无法识别，应为 https://github.com/owner/repo' })
        return
      }
      if (!token) {
        json(res, 200, { ok: false, reason: '未提供访问 token' })
        return
      }
      const probe = await probeRepo(parsed, token, username, await httpProxy())
      json(res, 200, { ...probe, parsed })
    },
  }))

  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: `${base}/create-repo`,
    async handler(req, res) {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' })
        res.end()
        return
      }
      const body = await readBody(req)
      const url = typeof body.remoteUrl === 'string' && body.remoteUrl ? body.remoteUrl : cfg.remoteUrl
      const token = typeof body.token === 'string' && body.token ? body.token : await readToken()
      const isPrivate = typeof body.private === 'boolean' ? body.private : cfg.private
      const parsed = parseRemote(url)

      if (!parsed) {
        json(res, 200, { ok: false, reason: '仓库地址格式无法识别' })
        return
      }
      if (!token) {
        json(res, 200, { ok: false, reason: '未提供访问 token' })
        return
      }

      const result = await createRepo(parsed, token, isPrivate, 'DSH 自建技能存档', await httpProxy())
      json(res, 200, result)
    },
  }))

  // ── initialise a fresh repository ────────────────────────────────────────

  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: `${base}/init`,
    async handler(req, res) {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' })
        res.end()
        return
      }
      const body = await readBody(req)
      const path = typeof body.repoPath === 'string' && body.repoPath ? body.repoPath : repoPath()
      const url = typeof body.remoteUrl === 'string' && body.remoteUrl ? body.remoteUrl : cfg.remoteUrl
      const branch = typeof body.branch === 'string' && body.branch ? body.branch : cfg.branch
      const token = typeof body.token === 'string' && body.token ? body.token : await readToken()

      const steps = []
      // The target directory may not exist yet on a fresh machine.
      try {
        await fs.mkdir(path, { recursive: true })
        steps.push({ step: 'mkdir', ok: true })
      } catch (error) {
        steps.push({ step: 'mkdir', ok: false, message: error instanceof Error ? error.message : String(error) })
      }
      const hasGit = await runGit(path, ['rev-parse', '--git-dir'])
      if (!hasGit.ok) {
        const init = await runGit(path, ['init', '--initial-branch', branch])
        steps.push({ step: 'init', ...init })
        if (!init.ok) {
          json(res, 500, { ok: false, steps })
          return
        }
      }

      const remotes = await runGit(path, ['remote', 'get-url', 'origin'])
      if (remotes.ok) {
        await runGit(path, ['remote', 'set-url', 'origin', url])
        steps.push({ step: 'remote-update', ok: true })
      } else {
        const add = await runGit(path, ['remote', 'add', 'origin', url])
        steps.push({ step: 'remote-add', ...add })
      }

      const addAll = await runGit(path, ['add', '-A'])
      steps.push({ step: 'add', ...addAll })

      const status = await runGit(path, ['status', '--porcelain'])
      if (status.ok && status.stdout.trim().length > 0) {
        const commit = await runGit(path, ['commit', '-m', 'chore: initial skills archive'])
        steps.push({ step: 'commit', ...commit })
      }

      const push = token
        ? await runGit(path, ['push', '-u', authedRemote(url, token, cfg.username), `HEAD:${branch}`])
        : await runGit(path, ['push', '-u', 'origin', `HEAD:${branch}`])
      steps.push({ step: 'push', ...push })

      json(res, push.ok ? 200 : 500, { ok: push.ok, steps, state: await readState(path, branch) })
    },
  }))

  ctx.effect(() => () => {
    for (const dispose of disposers) {
      try { dispose() } catch { /* already disposed */ }
    }
  })

  // ── self-update ──────────────────────────────────────────────────────────
  //
  // The plugin is installed either as a symlink to a development checkout or as
  // a copy produced by `plugin_manager install_bundle`. In the first case the
  // installation directory is itself a git checkout, so it can pull its own
  // updates. In the second case it is a plain directory and there is nothing to
  // pull; the UI then tells the user to reinstall instead.

  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: `${base}/update/status`,
    async handler(req, res) {
      const result = await updateStatus()
      json(res, 200, result)
    },
  }))

  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: `${base}/update`,
    async handler(req, res) {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' })
        res.end()
        return
      }
      await readBody(req)

      const status = await updateStatus()
      if (!status.git) {
        json(res, 200, {
          ok: false,
          reason: 'not-a-checkout',
          message: '当前安装目录不是 git 检出，无法自更新。请重新克隆插件目录后重装，或等待发布到插件市场。',
          ...status,
        })
        return
      }

      // Refuse to clobber local edits: the update must be a fast-forward.
      const dirty = await runGit(PLUGIN_DIR, ['status', '--porcelain'])
      const uncommitted = dirty.ok ? dirty.stdout.trim() : ''
      if (uncommitted.length > 0) {
        json(res, 200, {
          ok: false,
          reason: 'dirty',
          message: '插件目录存在未提交改动，已跳过更新以免覆盖本地修改。请先提交或还原后再试。',
          dirty: uncommitted.split('\n').slice(0, 20),
          ...status,
        })
        return
      }

      const fetch = await runGit(PLUGIN_DIR, ['fetch', '--prune'])
      if (!fetch.ok) {
        json(res, 500, { ok: false, step: 'fetch', ...fetch, ...status })
        return
      }

      const before = await runGit(PLUGIN_DIR, ['rev-parse', 'HEAD'])
      const pull = await runGit(PLUGIN_DIR, ['merge', '--ff-only', `origin/${status.branch}`])
      if (!pull.ok) {
        json(res, 500, { ok: false, step: 'merge', ...pull, ...status })
        return
      }
      const after = await runGit(PLUGIN_DIR, ['rev-parse', 'HEAD'])
      const changed = before.ok && after.ok ? before.stdout !== after.stdout : true

      json(res, 200, {
        ok: true,
        changed,
        branch: status.branch,
        from: before.ok ? before.stdout.slice(0, 7) : undefined,
        to: after.ok ? after.stdout.slice(0, 7) : undefined,
        message: changed
          ? '插件已更新到最新版本。请重启 DSH（或禁用再启用插件）并刷新页面使新代码生效。'
          : '已经是最新版本，无需更新。',
        ...status,
      })
    },
  }))

  /**
   * Inspect whether the installation directory is a git checkout that can be
   * updated in place, and report its version relative to the remote.
   */
  async function updateStatus() {
    const inside = await runGit(PLUGIN_DIR, ['rev-parse', '--git-dir'])
    if (!inside.ok) {
      return { git: false, dir: PLUGIN_DIR, version: await pluginVersion() }
    }
    const branchRef = await runGit(PLUGIN_DIR, ['rev-parse', '--abbrev-ref', 'HEAD'])
    const branch = branchRef.ok && branchRef.stdout !== 'HEAD' ? branchRef.stdout : 'main'
    const head = await runGit(PLUGIN_DIR, ['log', '-1', '--pretty=%h%x20%s'])
    const remote = await runGit(PLUGIN_DIR, ['remote', 'get-url', 'origin'])
    const behind = await runGit(PLUGIN_DIR, ['rev-list', '--count', `HEAD..origin/${branch}`])
    return {
      git: true,
      dir: PLUGIN_DIR,
      branch,
      remote: remote.ok ? remote.stdout : undefined,
      head: head.ok ? head.stdout : undefined,
      behind: behind.ok ? Number.parseInt(behind.stdout, 10) || 0 : null,
      version: await pluginVersion(),
    }
  }

  /** Read this plugin's own package version. */
  async function pluginVersion() {
    try {
      const raw = await fs.readFile(path.join(PLUGIN_DIR, 'package.json'), 'utf8')
      const parsed = JSON.parse(raw)
      return typeof parsed.version === 'string' ? parsed.version : undefined
    } catch {
      return undefined
    }
  }

  // ── discipline: where self-authored skills must be archived ──────────────

  const systemPrompt = ctx.get('systemPrompt')
  if (systemPrompt !== undefined && cfg.discipline) {
    const target = repoPath()
    ctx.effect(() => systemPrompt.section({
      name: 'skills-sync:archive-discipline',
      order: 9000,
      text: [
        '## 技能存档纪律',
        '',
        `自建技能（SKILL.md 及其 references/、scripts/、assets/）一律创建并保存在 \`${target}\` 下，不要散落在各工作区。`,
        '',
        '规则：',
        `- 新建技能时直接写入 \`${path.join(target, '<kebab-case-name>', 'SKILL.md')}\`，frontmatter 必须含 name 与 description。`,
        '- 修改已有技能时编辑同一目录下的文件，不要复制到工作区另建副本。',
        '- 若发现工作区内存在技能的游离副本（例如 <workspace>/skills/），提示用户迁入上述目录，不要就地继续修改。',
        '- 需要跨机同步时由用户通过「技能同步」界面执行拉取或推送，不要自行改写 git 远程地址。',
      ].join('\n'),
    }))
  }

  ctx.logger.info(`skills-sync: ${base} → ${repoPath()} (${cfg.branch})`)
}
