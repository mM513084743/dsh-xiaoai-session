import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { promises as fs } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as pause } from 'node:timers/promises'
import { answered, classify, safeAnswer, safeQuestion } from './policy.mjs'
import { claim, privateHome, request, readJson, saveFile, serve } from './local.mjs'
import { connect, login, httpCall } from './xiaomi.mjs'
import { makeListener } from './speaker.mjs'
import { firstSelection, publicLabel, validateRoute } from './session.mjs'
import { ask, responder } from './bridge.mjs'

const question = '月亮为什么有圆缺？'
const answer = '月球绕地球运行，我们看见的受光面大小随之变化。'
const route = { provider: 'demo', model: 'tiny' }
const native = [{ type: 'TTS', tts: { text: answer } }]
const failed = [{ type: 'LLM', llm: { answer: '对不起，我不知道这个问题的答案。' } }]
const turn = { stamp: 5000, query: question, answers: failed }
const askDoc = { type: 'ask', question }
const reply = { state: 'ok', answer }
const signal = () => new AbortController().signal

test('default is opt-in by prefix, supplemental mode is limited to knowledge patterns', () => {
  assert.equal(classify(question), null)
  for (const prefix of ['问管家，', '请问管家 ', '家庭管家：']) {
    assert.deepEqual(classify(prefix + question), { question, explicit: true })
  }
  assert.deepEqual(classify(question, true), { question, explicit: false })
  for (const text of ['今天适合去散步吗？', '这是一次测试。', '帮我买东西', '播放一首歌']) {
    assert.equal(classify(text, true), null)
  }
})

test('privacy and command filters also apply after an explicit prefix', () => {
  for (const value of [
    '我家现在几度',
    '客 厅为什么很冷',
    '我的名字是什么',
    '明天提醒我买菜',
    '请记住这个地址',
    '打开台灯',
    '把音量调高',
    '电话 １ ２ ３ ４ ５ ６',
    '密码是什么',
    'a@b.invalid',
    '密\u200b钥',
    'api_key=test',
    '用户\n名',
    'https://example.org',
    '012-345-678',
    '一二三四五六',
    'A'.repeat(241),
    '<speak>语音</speak>',
  ]) {
    assert.equal(safeQuestion(value), false, value)
    assert.equal(classify('问管家，' + value, true), null)
  }
  for (const value of [
    '<think>推理</think>',
    '小爱同学开灯',
    '小 爱 小 爱',
    'http://example.org',
    '验证码是三四五六',
    '含有\u0000字符',
    '一'.repeat(161),
    '',
  ]) {
    assert.equal(safeAnswer(value), false, value)
  }
})

test('native detection ignores echoed questions, failures and unrelated fields', () => {
  assert.ok(answered(native, question))
  assert.ok(answered([{ type: 'TTS', tts: { text: '木星。' } }], '太阳系最大的行星是什么？'))
  assert.ok(!answered([{ type: 'TTS', tts: { text: '好的' } }], question))
  assert.ok(answered([{ type: 'LLM', llm: { payload: [{ text: answer }] } }], question))
  assert.ok(!answered(failed, question))
  assert.ok(!answered([{ type: 'TTS', tts: { text: question } }], question))
  assert.ok(!answered([{ type: 'TTS', tts: { query: answer, url: answer } }], question))
  assert.ok(!answered([{ type: 'ACTION', tts: { text: answer } }], question))
  assert.ok(!answered([{ type: 'TTS', tts: { text: '请稍等，正在查询答案。' } }], question))
})

function fixture(options = {}) {
  let time = 4000
  let row = turn
  const asked = [],
    spoken = []
  const speaker = { latest: async () => row, speak: async (text) => spoken.push(text) }
  const tick = makeListener({
    supplement: true,
    now: () => time,
    wait: async () => {},
    ask: async (text) => {
      asked.push(text)
      return reply
    },
    ...options,
  })
  time = 5100
  return {
    run: () => tick(speaker),
    asked,
    spoken,
    row: (x) => {
      row = x
    },
    time: (t) => {
      time = t
    },
  }
}

