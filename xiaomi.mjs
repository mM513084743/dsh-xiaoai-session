// Optional stock speaker client. Only the CLI imports this module.
// No passwords, no browser cookies, no firmware changes and no arbitrary RPC.
import { request } from 'node:https'
import { randomBytes, createHash } from 'node:crypto'
import { setTimeout as pause } from 'node:timers/promises'
import { safeAnswer } from './policy.mjs'

const ACCOUNT = 'account.xiaomi.com'
const MINA = 'api2.mina.mi.com'
const PROFILE = 'userprofile.mina.mi.com'
const LOGIN_HOST = /^(?:[a-z0-9]+\.)?lp\.account\.xiaomi\.com$/
const USER_AGENT = 'MiHome/6.0.103 (com.xiaomi.mihome; iOS 14.4.0)'
const HARDWARE = 'LX06'
const requestId = () => 'app_ios_' + randomBytes(15).toString('hex')
const valid = (v) =>
  (typeof v === 'string' || Number.isSafeInteger(v)) &&
  /^[A-Za-z0-9%+/=:@._~-]{1,2048}$/.test(String(v))
const good = (code) => code === 0 || code === '0'
const requireThat = (ok, code = 'bad-response') => {
  if (!ok) throw new Error(code)
}

function asJson(bytes) {
  try {
    const value = JSON.parse(bytes.toString('utf8').replace(/^\s*&&&START&&&/, ''))
    requireThat(value && typeof value === 'object' && !Array.isArray(value))
    return value
  } catch {
    throw new Error('bad-response')
  }
}

function checkedUrl(value, allowed) {
  let url
  try {
    url = new URL(value)
  } catch {
    throw new Error('unexpected-origin')
  }
  requireThat(
    url.protocol === 'https:' &&
      !url.port &&
      !url.username &&
      !url.password &&
      !url.hash &&
      !url.pathname.startsWith('//') &&
      allowed(url),
    'unexpected-origin'
  )
  return url
}

export function httpCall(host, path, { cookies = {}, form, timeout = 9000, signal } = {}) {
  const polling = LOGIN_HOST.test(host) && path.startsWith('/lp/') && !Object.keys(cookies).length
  requireThat([ACCOUNT, MINA, PROFILE].includes(host) || polling, 'unexpected-origin')
  requireThat(
    /^\/(?!\/)/.test(path) &&
      Object.entries(cookies).every(
        ([key, value]) =>
          /^(userId|deviceId|serviceToken|passToken|sdkVersion)$/.test(key) && valid(value)
      ),
    'invalid-session'
  )
  const headers = { 'User-Agent': USER_AGENT }
  if (Object.keys(cookies).length)
    headers.Cookie = Object.entries(cookies)
      .map(([k, v]) => k + '=' + v)
      .join('; ')
  let body
  if (form) {
    requireThat(
      host === MINA &&
        path === '/remote/ubus' &&
        form.method === 'text_to_speech' &&
        form.path === 'mibrain',
      'invalid-operation'
    )
    body = new URLSearchParams(form).toString()
    headers['Content-Type'] = 'application/x-www-form-urlencoded'
    headers['Content-Length'] = Buffer.byteLength(body)
  }
  const deadline = AbortSignal.timeout(timeout)
  const cancel = signal ? AbortSignal.any([signal, deadline]) : deadline
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error(deadline.aborted ? 'network-timeout' : 'network'))
    const req = request(
      {
        hostname: host,
        path,
        method: form ? 'POST' : 'GET',
        headers,
        signal: cancel,
        rejectUnauthorized: true,
      },
      (res) => {
        // STS may set the service cookie on a 302. Never follow the redirect.
        if (res.statusCode !== 200 && res.statusCode !== 302) {
          res.destroy()
          reject(new Error([401, 403].includes(res.statusCode) ? 'login-needed' : 'network'))
          return
        }
        const jar = {}
        for (const raw of res.headers['set-cookie'] ?? []) {
          const match = /^(passToken|serviceToken)=([^;]+)/.exec(raw)
          if (match && valid(match[2])) jar[match[1]] = match[2]
        }
        let size = 0
        const chunks = []
        res.on('error', fail)
        res.on('data', (chunk) => {
          size += chunk.length
          if (size > 524288) {
            reject(new Error('bad-response'))
            res.destroy()
          } else chunks.push(chunk)
        })
        res.on('end', () => resolve({ bytes: Buffer.concat(chunks), jar, status: res.statusCode }))
      }
    )
    req.on('error', fail)
    req.end(body)
  })
}

