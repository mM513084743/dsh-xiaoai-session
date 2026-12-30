// Dedicated desktop conversation. Only the DSH model selector can change the
// active provider. No prompt is ever submitted to an Agent or its tool inbox.
import { randomUUID } from 'node:crypto'
import { saveFile, readJson } from './local.mjs'
import { join } from 'node:path'

export const TITLE = '小爱音箱 · 语音问答'
const NOTICE =
  '请用下方模型选择器为小爱选定提供商和模型。每次只发送当前问题，不携带历史，不调用工具。请勿向音箱说出隐私信息。'
const UUID = /^session-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const SAFE_ID = /^[@a-zA-Z0-9][a-zA-Z0-9.+_:/@-]{0,95}$/
// dsh-connect-workbuddy publishes separate routes. A different plugin whose
// identifier merely contains 'workbuddy' must not receive the first question.
const BUDDY = new Set([
  'workbuddy',
  'workbuddy-cn',
  'workbuddy-global',
  '@huai_xin/dsh-workbuddy/cn',
  '@huai_xin/dsh-workbuddy/global',
])

export function publicLabel(value) {
  // A display label cannot expose an endpoint, address, API key or account.
  if (
    typeof value !== 'string' ||
    !SAFE_ID.test(value) ||
    /:\/\/|@.+@|[^/]@|(?:\d+\.){3}\d+|\d{7,}|sk-|token|secret|api[_-]?key|[a-f0-9]{25,}/i.test(value)
  )
    return ''
  return value
}

export function sameRoute(a, b) {
  return (
    !!a &&
    !!b &&
    a.provider === b.provider &&
    a.model === b.model &&
    a.reasoningEffort === b.reasoningEffort
  )
}

function selection(s) {
  if (
    !s ||
    typeof s.provider !== 'string' ||
    typeof s.model !== 'string' ||
    !s.provider ||
    !s.model ||
    s.provider.length > 200 ||
    s.model.length > 256
  )
    return null
  return {
    provider: s.provider,
    model: s.model,
    ...(s.reasoningEffort ? { reasoningEffort: s.reasoningEffort } : {}),
  }
}

export async function validateRoute(llm, selected) {
  const route = selection(selected)
  if (!route || !(await llm.listProviders()).some((p) => (p.id ?? p) === route.provider)) return null
  const models = await llm.listModels(route.provider)
  if (!models.some((m) => m.id === route.model)) return null
  await llm.resolveCallConfig(route)
  return route
}

// First install only. Never try a different provider on failure, or modify the
// global default. The desktop model selection has priority on every later turn.
export async function firstSelection(llm, current, policy) {
  if (policy !== 'workbuddy') return null
  const ids = (await llm.listProviders()).map((p) => p.id ?? p).filter((id) => BUDDY.has(id))
  const rank = (id) => (id === current?.provider ? 0 : id.endsWith('global') ? 2 : 1)
  for (const provider of ids.sort((a, b) => rank(a) - rank(b))) {
    // A region with no signed-in accounts has an empty model catalog.
    const models = (await llm.listModels(provider)).filter(
      (m) => m.id && !/embedding|rerank|image-gen|tts|video-gen/i.test(m.id)
    )
    const info =
      (current?.provider === provider && models.find((m) => m.id === current.model)) ||
      models.find((m) => /flash|turbo|haiku/i.test(m.id)) ||
      models[0]
    if (!info) continue
    const effort = ['none', 'off', 'disabled', 'low'].find((e) =>
      info.reasoning?.efforts?.some((x) => x.id === e)
    )
    const route = { provider, model: info.id, ...(effort ? { reasoningEffort: effort } : {}) }
    await llm.resolveCallConfig(route)
    return route
  }
  return null
}

export function conversationTurn(turn, route, question, answer) {
  const step = 1
  const append = { surfaceOp: 'append' }
  const events = [
    ['turn/start', { turn }],
    ['step/start', { turn, step }],
  ]
  // DSH reserves surface node zero for its system head on future resumes.
  if (turn === 1)
    events.push([
      'system/message',
      {
        turn,
        step,
        message: {
          id: randomUUID(),
          role: 'system',
          content: [],
          source: { kind: 'system-prompt' },
        },
      },
      append,
    ])
  if (question)
    events.push([
      'user/message',
      {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: question }],
        source: { kind: 'user' },
      },
      append,
    ])
  events.push(
    [
      'assistant/message',
      {
        turn,
        step,
        message: {
          id: randomUUID(),
          role: 'assistant',
          content: [{ type: 'text', text: answer }],
          source: { kind: 'model', provider: route.provider, model: route.model },
        },
        stream: [],
      },
      append,
    ],
    ['step/end', { turn, step }],
    ['turn/end', { turn, reason: { kind: 'completed' } }]
  )
  return events
}

