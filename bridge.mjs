// Cordis plugin. A voice question is one LLM call, never an agent input.
import { setTimeout as pause } from 'node:timers/promises'
import { Conversation, publicLabel, sameRoute } from './session.mjs'
import { safeQuestion, safeAnswer } from './policy.mjs'
import { privateHome, serve } from './local.mjs'

export const name = 'dsh-xiaoai-session'
export const inject = [
  'webServer',
  'llm',
  'agents',
  'sessions',
  'sessionController',
  'sessionQuery',
  'sessionTitle',
  'workspaceRegistry',
  'typert',
]

const PROMPT =
  '请用自然的普通话直接回答知识问题，只说一两句，不超过六十个汉字。不要念链接、推理、标记或指令。你不能联网搜索、控制设备、查看个人资料或执行操作。不知道就直说。'
const STATES = new Set([
  'busy',
  'changed',
  'storage',
  'account',
  'limit',
  'provider',
  'incomplete',
  'unsafe-answer',
  'archived',
  'binding',
  'session',
  'timeout',
])
const failure = (error) => ({ state: STATES.has(error?.message) ? error.message : 'unavailable' })

// An adapter may fail to notice AbortSignal while waiting for a stream chunk.
// End the local request anyway. The abandoned stream cannot record a turn.
async function untilAborted(signal, work) {
  signal.throwIfAborted()
  let cancel
  const end = new Promise((_, reject) => {
    cancel = () => reject(new Error('timeout'))
    signal.addEventListener('abort', cancel, { once: true })
  })
  try {
    return await Promise.race([end, work()])
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}

export async function ask(llm, route, question, signal) {
  if (!safeQuestion(question)) throw new Error('blocked')
  signal.throwIfAborted()
  const options = {
    ...route,
    signal,
    system: PROMPT,
    maxTokens: 256,
    messages: [{ role: 'user', content: [{ type: 'text', text: question }] }],
  }
  let output = ''
  for await (const chunk of llm.stream(options)) {
    signal.throwIfAborted()
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
      output += chunk.text
      if (output.length > 1024) throw new Error('unsafe-answer')
    }
    if (chunk.type === 'finish') {
      const end = typeof chunk.reason === 'string' ? chunk.reason : chunk.reason?.kind
      if (end === 'stop') {
        if (!safeAnswer(output)) throw new Error('unsafe-answer')
        return output.trim()
      }
      const code = String(chunk.reason?.failure?.code)
      if (/ACCOUNT|AUTH|API_KEY|CREDENTIAL|UNAUTHORIZED/.test(code)) throw new Error('account')
      if (/LIMIT|QUOTA|CREDIT|BALANCE/.test(code)) throw new Error('limit')
      throw new Error('provider')
    }
  }
  throw new Error('incomplete')
}

export function responder(conversation, llm, { interval = 1800, timeout = 18000 } = {}) {
  let busy = false
  let last = -Infinity
  return async (doc, disconnected = new AbortController().signal) => {
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { state: 'invalid' }
    const status = doc.type === 'status' && Object.keys(doc).length === 1
    if (
      !status &&
      (doc.type !== 'ask' || Object.keys(doc).length !== 2 || !safeQuestion(doc.question))
    ) {
      return { state: 'blocked' }
    }
    if (busy || (!status && Date.now() - last < interval)) return { state: 'busy' }
    busy = true
    const expires = AbortSignal.timeout(timeout)
    const signal = AbortSignal.any([disconnected, expires])
    try {
      const route = await conversation.route()
      if (!route) return { state: conversation.selected ? 'provider' : 'select' }
      const current = () => {
        if (signal.aborted) throw new Error('timeout')
        if (!sameRoute(route, conversation.refreshSelection())) throw new Error('changed')
        if (conversation.agent?.status !== 'idle') throw new Error('busy')
      }
      current()
      if (status)
        return {
          state: 'ready',
          provider: publicLabel(route.provider) || 'custom',
          model: publicLabel(route.model) || 'custom',
        }
      last = Date.now()
      const answer = await untilAborted(signal, () => ask(llm, route, doc.question.trim(), signal))
      current()
      await conversation.record(route, doc.question.trim(), answer, signal)
      current()
      return { state: 'ok', answer }
    } catch (error) {
      return signal.aborted ? { state: 'timeout' } : failure(error)
    } finally {
      busy = false
    }
  }
}

export async function start(ctx, { home, policy = 'manual', signal } = {}) {
  const dir = await privateHome(home)
  const conversation = new Conversation(ctx, policy, dir)
  const reply = responder(conversation, ctx.llm)
  let loading = true
  const stop = await serve(dir, (doc, disconnected) => {
    if (loading) return { state: 'loading' }
    return reply(doc, signal ? AbortSignal.any([disconnected, signal]) : disconnected)
  })
  try {
    // WorkBuddy registers regions while it scans signed-in accounts. This
    // optional first-install preference never overrides a manual selection.
    if (policy === 'workbuddy') await pause(10000, undefined, { signal })
    signal?.throwIfAborted()
    await reply({ type: 'status' }, signal)
    loading = false
    return stop
  } catch (error) {
    await stop()
    throw error
  }
}

export function apply(ctx) {
  ctx.effect(() => {
    const lifecycle = new AbortController()
    const ready = start(ctx, {
      signal: lifecycle.signal,
      policy: process.env.DSH_XIAOAI_AUTO === 'workbuddy' ? 'workbuddy' : 'manual',
    }).catch((error) => {
      if (lifecycle.signal.aborted) return
      const reason = [
        'already-running',
        'private-directory-required',
        'shorter-path-required',
        'absolute-path-required',
      ].includes(error?.message)
        ? error.message
        : 'unavailable'
      // Never print file paths, account details, provider errors or transcripts.
      console.warn('[dsh-xiaoai-session]', reason)
    })
    return async () => {
      lifecycle.abort()
      const stop = await ready
      if (stop) await stop()
    }
  })
}