async function exchange(data, userId, call, signal) {
  requireThat(
    String(data.userId) === userId && valid(data.ssecurity) && valid(data.nonce),
    'login-needed'
  )
  const target = checkedUrl(data.location, (url) => url.hostname === MINA)
  // The standard micoapi STS exchange expects this exact clientSign format.
  const proof = 'nonce=' + data.nonce + '&' + data.ssecurity
  const sign = createHash('sha1').update(proof).digest('base64')
  const path =
    target.pathname +
    target.search +
    (target.search ? '&' : '?') +
    'clientSign=' +
    encodeURIComponent(sign)
  const { jar } = await call(MINA, path, { signal })
  requireThat(valid(jar.serviceToken), 'login-needed')
  return { userId, serviceToken: jar.serviceToken }
}

// Only a service-scoped token survives the QR flow. If Xiaomi expires it, the
// owner explicitly signs in again. The broader login cookie is never saved.
export async function login(show, { call = httpCall, signal, now = Date.now, wait = pause } = {}) {
  const deviceId = randomBytes(8).toString('hex')
  const initial = asJson(
    (
      await call(ACCOUNT, '/pass/serviceLogin?_json=true&sid=micoapi&_locale=zh_CN', {
        cookies: { deviceId, sdkVersion: '3.9' },
        signal,
      })
    ).bytes
  )
  const start = checkedUrl(
    initial.location,
    (u) => u.hostname === ACCOUNT && u.searchParams.get('sid') === 'micoapi'
  )
  const params = start.searchParams
  for (const [key, value] of Object.entries({
    theme: '',
    bizDeviceType: '',
    _hasLogo: 'false',
    _qrsize: '270',
    _dc: String(now()),
  }))
    params.set(key, value)
  const data = asJson((await call(ACCOUNT, '/longPolling/loginUrl?' + params, { signal })).bytes)
  requireThat(good(data.code), 'login-needed')
  const qr = checkedUrl(
    data.qr,
    (u) => u.hostname === ACCOUNT && u.pathname === '/pass/qr/login' && u.search
  )
  const lp = checkedUrl(
    data.lp,
    (u) => LOGIN_HOST.test(u.hostname) && u.pathname.startsWith('/lp/') && u.search
  )
  const png = (await call(ACCOUNT, qr.pathname + qr.search, { signal })).bytes
  requireThat(
    png.length > 512 &&
      png.length <= 32768 &&
      png.subarray(0, 8).toString('hex') === '89504e470d0a1a0a',
    'login-image'
  )
  const expires = now() + 1000 * Math.min(150, Math.max(1, (Number(data.timeout) || 150) - 5))
  await show(png)
  while (now() < expires) {
    signal?.throwIfAborted()
    let poll
    try {
      poll = await call(lp.hostname, lp.pathname + lp.search, {
        timeout: Math.max(1, Math.min(25000, expires - now())),
        signal,
      })
    } catch (error) {
      if (error.message === 'network-timeout') continue
      throw error
    }
    if (now() >= expires) break
    const reply = asJson(poll.bytes)
    if (!reply.userId) {
      if (![0, '0', undefined, null, 70016].includes(reply.code)) break
      await wait(900, undefined, { signal })
      continue
    }
    const userId = String(reply.userId)
    requireThat(/^\d{1,24}$/.test(userId), 'login-needed')
    if (reply.location && reply.ssecurity && reply.nonce != null) {
      try {
        return await exchange(reply, userId, call, signal)
      } catch (e) {
        if (e.message !== 'login-needed') throw e
      }
    }
    const passToken = reply.passToken || poll.jar.passToken
    requireThat(valid(passToken), 'login-needed')
    const signed = asJson(
      (
        await call(ACCOUNT, '/pass/serviceLogin?sid=micoapi&_json=true', {
          cookies: { userId, deviceId, passToken, sdkVersion: '3.9' },
          signal,
        })
      ).bytes
    )
    requireThat(good(signed.code), 'login-needed')
    return exchange(signed, userId, call, signal)
  }
  throw new Error('qr-expired')
}