test('only a new complete turn is eligible, even if Xiaomi publishes time before text', async () => {
  const f = fixture()
  f.row({ ...turn, stamp: 3500 })
  assert.equal(await f.run(), 'ignored')
  f.row({ ...turn, query: '' })
  assert.equal(await f.run(), 'pending')
  f.row({ ...turn, stamp: 4500 })
  assert.equal(await f.run(), 'ignored')
  f.row(turn)
  assert.equal(await f.run(), 'submitted')
  assert.equal(await f.run(), 'ignored')
  f.row({ ...turn, stamp: 5500 })
  assert.equal(await f.run(), 'duplicate')
  assert.deepEqual(f.asked, [question])
  assert.deepEqual(f.spoken, [answer])
  f.row({ ...turn, stamp: 100000 })
  assert.equal(await f.run(), 'clock')
  f.time(50000)
  f.row({ ...turn, stamp: 30000 })
  assert.equal(await f.run(), 'late')
})

test('no model call when a native answer is present or appears in the grace period', async () => {
  const f = fixture()
  f.row({ ...turn, answers: native })
  assert.equal(await f.run(), 'native')
  assert.deepEqual(f.asked, [])
  const g = fixture({ wait: async () => g.row({ ...turn, answers: native }) })
  assert.equal(await g.run(), 'native')
  assert.deepEqual(g.asked, [])
})

test('late answer, changed wording, newer instruction and elapsed time cancel TTS', async () => {
  for (const change of [
    (f) => f.row({ ...turn, answers: native }),
    (f) => f.row({ ...turn, query: '新的提问' }),
    (f) => f.row({ ...turn, stamp: 6000 }),
    (f) => f.row(null),
    (f) => f.time(36000),
  ]) {
    let called = 0
    const f = fixture({
      ask: async () => {
        called++
        change(f)
        return reply
      },
    })
    assert.ok(['native', 'cancelled'].includes(await f.run()))
    assert.deepEqual(f.spoken, [])
    assert.equal(called, 1)
  }
})

test('dry run, logout and model errors never produce speech', async () => {
  for (const [args, state] of [
    [{ dryRun: true }, 'eligible'],
    [{ active: async () => false }, 'cancelled'],
    [{ ask: async () => ({ state: 'limit' }) }, 'limit'],
    [{ ask: async () => ({ state: 'ok', answer: '小爱同学，播放音乐' }) }, 'unsafe-answer'],
  ]) {
    const f = fixture(args)
    assert.equal(await f.run(), state)
    assert.deepEqual(f.spoken, [])
    assert.deepEqual(f.asked, [])
  }
})

test('explicit invocation sends the stripped question alone and does not silence native playback', async () => {
  const f = fixture({ supplement: false })
  f.row({ ...turn, query: '问管家，' + question, answers: native })
  assert.equal(await f.run(), 'submitted')
  assert.deepEqual(f.asked, [question])
  assert.deepEqual(f.spoken, [answer])
})

test('a failed TTS operation is not replayed even if the service returns the same record', async () => {
  const tick = makeListener({ now: () => 4500, ask: async () => reply })
  const speaker = {
    latest: async () => ({ ...turn, query: '问管家，' + question }),
    speak: async () => {
      throw new Error('network')
    },
  }
  await assert.rejects(tick(speaker), /network/)
  assert.equal(await tick(speaker), 'ignored')
})

