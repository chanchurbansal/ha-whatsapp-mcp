import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const isChatId = id => typeof id === 'string'
  && id.length <= 160
  && /^[a-z0-9._-]+@(s\.whatsapp\.net|g\.us|lid)$/.test(id)

export const isParticipantId = id => isChatId(id) && !id.endsWith('@g.us')
export const phoneNumber = id => /^(\d+)@s\.whatsapp\.net$/.test(id) ? '+' + id.split('@')[0] : null

const hashToken = token => createHash('sha256').update(token).digest()

export function issueToken() {
  const token = randomBytes(32).toString('base64url')
  return { token, digest: hashToken(token) }
}

export function acceptsToken(header, digest) {
  const match = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(header ?? '')
  return match !== null && timingSafeEqual(hashToken(match[1]), digest)
}

export function openCatalog(dataDir) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(join(dataDir, 'accounts.sqlite'))
  db.exec(`
    CREATE TABLE IF NOT EXISTS accounts (
      slug TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      digest BLOB NOT NULL,
      defaultPolicy TEXT NOT NULL DEFAULT 'block',
      allowSend INTEGER NOT NULL DEFAULT 0,
      allowCreateGroup INTEGER NOT NULL DEFAULT 0
    );
  `)
  return {
    read: () => db.prepare('SELECT * FROM accounts ORDER BY slug').all(),
    add: ({ slug, name, digest }) =>
      db.prepare('INSERT INTO accounts (slug, name, digest) VALUES (?, ?, ?)').run(slug, name, digest),
    remove: slug => db.prepare('DELETE FROM accounts WHERE slug = ?').run(slug),
    setBlockedDefault: slug => db.prepare(
      "UPDATE accounts SET defaultPolicy = 'block', allowSend = 0 WHERE slug = ?",
    ).run(slug),
    save: ({ slug, allowCreateGroup, digest }) =>
      db.prepare(`
        UPDATE accounts SET allowCreateGroup = ?, digest = ?
        WHERE slug = ?
      `).run(Number(allowCreateGroup), digest, slug),
    close: () => db.close(),
  }
}

function applyBatch(db, items, apply, operation = 'batch') {
  let began = false
  try {
    db.exec('BEGIN')
    began = true
    for (const item of items) apply(item)
    db.exec('COMMIT')
  } catch (error) {
    if (!began) throw new Error(`SQLite ${operation} could not begin`, { cause: error })
    try {
      db.exec('ROLLBACK')
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], `SQLite ${operation} failed and rollback also failed`, { cause: error })
    }
    throw new Error(`SQLite ${operation} failed`, { cause: error })
  }
}

