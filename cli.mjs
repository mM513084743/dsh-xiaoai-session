#!/usr/bin/env node
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { setTimeout as pause } from 'node:timers/promises'
import { claim, privateHome, readJson, request, saveFile } from './local.mjs'
import { safeQuestion, safeAnswer } from './policy.mjs'
import { login, connect } from './xiaomi.mjs'
import { makeListener } from './speaker.mjs'

const HELP = [
  'dsh-xiaoai  ·  小爱音箱语音问答  ·  LX06',
  '  status                         查看 DSH 会话和模型，不访问小米',
  '  ask                            从标准输入读一行，测试一次文字问答，不播报',
  '  login                          用本人小米账号扫码，绑定唯一一台 LX06',
  '  listen [--supplement] [--dry-run]  读取最新识别记录，按 Ctrl+C 停止',
  '  logout                         清除本地音箱凭据',
  '',
  '默认只接“问管家”或“家庭管家”开头的问题。',
  '--supplement 也处理部分无前缀知识问题，小爱已经回答时尽量跳过。',
  '--dry-run 只做本地判断，不发给模型，不播报。',
  '问答使用 DSH 所选模型，可能计费。请先阅读 README 中的数据说明。',
].join('\n')

const hints = {
  ready: 'DSH 已连接',
  loading: '会话启动中，请稍后重试',
  select: '在 DSH 的「小爱音箱 · 语音问答」会话下方选择模型',
  provider: '请检查所选提供商和模型是否可用',
  account: '请在 DSH 检查提供商账号',
  limit: '请在 DSH 检查模型额度和限流',
  archived: '专用会话已归档，请在 DSH 恢复它',
  session: '请检查当前 DSH 配置和会话绑定',
  binding: '本地会话绑定异常，请查阅 README',
  storage: 'DSH 未成功保存会话',
  busy: '会话正忙，请稍后重试',
  changed: '会话或模型已变化，本次结果已丢弃',
  blocked: '已跳过可能涉及隐私或操作的提问',
  incomplete: '尚未取得完整回答',
  'unsafe-answer': '回答不适合语音播报，已跳过',
  timeout: '本次问答超时',
  unavailable: '无法完成请求，请检查 DSH 和本地状态目录',
  'not-connected': '未连接到插件，请确认 DSH Web、运行账号和状态目录',
  'network-timeout': '小米接口超时',
  network: '无法连接小米服务',
  rejected: '小米拒绝了请求',
  'bad-response': '小米返回的格式不受支持',
  'unexpected-origin': '登录地址不在允许范围内，已停止',
  'login-needed': '请运行 login 重新扫码',
  'login-image': '未取得有效二维码',
  'qr-expired': '二维码已过期，请重新运行 login',
  'no-speaker': '账号下没有找到 LX06',
  'multiple-speakers': '发现多台 LX06，已停止，避免误播',
  'speaker-changed': '音箱不匹配，已停止，请核对账号和设备',
  offline: '音箱离线',
  'tts-rejected': '小米未接受播报',
  'already-running': '相同服务正在运行，请勿重复启动',
  'private-directory-required': '请使用本账号独享的真实目录，Unix 权限应为 0700',
  'absolute-path-required': 'DSH_XIAOAI_DIR 需要绝对路径',
  'shorter-path-required': '请给 DSH_XIAOAI_DIR 设置更短的绝对路径',
  'unsafe-file': '本地文件不是独占普通文件，已停止',
  'invalid-lock': '请检查状态目录中的进程锁',
  'invalid-endpoint': '本地连接信息无效',
  native: '检测到小爱已回答，已跳过',
  eligible: '这条提问符合转发条件，试运行未发送',
  submitted: '小米已接收播报请求',
  cancelled: '记录已变化或超时，已取消',
  clock: '请检查系统时钟',
  late: '跳过过期记录',
  duplicate: '跳过重复提问',
}
function report(state) {
  const code = Object.hasOwn(hints, state) ? state : 'unavailable'
  console.log('[' + code + '] ' + hints[code])
}

async function bridge(home, doc, signal) {
  try {
    return await request(home, doc, signal)
  } catch {
    return { state: 'not-connected' }
  }
}

async function oneLine(signal) {
  const terminal = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return (await terminal.question('问题 > ', { signal })).trim()
  } finally {
    terminal.close()
  }
}

