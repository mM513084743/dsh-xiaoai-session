// Optional DSH integration test, isolated from accounts, network and hardware.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, rm, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Conversation, TITLE } from './session.mjs'
import { inject, ask, start } from './bridge.mjs'
import { request } from './local.mjs'

const root = resolve(process.env.DSH_TEST_ROOT || '.')
const req = createRequire(join(root, 'package.json'))
const available = existsSync(
  join(root, 'node_modules/@deepseek-ai/dsh-api-session-controller/package.json')
)
const pkg = (name) => import(pathToFileURL(req.resolve('@deepseek-ai/' + name)))
const sdk = (name) => pkg('dsh-' + name)

test(
  'DSH host lists a waiting session, respects a manual choice and restores two provider turns',
  { skip: available ? false : 'Set DSH_TEST_ROOT to a directory with the DSH test packages' },
  async (t) => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'xiaoai-host-')))
    const cwd = process.cwd()
    const priorEnv = process.env
    const priorFetch = globalThis.fetch
    let ctx
    t.after(async () => {
      try {
        await ctx?.fiber.dispose()
      } finally {
        process.chdir(cwd)
        process.env = priorEnv
        globalThis.fetch = priorFetch
        await rm(home, { recursive: true, force: true })
      }
    })
    process.chdir(home)
    process.env = Object.fromEntries(
      Object.entries(priorEnv).filter(([k]) => /^(windir|systemroot|path|pathext|comspec)$/i.test(k))
    )
    for (const key of [
      'TEMP',
      'TMP',
      'TMPDIR',
      'USERPROFILE',
      'HOME',
      'DSH_HOME',
      'APPDATA',
      'LOCALAPPDATA',
      'XDG_CACHE_HOME',
      'XDG_DATA_HOME',
      'XDG_CONFIG_HOME',
    ])
      process.env[key] = home
    globalThis.fetch = () => assert.fail('network request in offline host test')

    const { Context } = await pkg('cordis')
    const { LlmAdapter } = await sdk('llm')
    const buddy = { provider: 'workbuddy', model: 'demo-flash' }
    const other = { provider: 'other-demo', model: 'small' }
    const ds = { provider: 'deepseek-account', model: 'global-default' }
    const calls = []
    let active = false,
      savedDefaults = 0
    class FakeAdapter extends LlmAdapter {
      listModels(id) {
        return [ds, other, buddy]
          .filter((r) => r.provider === id)
          .map((r) => ({ id: r.model, provider: id, name: r.model }))
      }
      async *stream(config) {
        assert.notEqual(config.provider, ds.provider)
        assert.ok(!config.tools)
        assert.equal(config.messages.length, 1)
        calls.push(config.provider)
        yield { type: 'text-delta', text: '演示回答' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    const folder = join(home, 'history')
    await mkdir(folder)
    async function mount() {
      ctx = new Context()
      const imageLimits = {
        maxImageBytes: 1,
        maxImagesPerMessage: 1,
        maxMessageImageBytes: 1,
        maxImagePixels: 1,
        maxImageDimension: 1,
        mediaTypes: [],
      }
      for (const [key, service] of Object.entries({
        webServer: {},
        tools: {},
        systemPrompt: { variable() {} },
        typertGateway: {},
        workspaceRegistry: { archivedSessionIds: [], list: () => [], workspaces: [] },
        agentDefaultModel: {
          currentSelection: () => ds,
          saveSelection: async () => {
            savedDefaults++
          },
        },
        remoteAccess: { allows: () => true },
        attachments: { imageLimits },
        fileUploads: {
          registerAgentResolver() {
            return () => {}
          },
        },
      }))
        ctx.provide(key, service)
      for (const name of [
        'typert-registry',
        'llm',
        'session-store',
        'session-persistence-jsonl',
        'session-data-persisted',
        'session-projection',
        'session-query',
        'agent',
        'agent-loop',
        'session-title',
        'api-session-controller',
      ]) {
        const entry = await sdk(name)
        const options =
          name === 'session-persistence-jsonl'
            ? { root: folder, compression: 'none' }
            : name === 'session-title'
              ? { fallbackMaxWords: 5, fallbackMaxBytes: 40, maxTitleBytes: 80 }
              : {}
        await ctx.plugin(entry.default ?? entry, options).await()
      }
      ctx.llm.registerAdapter([ds.provider, other.provider], new FakeAdapter())
      if (active) ctx.llm.registerAdapter([buddy.provider], new FakeAdapter())
      for (const key of inject) assert.ok(ctx.get(key), 'missing ' + key)
    }

    await mount()
    const manualHome = join(home, 'manual')
    await mkdir(manualHome)
    const manual = new Conversation(ctx, 'workbuddy', manualHome)
    assert.equal(await manual.route(), null)
    const item = (await ctx.sessionController.list({})).items.find((i) => i.sessionId === manual.id)
    assert.equal(item.blank, false)
    assert.equal(item.projections.values.title, TITLE)
    assert.equal(item.projections.values.modelSelection.next, null)
    assert.deepEqual(calls, [])

    active = true
    ctx.llm.registerAdapter([buddy.provider], new FakeAdapter())
    assert.equal(await manual.route(), null)
    const voice = new Conversation(ctx, 'workbuddy', home)
    assert.deepEqual(await voice.route(), buddy)
    assert.equal(savedDefaults, 0)
    const deliver = async (conversation, question) => {
      const route = await conversation.route()
      const reply = await ask(ctx.llm, route, question, new AbortController().signal)
      await conversation.record(route, question, reply)
    }
    await deliver(voice, '什么是光合作用')
    await ctx.sessionController.selectModel({ sessionId: voice.id, ...other })
    await ctx.sessions.flush(voice.agent.session)
    assert.deepEqual(await voice.route(), other)
    assert.equal(savedDefaults, 1)
    await ctx.fiber.dispose()

    await mount()
    const manualRestart = new Conversation(ctx, 'workbuddy', manualHome)
    assert.equal(await manualRestart.route(), null)
    assert.equal(manualRestart.id, manual.id)
    await ctx.sessionController.selectModel({ sessionId: manualRestart.id, ...buddy })
    assert.deepEqual(await manualRestart.route(), buddy)
    const restart = new Conversation(ctx, 'workbuddy', home)
    assert.deepEqual(await restart.route(), other)
    assert.equal(restart.id, voice.id)
    await deliver(restart, '为什么冬天冷')
    const session = restart.agent.session
    assert.deepEqual(
      session.deriveMessages().map((m) => m.role),
      ['assistant', 'user', 'assistant', 'user', 'assistant']
    )
    assert.deepEqual(
      session
        .snapshotEvents()
        .filter((e) => e.type === 'turn/end')
        .map((e) => e.data.turn),
      [1, 2, 3]
    )
    assert.deepEqual(calls, ['workbuddy', 'other-demo'])
    assert.equal(ctx.agents.turnBoundaryOf(session).lastTurn, 3)

    const stop = await start(ctx, { home })
    try {
      assert.deepEqual(await request(home, { type: 'status' }), { state: 'ready', ...other })
      const reply = await request(home, { type: 'ask', question: '水为什么会结冰？' })
      assert.deepEqual(reply, { state: 'ok', answer: '演示回答' })
      assert.equal(ctx.agents.turnBoundaryOf(session).lastTurn, 4)
      assert.deepEqual(calls, ['workbuddy', 'other-demo', 'other-demo'])
    } finally {
      await stop()
    }
  }
)