export function openAccountStore(accountDir) {
  mkdirSync(accountDir, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(join(accountDir, 'data.sqlite'))
  db.exec(`
    CREATE TABLE IF NOT EXISTS chats (id TEXT PRIMARY KEY, name TEXT, lastActivity INTEGER, parentGroupId TEXT);
    CREATE TABLE IF NOT EXISTS contacts (id TEXT PRIMARY KEY, name TEXT, savedName TEXT);
    CREATE TABLE IF NOT EXISTS messages (
      ingestion_seq INTEGER PRIMARY KEY AUTOINCREMENT,
      chatId TEXT NOT NULL, id TEXT NOT NULL, senderId TEXT, text TEXT,
      timestamp INTEGER NOT NULL, fromMe INTEGER NOT NULL, mediaType TEXT,
      firstSeenAt INTEGER,
      UNIQUE (chatId, id)
    );
    CREATE TABLE IF NOT EXISTS chat_policy (id TEXT PRIMARY KEY, policy TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS aliases (lid TEXT PRIMARY KEY, pn TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS aliases_by_pn ON aliases (pn);
  `)

  if (!db.prepare('PRAGMA table_info(contacts)').all().some(column => column.name === 'savedName')) {
    db.exec('ALTER TABLE contacts ADD COLUMN savedName TEXT')
  }
  if (!db.prepare('PRAGMA table_info(chats)').all().some(column => column.name === 'parentGroupId')) {
    db.exec('ALTER TABLE chats ADD COLUMN parentGroupId TEXT')
  }

  const messageColumns = db.prepare('PRAGMA table_info(messages)').all()
  if (!messageColumns.some(column => column.name === 'ingestion_seq')) {
    db.exec(`
      BEGIN;
      ALTER TABLE messages RENAME TO messages_legacy;
      CREATE TABLE messages (
        ingestion_seq INTEGER PRIMARY KEY AUTOINCREMENT,
        chatId TEXT NOT NULL, id TEXT NOT NULL, senderId TEXT, text TEXT,
        timestamp INTEGER NOT NULL, fromMe INTEGER NOT NULL, mediaType TEXT,
        firstSeenAt INTEGER,
        UNIQUE (chatId, id)
      );
      INSERT INTO messages (chatId, id, senderId, text, timestamp, fromMe, mediaType, firstSeenAt)
        SELECT chatId, id, senderId, text, timestamp, fromMe, mediaType, NULL
        FROM messages_legacy ORDER BY rowid;
      DROP TABLE messages_legacy;
      COMMIT;
    `)
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS messages_by_chat_time ON messages (chatId, timestamp DESC, id);
    CREATE INDEX IF NOT EXISTS messages_by_ingestion ON messages (ingestion_seq);
    CREATE TABLE IF NOT EXISTS store_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `)

  let cursorSecret = db.prepare('SELECT value FROM store_meta WHERE key = ?').get('message_cursor_secret')?.value
  if (!cursorSecret) {
    cursorSecret = randomBytes(32).toString('base64url')
    db.prepare('INSERT INTO store_meta (key, value) VALUES (?, ?)').run('message_cursor_secret', cursorSecret)
  }
  const cursorKey = Buffer.from(cursorSecret, 'base64url')

  if (!db.prepare('PRAGMA table_info(chats)').all().some(column => column.name === 'lastActivity')) {
    db.exec('ALTER TABLE chats ADD COLUMN lastActivity INTEGER')
  }
  db.exec('CREATE INDEX IF NOT EXISTS chats_by_activity ON chats (lastActivity DESC, id)')

  if (!db.prepare('SELECT 1 FROM store_meta WHERE key = ?').get('chat_activity_backfilled')) {
    db.exec(`
      UPDATE chats SET lastActivity = (
        SELECT max(messages.timestamp) FROM messages WHERE messages.chatId = chats.id
      )
      WHERE lastActivity IS NULL OR lastActivity < (
        SELECT max(messages.timestamp) FROM messages WHERE messages.chatId = chats.id
      )
    `)
    db.prepare('INSERT INTO store_meta (key, value) VALUES (?, ?)').run('chat_activity_backfilled', '1')
  }

  db.function('search_key', { deterministic: true }, value =>
    String(value ?? '').normalize('NFKC').toLowerCase())

  const putChat = db.prepare(`
    INSERT INTO chats (id, name, lastActivity, parentGroupId) VALUES (?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET
      name = coalesce(excluded.name, chats.name),
      lastActivity = coalesce(max(excluded.lastActivity, chats.lastActivity), excluded.lastActivity, chats.lastActivity),
      parentGroupId = coalesce(excluded.parentGroupId, chats.parentGroupId)
  `)
  const putContact = db.prepare(`
    INSERT INTO contacts (id, name, savedName) VALUES (?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET
      name = coalesce(excluded.name, contacts.name),
      savedName = CASE WHEN ? THEN excluded.savedName ELSE contacts.savedName END
  `)
  const putMessage = db.prepare(`
    INSERT INTO messages (chatId, id, senderId, text, timestamp, fromMe, mediaType, firstSeenAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (chatId, id) DO UPDATE SET
      senderId = coalesce(excluded.senderId, messages.senderId),
      text = coalesce(excluded.text, messages.text),
      mediaType = coalesce(excluded.mediaType, messages.mediaType)
  `)
  const putAlias = db.prepare(`
    INSERT INTO aliases (lid, pn) VALUES (?, ?)
    ON CONFLICT (lid) DO UPDATE SET pn = excluded.pn
    WHERE aliases.pn = excluded.pn
  `)
  const canonical = id => db.prepare('SELECT pn FROM aliases WHERE lid = ?').get(id)?.pn ?? id

  // A stricter read-only rule on either address wins until an alias is resolved.
  const policyById = db.prepare(`
    SELECT policy FROM chat_policy WHERE id = ? OR id IN (SELECT lid FROM aliases WHERE pn = ?)
    ORDER BY CASE policy WHEN 'read' THEN 0 ELSE 1 END LIMIT 1
  `)
  const getPolicy = id => {
    const key = canonical(id)
    return policyById.get(key, key)?.policy ?? null
  }

  const putPolicy = db.prepare(`
    INSERT INTO chat_policy (id, policy) VALUES (?, ?)
    ON CONFLICT (id) DO UPDATE SET policy = excluded.policy
  `)
  const deletePolicies = db.prepare(`
    DELETE FROM chat_policy WHERE id = ? OR id IN (SELECT lid FROM aliases WHERE pn = ?)
  `)

  function allowedRows(source, { query, limit, offset }, administrative = false, recent = false, permission = 'all') {
    // Filter before pagination, so neither the results nor page boundaries reveal blocked rows.
    const sql = `
      WITH canonical_rows AS (
        SELECT coalesce(aliases.pn, source.id) AS id, coalesce(
          CASE WHEN coalesce(aliases.pn, source.id) LIKE '%@g.us' THEN
            max(CASE WHEN source.id = coalesce(aliases.pn, source.id) THEN source.name END)
          END, (
          SELECT coalesce(savedName, name) FROM contacts WHERE contacts.id = coalesce(aliases.pn, source.id)
          ORDER BY contacts.id LIMIT 1
        ), (
          SELECT coalesce(savedName, name) FROM contacts WHERE contacts.id IN (
            SELECT lid FROM aliases WHERE pn = coalesce(aliases.pn, source.id)
          ) ORDER BY contacts.id LIMIT 1
        ), max(CASE WHEN source.id = coalesce(aliases.pn, source.id) THEN source.name END),
          max(source.name)) AS name${recent ? ', max(source.lastActivity) AS lastActivity' : ''}
        FROM (${source}) AS source LEFT JOIN aliases ON aliases.lid = source.id
        GROUP BY coalesce(aliases.pn, source.id)
      ),
      results AS (
        SELECT id, name${recent ? ', lastActivity' : ', NULL AS lastActivity'}, (
          SELECT policy FROM chat_policy
          WHERE chat_policy.id = canonical_rows.id OR chat_policy.id IN (
            SELECT lid FROM aliases WHERE pn = canonical_rows.id
          )
          ORDER BY CASE policy WHEN 'read' THEN 0 ELSE 1 END LIMIT 1
        ) AS policy FROM canonical_rows
      )
      SELECT id, name${recent ? ', lastActivity' : ''}${administrative ? ', policy' : ''} FROM results
      WHERE (instr(search_key(id), search_key(?)) > 0 OR instr(search_key(name), search_key(?)) > 0
        OR (? <> '' AND id LIKE '%@s.whatsapp.net' AND instr(id, ?) > 0))
      ${administrative
    ? "AND (? = 'all' OR (? = 'default' AND policy IS NULL) OR policy = ?)"
    : "AND coalesce(policy, 'block') IN ('read', 'read_send')"}
      ORDER BY ${recent ? 'lastActivity DESC, ' : ''}search_key(coalesce(name, id)), id LIMIT ? OFFSET ?
    `
    const term = query.trim()
    const digits = /^\+?[0-9 ()-]+$/.test(term) ? term.replace(/[^0-9]/g, '') : ''
    const filters = [term, term, digits, digits]
    const args = administrative
      ? [...filters, permission, permission, permission, limit, offset]
      : [...filters, limit, offset]
    return db.prepare(sql).all(...args)
  }

  return {
    canonical,
    getPolicy,
    migrateLegacyPermissions(legacyAllowSend) {
      db.prepare('UPDATE chat_policy SET policy = ? WHERE policy = \'allow\'')
        .run(legacyAllowSend ? 'read_send' : 'read')
      db.prepare("DELETE FROM chat_policy WHERE policy = 'block'").run()
    },
    setPolicy(id, rule) {
      const key = canonical(id)
      applyBatch(db, [rule], value => {
        deletePolicies.run(key, key)
        if (value !== null) putPolicy.run(key, value)
      })
    },
    saveChats: items => applyBatch(db, items, ({ id, name, lastActivity, parentGroupId }) => {
      if (isChatId(id)) putChat.run(id, name ?? null, Number.isSafeInteger(lastActivity) ? lastActivity : null,
        isChatId(parentGroupId) ? parentGroupId : null)
    }),
    saveContacts: items => applyBatch(db, items, ({ id, name, savedName }) => {
      if (isParticipantId(id)) putContact.run(id, name ?? null, savedName ?? null, savedName !== undefined ? 1 : 0)
    }),
    saveMessages: items => {
      const firstSeenAt = Date.now()
      applyBatch(db, items, message => {
        if (!isChatId(message.chatId) || typeof message.id !== 'string' || !Number.isSafeInteger(message.timestamp)) return
        putChat.run(message.chatId, null, message.timestamp, null)
        putMessage.run(message.chatId, message.id, message.senderId ?? null, message.text ?? null,
          message.timestamp, Number(Boolean(message.fromMe)), message.mediaType ?? null, firstSeenAt)
      })
    },
    saveAliases: items => applyBatch(db, items, ({ lid, pn }) => {
      if (isParticipantId(lid) && lid.endsWith('@lid') && isParticipantId(pn) && pn.endsWith('@s.whatsapp.net')) {
        putAlias.run(lid, pn)
      }
    }),
    isSnapshotFresh(ownerId, maxAge = 24 * 60 * 60 * 1000, now = Date.now()) {
      if (typeof ownerId !== 'string' || !ownerId) return false
      let state
      try {
        const saved = db.prepare('SELECT value FROM store_meta WHERE key = ?').get('snapshot_state')?.value
        if (saved) state = JSON.parse(saved)
      } catch {}
      if (!state) {
        state = {
          ownerId: db.prepare('SELECT value FROM store_meta WHERE key = ?').get('snapshot_owner')?.value,
          syncedAt: Number(db.prepare('SELECT value FROM store_meta WHERE key = ?').get('snapshot_synced_at')?.value),
        }
      }
      return state.ownerId === ownerId && Number.isSafeInteger(state.syncedAt)
        && state.syncedAt <= now && now - state.syncedAt < maxAge
    },
    markSnapshotSynced(ownerId, syncedAt = Date.now()) {
      if (typeof ownerId !== 'string' || !ownerId) return
      db.prepare('INSERT INTO store_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
        .run('snapshot_state', JSON.stringify({ ownerId, syncedAt }))
    },
    listChats: page => allowedRows('SELECT id, name, lastActivity FROM chats', page, false, true),
    listCommunityGroups() {
      return db.prepare(`
        SELECT child.parentGroupId AS communityId,
          coalesce(parent.name, child.parentGroupId) AS communityName,
          child.id AS groupId, child.name AS groupName
        FROM chats AS child LEFT JOIN chats AS parent ON parent.id = child.parentGroupId
        WHERE child.parentGroupId IS NOT NULL
          AND coalesce((SELECT policy FROM chat_policy
            WHERE chat_policy.id = child.id OR chat_policy.id IN (SELECT lid FROM aliases WHERE pn = child.id)
            ORDER BY CASE policy WHEN 'read' THEN 0 ELSE 1 END LIMIT 1), 'block') IN ('read', 'read_send')
          AND coalesce((SELECT policy FROM chat_policy
            WHERE chat_policy.id = child.parentGroupId OR chat_policy.id IN (
              SELECT lid FROM aliases WHERE pn = child.parentGroupId
            ) ORDER BY CASE policy WHEN 'read' THEN 0 ELSE 1 END LIMIT 1), 'block') IN ('read', 'read_send')
        ORDER BY search_key(communityName), search_key(groupName), groupId
      `).all()
    },
    listContacts: page => allowedRows('SELECT id, coalesce(savedName, name) AS name FROM contacts', page),
    listPolicyCandidates: (page, { recentOnly = false, permission = 'all' } = {}) => allowedRows(
      recentOnly ? 'SELECT id, name, lastActivity FROM chats' : `
        SELECT id, name FROM chats UNION ALL SELECT id, coalesce(savedName, name) AS name FROM contacts
        UNION ALL SELECT id, NULL FROM chat_policy
      `, page, true, recentOnly, permission),
    knownName(id) {
      const key = canonical(id)
      return db.prepare(`
        SELECT name FROM (
          SELECT id, coalesce(savedName, name) AS name FROM contacts
          UNION ALL SELECT id, name FROM chats
        )
        WHERE name IS NOT NULL AND (id = ? OR id IN (SELECT lid FROM aliases WHERE pn = ?))
        LIMIT 1
      `).get(key, key)?.name ?? null
    },
    readMessages(id, { query, limit, offset }) {
      const key = canonical(id)
      const rows = db.prepare(`
        WITH candidates AS (
          SELECT id, ? AS chatId, messages.senderId, text, timestamp, fromMe, mediaType,
                 row_number() OVER (PARTITION BY id ORDER BY timestamp DESC, messages.chatId) AS rank
          FROM messages
          WHERE (messages.chatId = ? OR messages.chatId IN (SELECT lid FROM aliases WHERE pn = ?))
        )
        SELECT id, chatId, senderId, text, timestamp, fromMe, mediaType FROM candidates
        WHERE rank = 1 AND instr(lower(coalesce(text, '')), lower(?)) > 0
        ORDER BY timestamp DESC, id LIMIT ? OFFSET ?
      `).all(key, key, key, query, limit, offset)
      return rows.map(row => ({ ...row, fromMe: Boolean(row.fromMe) }))
    },
    searchMessages({ query, limit, offset }) {
      const rows = db.prepare(`
        WITH visible AS (
          SELECT messages.id, coalesce(aliases.pn, messages.chatId) AS chatId,
            messages.senderId, messages.text, messages.timestamp, messages.fromMe, messages.mediaType,
            row_number() OVER (
              PARTITION BY coalesce(aliases.pn, messages.chatId), messages.id
              ORDER BY messages.ingestion_seq
            ) AS duplicate_rank,
            (SELECT policy FROM chat_policy
              WHERE chat_policy.id = coalesce(aliases.pn, messages.chatId)
                OR chat_policy.id IN (SELECT lid FROM aliases WHERE pn = coalesce(aliases.pn, messages.chatId))
              ORDER BY CASE policy WHEN 'read' THEN 0 ELSE 1 END LIMIT 1) AS policy
          FROM messages LEFT JOIN aliases ON aliases.lid = messages.chatId
          WHERE instr(search_key(messages.text), search_key(?)) > 0
        )
        SELECT id, chatId, senderId, text, timestamp, fromMe, mediaType FROM visible
        WHERE duplicate_rank = 1 AND coalesce(policy, 'block') IN ('read', 'read_send')
        ORDER BY timestamp DESC, id LIMIT ? OFFSET ?
      `).all(query, limit, offset)
      return rows.map(row => ({ ...row, fromMe: Boolean(row.fromMe) }))
    },
    listSpecialMessages(type, { limit, offset }) {
      const rows = db.prepare(`
        WITH visible AS (
          SELECT messages.id, coalesce(aliases.pn, messages.chatId) AS chatId,
            messages.senderId, messages.text, messages.timestamp, messages.fromMe, messages.mediaType,
            row_number() OVER (
              PARTITION BY coalesce(aliases.pn, messages.chatId), messages.id
              ORDER BY messages.ingestion_seq
            ) AS duplicate_rank,
            (SELECT policy FROM chat_policy
              WHERE chat_policy.id = coalesce(aliases.pn, messages.chatId)
                OR chat_policy.id IN (SELECT lid FROM aliases WHERE pn = coalesce(aliases.pn, messages.chatId))
              ORDER BY CASE policy WHEN 'read' THEN 0 ELSE 1 END LIMIT 1) AS policy
          FROM messages LEFT JOIN aliases ON aliases.lid = messages.chatId
          WHERE messages.mediaType = ?
        )
        SELECT id, chatId, senderId, text, timestamp, fromMe, mediaType FROM visible
        WHERE duplicate_rank = 1 AND coalesce(policy, 'block') IN ('read', 'read_send')
        ORDER BY timestamp DESC, id LIMIT ? OFFSET ?
      `).all(type, limit, offset)
      return rows.map(row => ({ ...row, fromMe: Boolean(row.fromMe) }))
    },
    encodeMessageCursor(position, since) {
      const payload = Buffer.from(JSON.stringify({ v: 1, position, since })).toString('base64url')
      const signature = createHmac('sha256', cursorKey).update(payload).digest('base64url')
      return `${payload}.${signature}`
    },
    decodeMessageCursor(cursor) {
      if (typeof cursor !== 'string' || cursor.length > 512) throw new Error('Invalid cursor')
      const [payload, signature, ...extra] = cursor.split('.')
      if (!payload || !signature || extra.length || !/^[A-Za-z0-9_-]+$/.test(payload)
        || !/^[A-Za-z0-9_-]{43}$/.test(signature)) throw new Error('Invalid cursor')
      const expected = createHmac('sha256', cursorKey).update(payload).digest()
      let supplied
      try { supplied = Buffer.from(signature, 'base64url') } catch { throw new Error('Invalid cursor') }
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) throw new Error('Invalid cursor')
      let value
      try { value = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) } catch { throw new Error('Invalid cursor') }
      if (!value || value.v !== 1 || !Number.isSafeInteger(value.position) || value.position < 0
        || !Number.isSafeInteger(value.since) || value.since < 0) throw new Error('Invalid cursor')
      return value
    },
    listIncomingMessages({ position, since, limit, now }) {
      const ageCutoff = now - 2 * 60 * 60 * 1000
      const eligible = db.prepare(`
        WITH canonical AS (
          SELECT messages.ingestion_seq, messages.id,
            coalesce(aliases.pn, messages.chatId) AS chatId, messages.timestamp, messages.fromMe,
            messages.mediaType, messages.senderId, messages.firstSeenAt,
            (SELECT policy FROM chat_policy
              WHERE chat_policy.id = coalesce(aliases.pn, messages.chatId)
                OR chat_policy.id IN (SELECT lid FROM aliases WHERE pn = coalesce(aliases.pn, messages.chatId))
              ORDER BY CASE policy WHEN 'read' THEN 0 ELSE 1 END LIMIT 1) AS policy,
            row_number() OVER (
              PARTITION BY coalesce(aliases.pn, messages.chatId), messages.id
              ORDER BY messages.ingestion_seq
            ) AS duplicate_rank
          FROM messages LEFT JOIN aliases ON aliases.lid = messages.chatId
          WHERE messages.firstSeenAt IS NOT NULL AND messages.firstSeenAt >= ? AND messages.timestamp >= ?
        )
        SELECT ingestion_seq, chatId, id, senderId, timestamp, fromMe, mediaType, firstSeenAt
        FROM canonical
        WHERE duplicate_rank = 1 AND coalesce(policy, 'block') IN ('read', 'read_send') AND ingestion_seq > ?
        ORDER BY ingestion_seq ASC LIMIT ?
      `).all(since, ageCutoff, position, limit + 1)
      const hasMore = eligible.length > limit
      const rows = eligible.slice(0, limit).map(row => {
        const message = db.prepare('SELECT text FROM messages WHERE ingestion_seq = ?').get(row.ingestion_seq)
        return {
          message_id: row.id,
          chat_id: row.chatId,
          sender_id: row.senderId,
          text: message?.text ?? null,
          timestamp: row.timestamp,
          from_me: Boolean(row.fromMe),
          media_type: row.mediaType,
          first_seen_at: row.firstSeenAt,
          position: row.ingestion_seq,
        }
      })
      const currentPosition = db.prepare('SELECT coalesce(max(ingestion_seq), 0) AS position FROM messages').get().position
      return { messages: rows, hasMore, position: rows.at(-1)?.position ?? Math.max(position, currentPosition) }
    },
    close: () => db.close(),
  }
}