async function pair(home, file, signal) {
  const release = await claim(home, 'listener.json')
  const qr = join(home, 'login.png')
  let saved = false
  try {
    const auth = await login(
      async (png) => {
        await saveFile(qr, png)
        saved = true
        console.log('请在本机打开以下临时图片，用小米账号扫码确认。二维码请勿转发。')
        console.log(qr)
      },
      { signal }
    )
    const { deviceId } = await connect(auth, { signal })
    await saveFile(file, JSON.stringify({ ...auth, deviceId }))
    console.log('已绑定唯一一台 LX06。只在运行 listen 时读取识别记录。')
  } finally {
    if (saved) await fs.unlink(qr).catch(() => {})
    await release()
  }
}

async function readSpeaker(file) {
  try {
    const doc = await readJson(file)
    if (!doc?.deviceId || !doc.userId || !doc.serviceToken) throw new Error()
    return doc
  } catch {
    throw new Error('login-needed')
  }
}

async function listen(home, file, args, signal) {
  const dryRun = args.includes('--dry-run')
  const supplement = args.includes('--supplement')
  if (!dryRun) {
    const { state } = await bridge(home, { type: 'status' }, signal)
    if (state !== 'ready') throw new Error(state)
  }
  const release = await claim(home, 'listener.json')
  try {
    const auth = await readSpeaker(file)
    const active = async () => {
      const current = await readSpeaker(file)
      if (
        auth.userId !== current.userId ||
        auth.serviceToken !== current.serviceToken ||
        auth.deviceId !== current.deviceId
      )
        throw new Error('speaker-changed')
      return !signal.aborted
    }
    const tick = makeListener({
      supplement,
      dryRun,
      active,
      signal,
      ask: (question) => bridge(home, { type: 'ask', question }, signal),
    })
    console.log(
      (dryRun ? '试运行' : '语音问答') +
        (supplement ? ' · 补答模式' : ' · 指定前缀模式') +
        ' · 按 Ctrl+C 停止'
    )
    let speaker,
      previous = '',
      failures = 0,
      until = 0
    while (await active()) {
      try {
        if (!speaker || Date.now() >= until) {
          speaker = await connect(auth, { signal })
          until = Date.now() + 300000
        }
        const state = await tick(speaker)
        if (
          !['empty', 'pending', 'ignored'].includes(state) &&
          (previous !== state || ['eligible', 'submitted', 'native'].includes(state))
        )
          report(state)
        previous = state
        failures = 0
      } catch (error) {
        if (signal.aborted) break
        if (!['network', 'network-timeout', 'offline'].includes(error.message)) throw error
        speaker = undefined
        if (!failures) report(error.message)
        failures++
      }
      await pause(Math.min(60000, 2500 * 2 ** Math.min(failures, 5)), undefined, { signal })
    }
  } finally {
    await release()
  }
}

async function main([command, ...args], signal) {
  if (!command || ['help', '-h', '--help'].includes(command)) return console.log(HELP)
  if (
    !['status', 'ask', 'login', 'listen', 'logout'].includes(command) ||
    args.some((arg) => command !== 'listen' || !['--supplement', '--dry-run'].includes(arg))
  ) {
    console.error(HELP)
    process.exitCode = 2
    return
  }
  const home = await privateHome()
  const file = join(home, 'speaker.json')
  if (command === 'login') return pair(home, file, signal)
  if (command === 'listen') return listen(home, file, args, signal)
  if (command === 'logout') {
    const release = await claim(home, 'listener.json')
    try {
      for (const path of [file, join(home, 'login.png')]) {
        try {
          await fs.unlink(path)
        } catch (e) {
          if (e.code !== 'ENOENT') throw e
        }
      }
      console.log('本地凭据已清除。小米授权和 DSH 会话需在各自应用中管理。')
    } finally {
      await release()
    }
    return
  }
  const status = await bridge(home, { type: 'status' }, signal)
  if (status.state !== 'ready') throw new Error(status.state)
  if (command === 'status') {
    report(status.state)
    console.log(status.provider, '/', status.model)
    return
  }
  const question = await oneLine(signal)
  if (!safeQuestion(question)) throw new Error('blocked')
  const result = await bridge(home, { type: 'ask', question }, signal)
  if (result.state !== 'ok') throw new Error(result.state)
  if (!safeAnswer(result.answer)) throw new Error('unsafe-answer')
  console.log(result.answer)
}

const stop = new AbortController()
for (const event of ['SIGINT', 'SIGTERM']) process.once(event, () => stop.abort())
try {
  await main(process.argv.slice(2), stop.signal)
} catch (error) {
  if (!stop.signal.aborted) {
    report(error?.message)
    process.exitCode = 1
  }
}