function fakeLlm() {
  return {
    listProviders: () => [route.provider, 'workbuddy-in-name', 'workbuddy-cn'],
    listModels: async (id) => (id === route.provider ? [{ id: route.model }] : []),
    resolveCallConfig: async (x) => x,
    async *stream(config) {
      assert.equal(config.provider, route.provider)
      assert.equal(config.model, route.model)
      assert.equal(config.tools, undefined)
      assert.deepEqual(config.messages, [{ role: 'user', content: [{ type: 'text', text: question }] }])
      yield { type: 'reasoning-delta', text: 'hidden' }
      yield { type: 'text-delta', text: answer }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
}

test('WorkBuddy preference is explicit, uses a known provider id and never guesses another route', async () => {
  const llm = fakeLlm()
  assert.deepEqual(await validateRoute(llm, route), route)
  assert.equal(await validateRoute(llm, { ...route, model: 'missing' }), null)
  assert.equal(await firstSelection(llm, route, 'workbuddy'), null)
  llm.listModels = async () => [{ id: 'flash' }]
  assert.equal(await firstSelection(llm, route, 'manual'), null)
  assert.deepEqual(await firstSelection(llm, route, 'workbuddy'), {
    provider: 'workbuddy-cn',
    model: 'flash',
  })
  for (const label of ['a@example.org', 'https://example.org', 'user-123456789', 'api_key-value']) {
    assert.equal(publicLabel(label), '')
  }
})

test('incomplete streams, failure payloads and unsuitable answers stay out of speech', async () => {
  assert.equal(await ask(fakeLlm(), route, question, signal()), answer)
  for (const [chunk, message] of [
    [
      {
        type: 'finish',
        reason: { kind: 'failure', failure: { code: 'AUTH_ERROR', message: 'private' } },
      },
      'account',
    ],
    [{ type: 'finish', reason: { kind: 'failure', failure: { code: 'RATE_LIMIT' } } }, 'limit'],
    [{ type: 'finish', reason: { kind: 'tool_calls' } }, 'provider'],
    [{ type: 'text-delta', text: 'partial' }, 'incomplete'],
  ]) {
    await assert.rejects(
      ask(
        {
          async *stream() {
            yield chunk
          },
        },
        route,
        question,
        signal()
      ),
      { message }
    )
  }
  const unsafe = {
    async *stream() {
      yield { type: 'text-delta', text: '<think>私密推理</think>' }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  await assert.rejects(ask(unsafe, route, question, signal()), { message: 'unsafe-answer' })
})

function mockSession() {
  const records = []
  return {
    records,
    selected: true,
    agent: { status: 'idle' },
    route: async () => route,
    refreshSelection: () => route,
    record: async (...values) => records.push(values.slice(0, 3)),
  }
}

test('requests are serialized and rate limited, extra fields and commands never enter the model', async () => {
  const session = mockSession()
  const respond = responder(session, fakeLlm())
  assert.equal((await respond({ ...askDoc, history: [] })).state, 'blocked')
  assert.equal((await respond({ type: 'ask', question: '关灯' })).state, 'blocked')
  const first = respond(askDoc)
  assert.equal((await respond(askDoc)).state, 'busy')
  assert.deepEqual(await first, reply)
  assert.deepEqual(session.records, [[route, question, answer]])
  assert.equal((await respond(askDoc)).state, 'busy')
  assert.deepEqual(await respond({ type: 'status' }), { state: 'ready', ...route })
})

test('changing models during generation discards the stale reply', async () => {
  const session = mockSession()
  const llm = fakeLlm()
  const original = llm.stream
  llm.stream = async function* (config) {
    session.refreshSelection = () => ({ ...route, model: 'other' })
    yield* original(config)
  }
  assert.equal((await responder(session, llm)(askDoc)).state, 'changed')
  assert.deepEqual(session.records, [])
})

test('timeout, busy or unavailable state does not leak upstream errors or write a turn', async () => {
  const session = mockSession()
  const llm = fakeLlm()
  const stream = llm.stream
  llm.stream = async function* (config) {
    await pause(20)
    yield* stream(config)
  }
  assert.equal((await responder(session, llm, { timeout: 4 })(askDoc)).state, 'timeout')
  session.agent.status = 'running'
  assert.equal((await responder(session, llm)(askDoc)).state, 'busy')
  session.route = async () => {
    throw new Error('example confidential account details')
  }
  assert.deepEqual(await responder(session, llm)(askDoc), { state: 'unavailable' })
  assert.deepEqual(session.records, [])
})

test('a disconnected client cannot commit a slow answer or keep the next question busy', async () => {
  const session = mockSession()
  const llm = fakeLlm()
  const stream = llm.stream
  let wake, started
  const waiting = new Promise((resolve) => {
    wake = resolve
  })
  const entered = new Promise((resolve) => {
    started = resolve
  })
  llm.stream = async function* (config) {
    started()
    await waiting
    yield* stream(config)
  }
  const respond = responder(session, llm, { interval: 0 })
  const ctrl = new AbortController()
  const first = respond(askDoc, ctrl.signal)
  await entered
  ctrl.abort()
  assert.equal((await first).state, 'timeout')
  llm.stream = stream
  assert.deepEqual(await respond(askDoc), reply)
  wake()
  await pause(5)
  assert.deepEqual(session.records, [[route, question, answer]])
})

const bytes = (x) => Buffer.from(JSON.stringify(x))
const ok = (data) => ({ status: 200, bytes: bytes({ code: 0, data }), jar: {} })
const device = { hardware: 'LX06', deviceID: 'demo-device', presence: true }
const auth = { userId: '42', serviceToken: 'example-only' }

test('QR flow restricts redirects and returns the speaker service login alone', async () => {
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(600)])
  const initial = { location: 'https://account.xiaomi.com/pass/authorize?sid=micoapi' }
  const challenge = {
    code: 0,
    qr: 'https://account.xiaomi.com/pass/qr/login?demo=1',
    lp: 'https://lp.account.xiaomi.com/lp/demo?test=1',
    timeout: 100,
  }
  const signed = {
    userId: 42,
    ssecurity: 'example',
    nonce: '1',
    location: 'https://api2.mina.mi.com/sts?demo=1',
  }
  const simulated = async (reply, malicious) => {
    const steps = [
      { bytes: bytes(initial) },
      { bytes: bytes({ ...challenge, ...malicious }) },
      { bytes: png },
      { bytes: bytes(reply), jar: {} },
    ]
    if (!reply.ssecurity) steps.push({ bytes: bytes({ code: 0, ...signed }) })
    steps.push({ status: 302, jar: { serviceToken: auth.serviceToken }, bytes: Buffer.alloc(0) })
    let shown = 0
    const result = await login(
      async (img) => {
        assert.deepEqual(img, png)
        shown++
      },
      {
        call: async (host, path, options) => {
          assert.ok(['account.xiaomi.com', 'lp.account.xiaomi.com', 'api2.mina.mi.com'].includes(host))
          if (host === 'api2.mina.mi.com') {
            assert.ok(path.startsWith('/sts?demo=1&clientSign='))
            assert.equal(options.cookies, undefined)
          }
          if (host.startsWith('lp.')) assert.equal(options.cookies, undefined)
          return steps.shift()
        },
      }
    )
    assert.equal(shown, 1)
    assert.deepEqual(result, auth)
    assert.equal(steps.length, 0)
  }
  await simulated(signed)
  await simulated({ userId: 42, passToken: 'temporary' })
  await assert.rejects(
    simulated(signed, { lp: 'https://lp.account.xiaomi.com.invalid/lp/a?b' }),
    /unexpected-origin/
  )
  await assert.rejects(
    simulated(signed, { qr: 'http://account.xiaomi.com/pass/qr/login?foo=1' }),
    /unexpected-origin/
  )
  await assert.rejects(
    simulated({ ...signed, location: 'https://example.org/sts' }),
    /unexpected-origin/
  )
})

test('Xiaomi request guard rejects unsafe hosts and operations before I/O', () => {
  assert.throws(() => httpCall('example.org', '/'), /unexpected-origin/)
  assert.throws(
    () => httpCall('api2.mina.mi.com', '/', { cookies: { userId: 'a\nb' } }),
    /invalid-session/
  )
  assert.throws(
    () => httpCall('api2.mina.mi.com', '/remote/ubus', { form: { method: 'other' } }),
    /invalid-operation/
  )
})

test('discovery does not pick a different, missing, ambiguous or offline speaker', async () => {
  for (const [list, code] of [
    [[], 'no-speaker'],
    [[device, device], 'multiple-speakers'],
    [[{ ...device, presence: false }], 'offline'],
    [[{ ...device, deviceID: 'other' }], 'speaker-changed'],
  ]) {
    await assert.rejects(
      connect({ ...auth, deviceId: device.deviceID }, { call: async () => ok(list) }),
      { message: code }
    )
  }
})

test('latest transcript is scoped to one device and only a bounded TTS call is issued', async () => {
  const calls = []
  let row = { time: turn.stamp, query: question, answers: native, deviceId: device.deviceID }
  const call = async (host, path, options) => {
    calls.push({ host, path, options })
    if (path.startsWith('/admin/')) return ok([device])
    if (path.startsWith('/device_profile/')) return ok(JSON.stringify({ records: [row] }))
    return ok({ code: 0 })
  }
  const speaker = await connect(auth, { call })
  assert.deepEqual(await speaker.latest(), { ...turn, answers: native })
  assert.equal(calls[1].host, 'userprofile.mina.mi.com')
  assert.match(calls[1].path, /limit=1/)
  assert.equal(calls[1].options.cookies.deviceId, device.deviceID)
  row = { ...row, deviceId: 'other' }
  await assert.rejects(speaker.latest(), /speaker-changed/)
  await assert.rejects(speaker.speak('小爱同学'), /unsafe-answer/)
  await speaker.speak(answer)
  const actions = calls.filter((c) => c.options.form)
  assert.equal(actions.length, 1)
  assert.equal(actions[0].path, '/remote/ubus')
  assert.equal(actions[0].options.form.method, 'text_to_speech')
  assert.equal(actions[0].options.form.deviceId, device.deviceID)
  assert.equal(JSON.parse(actions[0].options.form.message).text, '管家回答，' + answer)
})

async function sandbox(t) {
  const home = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'xiaoai-test-')))
  t.after(() => fs.rm(home, { recursive: true, force: true }))
  return privateHome(home)
}

