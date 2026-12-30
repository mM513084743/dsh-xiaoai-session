// Poll one stock speaker sequentially. No queue of old questions, no replay.
import { setTimeout as pause } from 'node:timers/promises'
import { answered, classify, safeAnswer } from './policy.mjs'

export function makeListener({
  ask,
  supplement = false,
  dryRun = false,
  now = Date.now,
  wait = pause,
  active = async () => true,
  signal,
}) {
  let after = now()
  let pending = 0
  let lastQuestion = ''
  let lastStamp = 0

  return async function tick(speaker) {
    signal?.throwIfAborted()
    const row = await speaker.latest()
    if (!row) return 'empty'
    const { stamp, query } = row
    if (stamp > now() + 2500) return 'clock'
    if (stamp <= after && stamp !== pending) return 'ignored'
    // When Xiaomi publishes the timestamp first, wait for text at that exact
    // timestamp. Never move the high-water mark back to an older record.
    after = Math.max(after, stamp)
    pending = 0
    if (now() - stamp > 15000) return 'late'
    if (!query.trim()) {
      pending = stamp
      return 'pending'
    }
    if (/^管家回答/.test(query.trim())) return 'ignored'
    const input = classify(query, supplement)
    if (!input) return 'ignored'
    const { question, explicit } = input
    if (question === lastQuestion && stamp - lastStamp < 12000) return 'duplicate'
    lastQuestion = question
    lastStamp = stamp
    const covered = (record) => !explicit && answered(record.answers, question)
    const check = async (maxAge) => {
      if (signal?.aborted || now() - stamp > maxAge || !(await active())) return 'cancelled'
      const latest = await speaker.latest()
      if (
        signal?.aborted ||
        !latest ||
        latest.stamp !== stamp ||
        latest.query !== query ||
        now() - stamp > maxAge ||
        !(await active())
      )
        return 'cancelled'
      return covered(latest) ? 'native' : null
    }

    if (covered(row)) return 'native'
    if (!explicit) {
      // Give Xiaomi a short chance to attach a delayed native answer before
      // any question is sent to the selected provider.
      await wait(1250, undefined, { signal })
      const skip = await check(15000)
      if (skip) return skip
    }
    if (signal?.aborted || !(await active())) return 'cancelled'
    if (dryRun) return 'eligible'
    const reply = await ask(question)
    if (reply?.state !== 'ok') return reply?.state ?? 'unavailable'
    if (!safeAnswer(reply.answer)) return 'unsafe-answer'
    const skip = await check(30000)
    if (skip || signal?.aborted) return skip || 'cancelled'
    await speaker.speak(reply.answer)
    return 'submitted'
  }
}
