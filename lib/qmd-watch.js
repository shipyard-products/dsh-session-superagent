/**
 * lib/qmd-watch.js — QMD TaskBoard & Memory Hub coordination layer for dsh-session-superagent.
 *
 * Connects the session superagent ("主理鱼") to QMD (TaskBoard + L1 Memory Hub):
 *   1. Polls QMD TaskBoard for pending tasks in a given scope.
 *   2. Partitions fresh vs absorbed/seen tasks to prevent repeated wakes.
 *   3. Formats structured wake messages for the DSH session executing on AI Desktop.
 *   4. Supports advisory claiming (task_claim), note progress reporting (task_note),
 *      and task completion handoff (task_handoff).
 *
 * Designed with pure computation separated from network/subprocess I/O so that
 * all state transitions, watermarks, and message formats can be verified offline.
 */
import { execFileSync } from 'node:child_process'
import { redact } from './redact.js'

export const DEFAULT_QMD_ENDPOINT = 'http://127.0.0.1:8181'
export const DEFAULT_QMD_SCOPE = 'default'
export const QMD_PROVIDER = 'qmd'

/**
 * Normalize QMD scope string (trim, lowercase, fallback).
 *
 * @param {string} [scope]
 * @param {string} [fallback]
 * @returns {string}
 */
export function normalizeQmdScope(scope, fallback = DEFAULT_QMD_SCOPE) {
  const text = String(scope ?? '').trim().toLowerCase()
  return text || fallback
}

/**
 * Pure function: partition incoming QMD tasks into fresh (should wake) and
 * absorbed (already seen or within cooldown window).
 *
 * @param {Array<object>} tasks List of tasks from QMD TaskBoard
 * @param {{seen?: Record<string, string|number>, lastReported?: Record<string, number>}} [state]
 * @param {{now?: number, cooldownMs?: number, selfAgentId?: string}} [options]
 * @returns {{fresh: Array<object>, absorbed: Array<object>}}
 */
export function partitionQmdTasks(tasks, state = {}, options = {}) {
  if (!Array.isArray(tasks)) return { fresh: [], absorbed: [] }
  const { now = Date.now(), cooldownMs = 0, selfAgentId = '' } = options
  const seen = state.seen ?? {}
  const reported = state.lastReported ?? {}

  const fresh = []
  const absorbed = []

  for (const task of tasks) {
    if (!task || typeof task !== 'object') continue
    const id = String(task.id ?? task.taskId ?? '')
    if (!id) continue

    // Ignore tasks active and claimed by another agent
    if (task.status === 'active' && task.agentId && selfAgentId && task.agentId !== selfAgentId) {
      continue
    }

    // Finished or abandoned tasks do not trigger wakes
    if (task.status === 'done' || task.status === 'completed' || task.status === 'abandoned') {
      continue
    }

    const updatedAt = task.updated_at || task.heartbeatAt || task.claimedAt || task.createdAt || ''
    const itemTime = updatedAt ? Date.parse(updatedAt) : 0
    const prevSeen = seen[id]
    const baseline = typeof prevSeen === 'number' ? prevSeen : prevSeen ? Date.parse(prevSeen) : 0

    // If we have seen this task at this or later timestamp, skip
    if (baseline && itemTime <= baseline) {
      continue
    }

    const handledAt = reported[id]
    if (cooldownMs > 0 && handledAt && now - handledAt < cooldownMs) {
      absorbed.push(task)
    } else {
      fresh.push(task)
    }
  }

  return { fresh, absorbed }
}

/**
 * Pure function: build a structured wake prompt for the DSH session on AI Desktop.
 *
 * @param {object} task The QMD task to be executed
 * @param {object} [options]
 * @param {string} [options.brandName] Brand name (default "主理鱼")
 * @param {string} [options.desktopUrl] Desktop domain (default "desktop.svc.plus")
 * @returns {string}
 */
export function buildQmdWakeText(task, options = {}) {
  const brand = options.brandName || '主理鱼'
  const desktop = options.desktopUrl || 'desktop.svc.plus'
  const id = task.id ?? task.taskId ?? '?'
  const title = (task.title || task.resource || task.intent || `Task #${id}`).trim()
  const intent = (task.intent || task.description || task.note || '请按任务书与规则执行相应修改。').trim()
  const scope = task.scope || DEFAULT_QMD_SCOPE
  const resource = task.resource || '工作区全局'

  return [
    `【${brand}】QMD 任务看板有新任务指派：`,
    `- 任务编号: #${id}`,
    `- 任务标题: ${title}`,
    `- 目标 / 意图: ${intent}`,
    `- 资源 / 范围: ${scope} / ${resource}`,
    `- 执行环境: AI Desktop (${desktop} / DISPLAY=:1)`,
    `- 协作底座: QMD TaskBoard + PostgreSQL/pgvector 记忆枢纽`,
    '',
    '接下来请检查上下文并开始执行任务。执行中可使用 `qmd task_note` 记录里程碑，完成后使用 `qmd task_handoff` 或 `watch_ack` 结单。'
  ].join('\n')
}