test('private state never follows a link or replaces an existing session on first use', async (t) => {
  const home = await sandbox(t)
  const path = join(home, 'binding.json')
  await saveFile(path, '{"v":1}', true)
  await assert.rejects(saveFile(path, '{"v":2}', true), { code: 'EEXIST' })
  assert.deepEqual(await readJson(path), { v: 1 })
  await saveFile(path, '{"v":3}')
  assert.deepEqual(await readJson(path), { v: 3 })
  const link = join(home, 'link.json')
  await fs.link(path, link)
  await assert.rejects(readJson(link), /unsafe-file/)
  await fs.unlink(link)
  if (process.getuid) {
    await fs.symlink(path, link)
    await assert.rejects(readJson(link), /unsafe-file/)
    assert.equal((await fs.stat(path)).mode & 0o077, 0)
    await fs.chmod(path, 0o644)
    await assert.rejects(readJson(path), /unsafe-file/)
    await fs.chmod(home, 0o755)
    await assert.rejects(privateHome(home), /private-directory-required/)
    await fs.chmod(home, 0o700)
  }
})

test('only one listener or login may use the binding at a time', async (t) => {
  const home = await sandbox(t)
  const release = await claim(home, 'listener.json')
  await assert.rejects(claim(home, 'listener.json'), /already-running/)
  await release()
  const again = await claim(home, 'listener.json')
  await again()
})