async function dataOf(call, host, path, options) {
  const { bytes, status } = await call(host, path, options)
  if (status === 302 || /^\s*</.test(bytes.toString('utf8', 0, 50))) throw new Error('login-needed')
  const reply = asJson(bytes)
  if (
    ['401', '403', '70016', '-6', '-9'].includes(String(reply.code)) ||
    (!good(reply.code) && /auth/i.test(String(reply.message)))
  )
    throw new Error('login-needed')
  requireThat(good(reply.code), 'rejected')
  return reply.data
}

export async function connect(auth, { call = httpCall, signal } = {}) {
  requireThat(
    typeof auth?.userId === 'string' &&
      /^\d{1,24}$/.test(auth.userId) &&
      typeof auth.serviceToken === 'string' &&
      valid(auth.serviceToken),
    'login-needed'
  )
  const cookies = { userId: auth.userId, serviceToken: auth.serviceToken }
  const devices = await dataOf(call, MINA, '/admin/v2/device_list?master=0&requestId=' + requestId(), {
    cookies,
    signal,
  })
  requireThat(Array.isArray(devices))
  const speakers = devices.filter((d) => d?.hardware === HARDWARE)
  requireThat(speakers.length === 1, speakers.length ? 'multiple-speakers' : 'no-speaker')
  const speaker = speakers[0]
  requireThat(valid(speaker.deviceID), 'no-speaker')
  const deviceId = String(speaker.deviceID)
  if (auth.deviceId !== undefined) requireThat(auth.deviceId === deviceId, 'speaker-changed')
  requireThat(![false, 'offline', 'offline_device'].includes(speaker.presence), 'offline')

  return {
    deviceId,
    async latest() {
      const params = new URLSearchParams({
        source: 'dialogu',
        hardware: HARDWARE,
        timestamp: String(Date.now()),
        limit: '1',
      })
      const raw = await dataOf(call, PROFILE, '/device_profile/v2/conversation?' + params, {
        cookies: { ...cookies, deviceId },
        signal,
      })
      if (raw === null || raw === '') return null
      const data = typeof raw === 'string' ? asJson(raw) : raw
      if (['401', '403', '70016'].includes(String(data?.code))) throw new Error('login-needed')
      requireThat((data?.code == null || good(data.code)) && Array.isArray(data?.records))
      if (!data.records.length) return null
      const row = data.records[0]
      requireThat(row && typeof row === 'object')
      for (const field of ['deviceId', 'deviceID']) {
        if (row[field] != null) requireThat(String(row[field]) === deviceId, 'speaker-changed')
      }
      const stamp = Number(row.time)
      const query = row.query ?? ''
      requireThat(Number.isSafeInteger(stamp) && stamp > 0 && typeof query === 'string')
      return { stamp, query, answers: Array.isArray(row.answers) ? row.answers.slice(0, 4) : [] }
    },
    async speak(answer) {
      requireThat(safeAnswer(answer), 'unsafe-answer')
      const form = {
        deviceId,
        path: 'mibrain',
        method: 'text_to_speech',
        requestId: requestId(),
        message: JSON.stringify({ text: '管家回答，' + answer }),
      }
      const result = await dataOf(call, MINA, '/remote/ubus', { cookies, form, signal })
      requireThat(result?.code == null || good(result.code), 'tts-rejected')
    },
  }
}
