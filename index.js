/**
 * Host half of the account-balance bundle.
 *
 * The browser already has wallet rendering. This half adds a read-only cost
 * endpoint: it scans the local durable Session logs, prices each recorded
 * model usage sample with DeepSeek's public list prices, and returns estimated
 * cost per Session (descendants included) and per Workspace. The numbers are
 * estimates, never a bill.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

export const inject = ['webServer']

const COST_ROUTE = '/plugins/account-balance/costs'

/**
 * DeepSeek public API list prices, CNY per one million tokens, in the order
 * [cache-hit input, cache-miss input, output]. Read 2026-12-17 at
 * https://api-docs.deepseek.com/zh-cn/quick_start/pricing/
 */
const PRICES = {
  'deepseek-flash': {
    peak: [0.04, 2, 8],
    offPeak: [0.02, 1, 4],
  },
  'deepseek-v4-pro': {
    peak: [0.30, 9, 27],
    offPeak: [0.15, 4.5, 13.5],
  },
}

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000
const SESSION_LOG_NAME = 'session.v4.jsonl.zstd'

/** Public tariff hours: workdays 09:00–12:00 and 14:00–18:00, Beijing time. */
export function isPeakTime(timeMs) {
  const d = new Date(timeMs + SHANGHAI_OFFSET_MS)
  const weekday = d.getUTCDay()
  if (weekday === 0 || weekday === 6) return false
  const minutes = d.getUTCHours() * 60 + d.getUTCMinutes() + d.getUTCSeconds() / 60
  return (minutes >= 9 * 60 && minutes < 12 * 60) || (minutes >= 14 * 60 && minutes < 18 * 60)
}

/** One zeroed token bucket; fields mirror the tokenUsage projection names. */
function emptyUsage() {
  return { uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }
}

function emptyTotals() {
  return Object.assign(emptyUsage(), { cost: 0 })
}

function addUsage(target, delta) {
  for (const key of Object.keys(target)) target[key] += delta[key] ?? 0
}

/**
 * Price one Session log. The replay mirrors token-meter's tokenUsage fold:
 * the newest sample of the same turn/step replaces its predecessor, and a
 * retry closes that replacement slot. Pricing applies to the delta so the
 * final total counts exactly each provider-reported usage sample once.
 */
export function scanSessionLog(text) {
  const lines = text.split('\n')
  let id = ''
  let cwd = ''
  let parentId
  let origin
  let cost = 0
  const tokens = emptyUsage()
  const startedAt = new Map()
  let last
  let lastModel

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (line === '') continue
    let event
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    const type = event.type
    const data = event.data ?? {}

    if (type === 'session') {
      id = typeof event.id === 'string' ? event.id : ''
      cwd = typeof event.cwd === 'string' ? event.cwd : ''
      parentId = typeof event.parentSession === 'string' ? event.parentSession : undefined
      origin = typeof event.origin === 'string' ? event.origin : undefined
      continue
    }
    if (type === 'step/start') {
      startedAt.set(`${data.turn}:${data.step}`, event.time)
      continue
    }
    if (type === 'request/header') {
      lastModel = data.header?.config?.model ?? lastModel
      continue
    }
    if (type === 'llm/retry-started') {
      if (last !== undefined && last.turn === data.turn && last.step === data.step) last = undefined
      continue
    }
    if (type !== 'assistant/message' && type !== 'assistant/attempt') continue
    let usage = data.usage
    if (usage === undefined && Array.isArray(data.stream)) {
      for (const record of data.stream) {
        if (record?.chunk?.type === 'usage' && record.chunk.usage !== undefined) usage = record.chunk.usage
      }
    }
    if (usage === undefined) continue

    const key = `${data.turn}:${data.step}`
    const previous = last !== undefined && last.turn === data.turn && last.step === data.step
      ? last.usage
      : emptyUsage()
    const current = {
      uncachedInputTokens: usage.inputTokens ?? 0,
      cacheReadTokens: usage.cacheReadTokens ?? 0,
      cacheWriteTokens: usage.cacheWriteTokens ?? 0,
      outputTokens: usage.outputTokens ?? 0,
    }
    const delta = {}
    for (const bucket of Object.keys(current)) delta[bucket] = current[bucket] - (previous[bucket] ?? 0)

    // The model is on the assistant message source; an attempt can inherit
    // the latest request header's model when it does not carry one itself.
    const model = data.message?.source?.model ?? lastModel
    const prices = model !== undefined ? PRICES[model] : undefined
    if (prices !== undefined) {
      const when = startedAt.get(key) ?? event.time ?? 0
      const [hit, miss, out] = isPeakTime(when) ? prices.peak : prices.offPeak
      cost += (
        delta.cacheReadTokens * hit
        + delta.uncachedInputTokens * miss
        + delta.outputTokens * out
      ) / 1_000_000
    }
    addUsage(tokens, delta)
    last = { turn: data.turn, step: data.step, usage: current }
  }

  return { id, cwd, parentId, origin, cost, tokens }
}

