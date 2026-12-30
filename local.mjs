// Shared only by the plugin and the CLI under the same operating-system account.
// No TCP port. Only the DSH host reads its provider configuration.
import { constants, promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { createConnection, createServer } from 'node:net'
import { once } from 'node:events'

const random = () => randomBytes(24).toString('hex')
const isKey = (value) => typeof value === 'string' && /^[0-9a-f]{48}$/.test(value)
const isPrivate = (stat) => !process.getuid || (stat.uid === process.getuid() && !(stat.mode & 0o077))
const CONNECT = 'endpoint.json'
const MAX_FRAME = 8192

export async function privateHome(override = process.env.DSH_XIAOAI_DIR) {
  const base = override || join(homedir(), '.dsh-xiaoai')
  if (!isAbsolute(base)) throw new Error('absolute-path-required')
  const dir = resolve(base)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  const stat = await fs.lstat(dir)
  if (!stat.isDirectory() || !isPrivate(stat) || (await fs.realpath(dir)) !== dir) {
    throw new Error('private-directory-required')
  }
  return dir
}

// File names below are constants, never derived from a spoken question.
export async function saveFile(path, bytes, create = false) {
  const temp = path + '.' + random()
  const file = await fs.open(temp, 'wx', 0o600)
  try {
    try {
      await file.writeFile(bytes)
      await file.sync()
    } finally {
      await file.close()
    }
    if (create) await fs.link(temp, path)
    else await fs.rename(temp, path)
  } finally {
    await fs.unlink(temp).catch(() => {})
  }
}

export async function readJson(path) {
  let file
  try {
    const info = await fs.lstat(path)
    if (!info.isFile() || !isPrivate(info) || info.nlink !== 1) throw new Error('unsafe-file')
    file = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = await file.stat()
    if (
      !stat.isFile() ||
      !isPrivate(stat) ||
      stat.nlink !== 1 ||
      stat.ino !== info.ino ||
      stat.dev !== info.dev ||
      stat.size > 16384
    ) {
      throw new Error('unsafe-file')
    }
    return JSON.parse(await file.readFile('utf8'))
  } finally {
    await file?.close()
  }
}

// Never clear another live process's lock. A reused PID fails closed.
export async function claim(home, filename, extra = {}) {
  const path = join(home, filename)
  const mine = { ...extra, pid: process.pid, instance: random() }
  const write = () => saveFile(path, JSON.stringify(mine), true)
  try {
    await write()
  } catch (e) {
    if (e.code !== 'EEXIST') throw e
    const old = await readJson(path)
    if (!isKey(old?.instance) || !Number.isSafeInteger(old.pid) || old.pid < 1) {
      throw new Error('invalid-lock')
    }
    try {
      process.kill(old.pid, 0)
      throw new Error('already-running')
    } catch (err) {
      if (err.code !== 'ESRCH') throw new Error('already-running')
    }
    // Serialise stale-lock recovery across simultaneous process starts.
    const guard = path + '.recover'
    const owner = await fs.open(guard, 'wx', 0o600)
    try {
      if ((await readJson(path)).instance !== old.instance) throw new Error('already-running')
      await fs.unlink(path)
      await write()
    } finally {
      await owner.close()
      await fs.unlink(guard).catch(() => {})
    }
  }
  return async () => {
    if ((await readJson(path)).instance === mine.instance) await fs.unlink(path)
  }
}

function address(home, id) {
  if (!isKey(id)) throw new Error('invalid-endpoint')
  if (process.platform === 'win32') return '\\\\.\\pipe\\dsh-xiaoai-' + id
  const path = join(home, id.slice(0, 20) + '.sock')
  if (Buffer.byteLength(path) > 100) throw new Error('shorter-path-required')
  return path
}

function frames(socket, onFrame) {
  let buffer = ''
  socket.setEncoding('utf8')
  socket.setTimeout(25000, () => socket.destroy())
  socket.on('data', (data) => {
    buffer += data
    if (Buffer.byteLength(buffer) > MAX_FRAME) return socket.destroy()
    for (;;) {
      const end = buffer.indexOf('\n')
      if (end < 0) return
      let doc
      try {
        doc = JSON.parse(buffer.slice(0, end))
      } catch {
        return socket.destroy()
      }
      buffer = buffer.slice(end + 1)
      onFrame(doc)
      if (socket.destroyed) return
    }
  })
}

const frame = (value) => JSON.stringify(value) + '\n'

// A random address and two independent secrets restrict the local pipe. Never
// transmit the question until the other end has proved it owns the host key.
export async function serve(home, handler) {
  const endpoint = { address: random(), host: random(), client: random() }
  const path = address(home, endpoint.address)
  const release = await claim(home, CONNECT, endpoint)
  const sockets = new Set()
  const server = createServer((socket) => {
    sockets.add(socket)
    const abort = new AbortController()
    const deadline = setTimeout(() => socket.destroy(), 25000)
    socket.on('error', () => socket.destroy())
    socket.once('close', () => {
      clearTimeout(deadline)
      sockets.delete(socket)
      abort.abort()
    })
    let stage = 0
    frames(socket, (doc) => {
      if (stage === 0 && doc?.client === endpoint.client) {
        stage = 1
        socket.write(frame({ host: endpoint.host }))
      } else if (stage === 1) {
        stage = 2
        Promise.resolve()
          .then(() => handler(doc, abort.signal))
          .then(
            (reply) => socket.end(frame(reply)),
            () => socket.end(frame({ state: 'unavailable' }))
          )
      } else socket.destroy()
    })
  })
  server.maxConnections = 16
  try {
    server.listen(path)
    await once(server, 'listening')
  } catch (error) {
    server.close()
    await release()
    throw error
  }
  server.unref()
  return async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise((resolve) => server.close(resolve))
    await release()
  }
}

export async function request(home, query, signal) {
  signal?.throwIfAborted()
  const endpoint = await readJson(join(home, CONNECT))
  if (!isKey(endpoint?.client) || !isKey(endpoint?.host)) throw new Error('invalid-endpoint')
  const path = address(home, endpoint.address)
  return new Promise((resolve, reject) => {
    const socket = createConnection({ path, signal })
    const deadline = setTimeout(() => socket.destroy(), 26000)
    const failed = () => reject(new Error('not-connected'))
    socket.once('error', failed)
    socket.once('close', () => {
      clearTimeout(deadline)
      failed()
    })
    socket.once('connect', () => socket.write(frame({ client: endpoint.client })))
    let trusted = false
    frames(socket, (doc) => {
      if (!trusted) {
        if (signal?.aborted || doc?.host !== endpoint.host) return socket.destroy()
        trusted = true
        socket.write(frame(query))
      } else {
        resolve(doc)
        socket.destroy()
      }
    })
  })
}