const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url))
async function runCli(home, args, stdin = '') {
  const child = spawn(process.execPath, [cli, ...args], {
    cwd: home,
    env: { ...process.env, DSH_XIAOAI_DIR: home },
    windowsHide: true,
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (x) => {
      output += x
    })
  child.stdin.end(stdin)
  const [code] = await once(child, 'close')
  return { code, output }
}

test('local IPC and the actual CLI perform a text round trip with no speaker account', async (t) => {
  const home = await sandbox(t)
  const session = mockSession()
  const stop = await serve(home, responder(session, fakeLlm()))
  try {
    assert.deepEqual(await request(home, { type: 'status' }), { state: 'ready', ...route })
    const status = await runCli(home, ['status'])
    assert.equal(status.code, 0)
    assert.match(status.output, /demo \/ tiny/)
    const result = await runCli(home, ['ask'], question + '\n')
    assert.equal(result.code, 0)
    assert.ok(result.output.includes(answer))
    assert.deepEqual(session.records, [[route, question, answer]])
    assert.deepEqual(await fs.readdir(home).then((xs) => xs.filter((x) => !x.endsWith('.sock'))), [
      'endpoint.json',
    ])
    await assert.rejects(
      serve(home, () => {}),
      /already-running/
    )
  } finally {
    await stop()
  }
  const status = await runCli(home, ['status'])
  assert.equal(status.code, 1)
  assert.match(status.output, /not-connected/)
})

test('logout deletes only the local speaker login and temporary QR image', async (t) => {
  const home = await sandbox(t)
  const session = join(home, 'session.json')
  await saveFile(session, '{"keep":true}')
  await saveFile(join(home, 'speaker.json'), JSON.stringify(auth))
  await saveFile(join(home, 'login.png'), 'temporary')
  const result = await runCli(home, ['logout'])
  assert.equal(result.code, 0)
  assert.ok(!result.output.includes(auth.serviceToken))
  assert.deepEqual(await fs.readdir(home), ['session.json'])
  assert.deepEqual(await readJson(session), { keep: true })
})