/** Read every local Session log, reusing parsed results whose file stat is unchanged. */
export function createSessionScanner() {
  const cache = new Map()

  return function scanSessions() {
    const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
    const sessionsRoot = path.join(home, 'sessions')
    const seen = new Set()
    let roots = []
    try {
      roots = fs.readdirSync(sessionsRoot, { withFileTypes: true }).filter(entry => entry.isDirectory())
    } catch {
      return new Map()
    }

    for (const root of roots) {
      const rootDir = path.join(sessionsRoot, root.name)
      let sessionDirs = []
      try {
        sessionDirs = fs.readdirSync(rootDir, { withFileTypes: true }).filter(entry => entry.isDirectory())
      } catch {
        continue
      }
      for (const sessionDir of sessionDirs) {
        const file = path.join(rootDir, sessionDir.name, SESSION_LOG_NAME)
        let stat
        try {
          stat = fs.statSync(file)
        } catch {
          continue
        }
        const signature = `${stat.size}:${stat.mtimeMs}`
        const known = cache.get(sessionDir.name)
        if (known !== undefined && known.signature === signature) {
          seen.add(sessionDir.name)
          continue
        }
        try {
          const raw = fs.readFileSync(file)
          const text = zlib.zstdDecompressSync(raw).toString('utf8')
          const parsed = scanSessionLog(text)
          if (parsed.id === '') parsed.id = sessionDir.name
          cache.set(sessionDir.name, { signature, ...parsed })
          seen.add(sessionDir.name)
        } catch (error) {
          // A live append can leave a truncated zstd frame. Keep the previous
          // successful result if any; the next poll retries.
          if (known !== undefined) seen.add(sessionDir.name)
          const message = error instanceof Error ? error.message : String(error)
          console.warn('[account-balance] could not read session cost:', sessionDir.name, message)
        }
      }
    }
    for (const id of cache.keys()) {
      if (!seen.has(id)) cache.delete(id)
    }
    return new Map([...cache].map(([id, entry]) => [id, entry]))
  }
}

/**
 * Sum a Session's own price and every descendant's price, then roll each
 * Workspace's registered top-level Sessions up. Subagent Sessions are not in
 * workspace sessionIds, but their parent chain points at a listed Session.
 */
export function rollUpCosts(sessionEntries, workspaces) {
  const totals = new Map()
  const descendants = new Map()
  for (const [id, entry] of sessionEntries) {
    totals.set(id, entry.cost)
    descendants.set(id, 0)
  }
  for (const [id, entry] of sessionEntries) {
    const seen = new Set([id])
    let parent = entry.parentId
    while (parent !== undefined && sessionEntries.has(parent) && !seen.has(parent)) {
      seen.add(parent)
      totals.set(parent, (totals.get(parent) ?? 0) + entry.cost)
      descendants.set(parent, (descendants.get(parent) ?? 0) + 1)
      parent = sessionEntries.get(parent).parentId
    }
  }

  const sessions = {}
  for (const [id, entry] of sessionEntries) {
    sessions[id] = {
      cost: totals.get(id) ?? entry.cost,
      ownCost: entry.cost,
      descendantCount: descendants.get(id) ?? 0,
      tokens: entry.tokens,
    }
  }

  const workspaceCosts = {}
  for (const workspace of workspaces) {
    let cost = 0
    for (const sessionId of workspace.sessionIds ?? []) cost += totals.get(sessionId) ?? 0
    workspaceCosts[workspace.workspaceId ?? workspace.id] = { cost }
  }

  return { sessions, workspaces: workspaceCosts }
}

export function readWorkspaces() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(home, 'storages', 'workspace.json'), 'utf8'))
    return Object.entries(raw?.tables?.workspaces ?? {}).map(([workspaceId, workspace]) => ({
      workspaceId,
      sessionIds: Array.isArray(workspace.sessionIds) ? workspace.sessionIds : [],
    }))
  } catch {
    return []
  }
}

export function apply(ctx) {
  const scanSessions = createSessionScanner()
  let pending

  async function computeCosts() {
    const sessions = scanSessions()
    const rolled = rollUpCosts(sessions, readWorkspaces())
    return {
      v: 1,
      generatedAt: Date.now(),
      currency: 'CNY',
      model: 'public-list-price-2026-12-17',
      sessions: rolled.sessions,
      workspaces: rolled.workspaces,
    }
  }

  const json = (value, status = 200) => new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: COST_ROUTE,
    // Default admission is also `required`; being explicit records that this
    // route relies on the Host's live-Peer authentication, not a token in
    // page HTML, so an already-open page can poll it after a plugin reload.
    auth: 'required',
    resource: async (request) => {
      if (pending === undefined) {
        pending = computeCosts().finally(() => { pending = undefined })
      }
      try {
        const value = await pending
        return json(value)
      } catch (error) {
        return json({ error: error instanceof Error ? error.message : String(error) }, 500)
      }
    },
  }), 'account-balance: cost route')
}
