import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { logEvent } from './diagnostics.mjs'

const hour = 3600_000
const retention = 30 * 24 * hour
const extensions = {
  'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp',
  'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'video/mp4': 'mp4',
}

function decode(media) {
  if (!media || typeof media.data !== 'string' || !media.data) return null
  const bytes = Buffer.from(media.data, 'base64')
  if (!bytes.length || bytes.toString('base64') !== media.data) return null
  const type = String(media.mimetype ?? '').split(';')[0].trim().toLowerCase()
  const mimeType = /^[a-z0-9.+_-]+\/[a-z0-9.+_-]+$/.test(type) ? type : 'application/octet-stream'
  const name = String(media.filename ?? '').split(/[\\/]/).pop()
    .replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069:*?"<>|]/g, '').trim().replace(/^\.+/, '').slice(0, 200)
  const filename = name || `attachment.${extensions[mimeType] ?? 'bin'}`
  return { bytes, filename, mimeType, size: bytes.length }
}

export function openAttachments(dir, logger, { maxBytes = 512 * 1024 ** 2, now = Date.now, interval = hour } = {}) {
  const root = join(dir, 'attachments')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(join(dir, 'attachments.sqlite'))
  db.exec(`PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS files (
    key TEXT PRIMARY KEY, filename TEXT, mimeType TEXT, size INTEGER, accessed INTEGER, recency INTEGER
  );
  CREATE TABLE IF NOT EXISTS attachment_links (
    key TEXT PRIMARY KEY REFERENCES files(key) ON DELETE CASCADE,
    resourceId TEXT UNIQUE NOT NULL, chatId TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS files_lru ON files(accessed, recency)`)
  const lookup = db.prepare('SELECT * FROM files WHERE key = ?')
  const byResource = db.prepare('SELECT key, chatId FROM attachment_links WHERE resourceId = ?')
  const byKey = db.prepare('SELECT resourceId FROM attachment_links WHERE key = ?')
  function link(key, chatId) {
    if (!lookup.get(key)) return undefined
    const existing = byKey.get(key)
    if (existing) return existing.resourceId
    const resourceId = randomUUID()
    db.prepare('INSERT INTO attachment_links VALUES (?, ?, ?)').run(key, resourceId, chatId)
    return resourceId
  }

  let sequence = db.prepare('SELECT max(recency) AS last FROM files').get().last ?? 0
  let closed = false
  let queue = Promise.resolve()
  const pending = new Map()
  const warn = phase => logEvent(logger, 'attachment_cache', { phase, outcome: 'failed' }, 'warn')

  // Serialize disk changes within a profile. Browser downloads run outside this queue.
  function enqueue(work) {
    const result = queue.then(work)
    queue = result.catch(() => {})
    return result
  }

  async function remove(key) {
    await rm(join(root, key), { force: true })
    db.prepare('DELETE FROM files WHERE key = ?').run(key)
  }

  async function prune(incoming = 0) {
    let total = db.prepare('SELECT coalesce(sum(size), 0) AS total FROM files').get().total
    const cutoff = now() - retention
    let removed = 0
    for (const row of db.prepare('SELECT key, size, accessed FROM files ORDER BY accessed, recency').all()) {
      if (row.accessed > cutoff && total + incoming <= maxBytes) break
      await remove(row.key)
      total -= row.size
      removed++
    }
    if (removed) logEvent(logger, 'attachment_eviction', { removed, remaining_bytes: total })
  }

  function cleanup() {
    return enqueue(async () => {
      // Recover interrupted writes, including a crash between rename and metadata commit.
      for (const name of await readdir(root)) {
        if (/^[a-f0-9]{64}(\.part)?$/.test(name) && !lookup.get(name)) {
          await rm(join(root, name), { force: true })
        }
      }
      await prune()
    }).catch(() => warn('cleanup'))
  }
  void cleanup()
  const timer = setInterval(cleanup, interval)
  timer.unref()

  async function read(key, authorized) {
    const row = lookup.get(key)
    if (!row || !maxBytes) return null
    if (row.accessed <= now() - retention) {
      await remove(key)
      return null
    }
    let bytes
    try { bytes = await readFile(join(root, key)) } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    if (bytes?.length !== row.size) {
      await remove(key)
      return null
    }
    if (closed || !authorized()) return null
    db.prepare('UPDATE files SET accessed = ?, recency = ? WHERE key = ?').run(now(), ++sequence, key)
    return { filename: row.filename, mimeType: row.mimeType, size: row.size, bytes }
  }

  async function save(key, file, authorized) {
    if (closed || !authorized() || file.size > maxBytes || lookup.get(key)) return
    await prune(file.size)
    const path = join(root, key)
    const temp = path + '.part'
    try {
      await writeFile(temp, file.bytes, { flag: 'wx', mode: 0o600 })
      if (closed || !authorized()) return
      await rename(temp, path)
      db.prepare('INSERT INTO files VALUES (?, ?, ?, ?, ?, ?)')
        .run(key, file.filename, file.mimeType, file.size, now(), ++sequence)
    } catch (error) {
      await rm(path, { force: true })
      throw error
    } finally {
      await rm(temp, { force: true })
    }
  }

  return {
    // Resource reads never contact WhatsApp. Expiry and eviction invalidate the URI.
    async readResource(resourceId, canRead) {
      if (closed) return null
      return enqueue(async () => {
        const row = byResource.get(resourceId)
        if (!row || closed || !canRead(row.chatId)) return null
        const file = await read(row.key, () => canRead(row.chatId))
        return file && { ...file, chatId: row.chatId }
      })
    },
    async get(source, authorized, fetchMedia) {
      if (closed || !authorized()) return null
      const key = createHash('sha256').update(JSON.stringify([source.chatId, source.id])).digest('hex')
      const cached = await enqueue(async () => {
        const file = await read(key, authorized)
        return file && { ...file, resourceId: link(key, source.chatId) }
      }).catch(() => { warn('read'); return null })
      if (closed || !authorized()) return null
      if (cached) return { ...cached, cached: true }
      if (!pending.has(key)) {
        const download = Promise.resolve().then(fetchMedia).then(decode)
          .finally(() => pending.delete(key))
        pending.set(key, download)
      }
      const file = await pending.get(key)
      if (!file || closed || !authorized()) return null
      const resourceId = await enqueue(async () => {
        await save(key, file, authorized)
        if (!closed && authorized()) return link(key, source.chatId)
      }).catch(() => { warn('write') })
      return closed || !authorized() ? null : { ...file, resourceId, cached: false }
    },
    async close() {
      closed = true
      clearInterval(timer)
      await queue
      db.close()
    },
  }
}