/**
 * Fetch tasks from QMD TaskBoard.
 *
 * Supports:
 *   1. HTTP API via fetch (`${endpoint}/api/v1/tasks?scope=...`)
 *   2. Local CLI fallback via `qmd task_board --json`
 *
 * @param {object} options
 * @param {string} [options.endpoint] QMD HTTP endpoint
 * @param {string} [options.scope] Target scope
 * @param {string} [options.token] Bearer auth token
 * @param {typeof fetch} [options.fetchImpl] Custom fetch for testing
 * @returns {Promise<Array<object>>}
 */
export function fetchQmdTasks(options = {}) {
  const endpoint = options.endpoint || process.env.QMD_HTTP_ENDPOINT || DEFAULT_QMD_ENDPOINT
  const scope = normalizeQmdScope(options.scope)
  const token = options.token || process.env.QMD_MCP_TOKEN || process.env.AI_WORKSPACE_AUTH_TOKEN || ''
  const customFetch = options.fetchImpl || globalThis.fetch

  if (typeof customFetch === 'function') {
    const url = `${endpoint.replace(/\/+$/, '')}/api/v1/tasks?scope=${encodeURIComponent(scope)}`
    const headers = { Accept: 'application/json' }
    if (token) headers.Authorization = `Bearer ${token}`

    return customFetch(url, { method: 'GET', headers })
      .then(async res => {
        if (!res.ok) {
          throw new Error(`QMD HTTP request failed: ${res.status} ${res.statusText}`)
        }
        const data = await res.json()
        if (Array.isArray(data)) return data
        if (data && Array.isArray(data.tasks)) return data.tasks
        if (data && Array.isArray(data.items)) return data.items
        return []
      })
      .catch(err => {
        // If HTTP endpoint is unavailable or not running, try CLI fallback
        return runQmdCli(['task_board', '--scope', scope, '--json'])
      })
  }

  return runQmdCli(['task_board', '--scope', scope, '--json'])
}

/**
 * Claim a task on QMD TaskBoard.
 *
 * @param {string|number} taskId
 * @param {object} options
 * @param {string} [options.agentId]
 * @param {string} [options.intent]
 * @param {string} [options.endpoint]
 * @param {string} [options.token]
 * @param {typeof fetch} [options.fetchImpl]
 * @returns {Promise<{ok: boolean, claim?: object, error?: string}>}
 */
export function claimQmdTask(taskId, options = {}) {
  const endpoint = options.endpoint || process.env.QMD_HTTP_ENDPOINT || DEFAULT_QMD_ENDPOINT
  const token = options.token || process.env.QMD_MCP_TOKEN || process.env.AI_WORKSPACE_AUTH_TOKEN || ''
  const agentId = options.agentId || 'dsh-session-superagent'
  const intent = options.intent || 'Superagent working on task'
  const customFetch = options.fetchImpl || globalThis.fetch

  if (typeof customFetch === 'function') {
    const url = `${endpoint.replace(/\/+$/, '')}/api/v1/tasks/${encodeURIComponent(taskId)}/claim`
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json' }
    if (token) headers.Authorization = `Bearer ${token}`

    return customFetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ agentId, intent, ttlSeconds: 1800 })
    }).then(async res => {
      if (res.ok) return { ok: true, claim: await res.json().catch(() => ({})) }
      return { ok: false, error: `HTTP ${res.status}` }
    }).catch(err => {
      return runQmdCliAction(['task_claim', String(taskId), '--agent', agentId, '--intent', intent])
    })
  }

  return runQmdCliAction(['task_claim', String(taskId), '--agent', agentId, '--intent', intent])
}

/**
 * Helper to run QMD CLI with JSON output.
 * @param {string[]} args
 * @returns {Promise<Array<object>>}
 */
function runQmdCli(args) {
  return new Promise((resolve) => {
    try {
      const stdout = execFileSync('qmd', args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 5000
      })
      const parsed = JSON.parse(stdout)
      resolve(Array.isArray(parsed) ? parsed : (parsed.tasks || parsed.items || []))
    } catch {
      // Return empty list if qmd CLI is not on PATH or fails
      resolve([])
    }
  })
}

/**
 * Helper to execute mutating QMD CLI action.
 * @param {string[]} args
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
function runQmdCliAction(args) {
  return new Promise((resolve) => {
    try {
      execFileSync('qmd', args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 5000
      })
      resolve({ ok: true })
    } catch (err) {
      resolve({ ok: false, error: redact(String(err)) })
    }
  })
}
