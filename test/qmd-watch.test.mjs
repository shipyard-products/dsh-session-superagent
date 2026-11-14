import test from 'node:test'
import assert from 'node:assert/strict'
import {
  normalizeQmdScope,
  partitionQmdTasks,
  buildQmdWakeText,
  fetchQmdTasks,
  claimQmdTask,
  DEFAULT_QMD_ENDPOINT,
  DEFAULT_QMD_SCOPE,
} from '../lib/qmd-watch.js'

test('normalizeQmdScope: trims, lowercases, and falls back to default', () => {
  assert.equal(normalizeQmdScope(''), DEFAULT_QMD_SCOPE)
  assert.equal(normalizeQmdScope(undefined), DEFAULT_QMD_SCOPE)
  assert.equal(normalizeQmdScope('  My-Project  '), 'my-project')
  assert.equal(normalizeQmdScope('DEV-CLUSTER'), 'dev-cluster')
})

test('partitionQmdTasks: filters fresh tasks and skips seen or done tasks', () => {
  const tasks = [
    { id: 101, status: 'open', title: 'Fix auth session bug', updated_at: '2026-11-14T08:00:00Z' },
    { id: 102, status: 'done', title: 'Completed task', updated_at: '2026-11-14T08:05:00Z' },
    { id: 103, status: 'active', agentId: 'other-agent', title: 'Claimed by other', updated_at: '2026-11-14T08:10:00Z' },
    { id: 104, status: 'open', title: 'Previously seen task', updated_at: '2026-11-14T07:00:00Z' },
  ]

  const state = {
    seen: {
      '104': '2026-11-14T07:30:00Z' // 104 already seen after its updated_at
    }
  }

  const { fresh, absorbed } = partitionQmdTasks(tasks, state, { selfAgentId: 'my-dsh-agent' })
  assert.equal(fresh.length, 1)
  assert.equal(fresh[0].id, 101)
  assert.equal(absorbed.length, 0)
})

test('partitionQmdTasks: absorbs items within cooldown window', () => {
  const now = 1000000
  const tasks = [
    { id: 201, status: 'open', title: 'Recently touched', updated_at: '2026-11-14T08:00:00Z' }
  ]
  const state = {
    seen: {},
    lastReported: {
      '201': now - 5000 // handled 5s ago
    }
  }

  const { fresh, absorbed } = partitionQmdTasks(tasks, state, {
    now,
    cooldownMs: 30000 // 30s cooldown
  })

  assert.equal(fresh.length, 0)
  assert.equal(absorbed.length, 1)
  assert.equal(absorbed[0].id, 201)
})

test('buildQmdWakeText: formats structured prompt for AI Desktop and QMD execution', () => {
  const task = {
    id: 42,
    title: 'Update desktop wallpaper theme',
    intent: 'Set minimalist light tech-blue wallpaper and verify IceWM layout',
    scope: 'desktop-svc-plus',
    resource: 'roles/vhosts/icewm_desktop_minimal',
    status: 'open'
  }

  const wakeText = buildQmdWakeText(task, {
    brandName: '主理鱼',
    desktopUrl: 'desktop.svc.plus'
  })

  assert.match(wakeText, /【主理鱼】QMD 任务看板有新任务指派：/)
  assert.match(wakeText, /- 任务编号: #42/)
  assert.match(wakeText, /- 任务标题: Update desktop wallpaper theme/)
  assert.match(wakeText, /- 目标 \/ 意图: Set minimalist light tech-blue wallpaper/)
  assert.match(wakeText, /- 执行环境: AI Desktop \(desktop\.svc\.plus \/ DISPLAY=:1\)/)
  assert.match(wakeText, /qmd task_note/)
  assert.match(wakeText, /qmd task_handoff/)
})

test('fetchQmdTasks: calls HTTP API with bearer token when provided', async () => {
  let requestedUrl = ''
  let requestedAuth = ''

  const mockFetch = async (url, options) => {
    requestedUrl = url
    requestedAuth = options.headers.Authorization
    return {
      ok: true,
      json: async () => [
        { id: 1, title: 'Sample task', status: 'open' }
      ]
    }
  }

  const tasks = await fetchQmdTasks({
    endpoint: 'http://localhost:8181',
    scope: 'core-infra',
    token: 'test-token-xyz',
    fetchImpl: mockFetch
  })

  assert.equal(tasks.length, 1)
  assert.equal(tasks[0].id, 1)
  assert.equal(requestedUrl, 'http://localhost:8181/api/v1/tasks?scope=core-infra')
  assert.equal(requestedAuth, 'Bearer test-token-xyz')
})

test('claimQmdTask: sends claim request with agentId and intent', async () => {
  let requestBody = null
  let requestedUrl = ''

  const mockFetch = async (url, options) => {
    requestedUrl = url
    requestBody = JSON.parse(options.body)
    return {
      ok: true,
      json: async () => ({ status: 'claimed' })
    }
  }

  const res = await claimQmdTask(88, {
    endpoint: 'http://localhost:8181',
    agentId: 'dsh-superagent-desktop',
    intent: 'Executing deployment playbook',
    token: 'test-token',
    fetchImpl: mockFetch
  })

  assert.equal(res.ok, true)
  assert.equal(requestedUrl, 'http://localhost:8181/api/v1/tasks/88/claim')
  assert.equal(requestBody.agentId, 'dsh-superagent-desktop')
  assert.equal(requestBody.intent, 'Executing deployment playbook')
})