async function binding(path) {
  try {
    const doc = await readJson(path)
    if (typeof doc?.id !== 'string' || !UUID.test(doc.id) || typeof doc.initializing !== 'boolean')
      throw new Error('binding')
    return doc
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    const doc = { id: 'session-' + randomUUID(), initializing: true }
    await saveFile(path, JSON.stringify(doc), true)
    return doc
  }
}

export class Conversation {
  constructor(ctx, policy, home) {
    this.ctx = ctx
    this.home = home
    this.policy = policy
    this.id = ''
    this.selected = false
    this.firstInstall = false
  }
  get agent() {
    if (!this.id || this.ctx.workspaceRegistry.archivedSessionIds.includes(this.id)) return null
    const agent = this.ctx.agents.get(this.id)
    return agent && agent.session.id === this.id ? agent : null
  }
  async connect() {
    const path = join(this.home, 'session.json')
    const doc = await binding(path)
    const ctx = this.ctx
    if (ctx.workspaceRegistry.archivedSessionIds.includes(doc.id)) throw new Error('archived')
    let agent = ctx.agents.get(doc.id)
    if (!agent) {
      if (doc.initializing) {
        // A named blank session can be resumed by create(). A completed one
        // must be looked up, or DSH would mint an unrelated conversation.
        let missing = false
        try {
          const observed = await ctx.sessionQuery.observeSession(doc.id)
          observed[Symbol.dispose]()
        } catch (e) {
          if (e.code !== 'SESSION_QUERY_SESSION_NOT_FOUND') throw e
          missing = true
        }
        if (missing) {
          const created = await ctx.sessionController.create({ sessionId: doc.id })
          if (created.sessionId !== doc.id) throw new Error('session')
        }
      }
      agent = ctx.agents.get(doc.id) ?? (await ctx.typert.lookups.get('agent').resolve(doc.id))
    }
    if (agent.id !== doc.id || agent.session.id !== doc.id) throw new Error('session')
    const session = agent.session
    if (doc.initializing) {
      if (ctx.agents.turnBoundaryOf(session).lastTurn === 0) {
        await agent.runMaintenance(async () => {
          ctx.sessionTitle.rename(session, TITLE)
          session.append(
            conversationTurn(1, { provider: 'dsh-xiaoai-session', model: 'local-notice' }, null, NOTICE)
          )
          if (!(await ctx.sessions.flush(session))) throw new Error('storage')
        })
      }
      await saveFile(path, JSON.stringify({ id: doc.id, initializing: false }))
    }
    this.id = doc.id
    // Persist the end of initialization before trying the route. An empty
    // choice stays manual after provider changes and across DSH restarts.
    this.firstInstall = doc.initializing
    this.cursor = 0
    this.selected = false
    this.refreshSelection()
  }
  refreshSelection() {
    const agent = this.agent
    if (!agent) return null
    // A new, unselected session must not inherit a changing global default.
    if (!this.selected) {
      const s = agent.session
      for (let i = s.seq - 1; i >= this.cursor; i--) {
        if (s.eventAt(i)?.type === 'model/selection') {
          this.selected = true
          break
        }
      }
      this.cursor = s.seq
    }
    return this.selected ? selection(agent.model.current()) : null
  }
  async route() {
    if (!this.agent) await this.connect()
    let current = this.refreshSelection()
    if (!current && !this.selected && this.firstInstall) {
      this.firstInstall = false
      const agent = this.agent
      const initial = await firstSelection(this.ctx.llm, agent.model.current(), this.policy)
      if (this.agent !== agent) return null
      if (initial && !this.refreshSelection() && !this.selected) {
        agent.model.select(initial)
        if (!(await this.ctx.sessions.flush(agent.session))) throw new Error('storage')
      }
      current = this.refreshSelection()
    }
    return validateRoute(this.ctx.llm, current)
  }
  async record(route, question, answer, requestSignal) {
    const agent = this.agent
    if (!agent || agent.status !== 'idle') throw new Error('busy')
    await agent.runMaintenance(async (signal) => {
      const boundary = this.ctx.agents.turnBoundaryOf(agent.session)
      if (
        requestSignal?.aborted ||
        signal.aborted ||
        boundary.openTurnStartSeq !== null ||
        !sameRoute(this.refreshSelection(), route)
      )
        throw new Error('changed')
      agent.session.append(conversationTurn(boundary.lastTurn + 1, route, question, answer))
      if (!(await this.ctx.sessions.flush(agent.session))) throw new Error('storage')
    })
  }
}
