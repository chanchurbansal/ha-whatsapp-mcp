// Per-account, connection-local projection. Changes and invalidations commit together.
// Keep arbitrary substring searches (including emoji) literal, without a LIKE wildcard.
function normalise(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/[\s\u200b]+/gu, ' ').trim()
}

export function openDirectory(db) {
  db.function('directory_key', { deterministic: true }, normalise)
  db.exec(`
    CREATE TEMP TABLE directory (
      id TEXT PRIMARY KEY, name TEXT, sortKey TEXT, terms TEXT, lastActivity INTEGER,
      hasChat INTEGER, hasContact INTEGER, policy TEXT
    );
    CREATE INDEX temp.directory_names ON directory(sortKey, id);
    CREATE INDEX temp.directory_recent ON directory(lastActivity DESC, sortKey, id) WHERE hasChat = 1;
    CREATE TEMP TABLE dirty_ids (id TEXT PRIMARY KEY) WITHOUT ROWID;
    INSERT OR IGNORE INTO dirty_ids SELECT id FROM chats;
    INSERT OR IGNORE INTO dirty_ids SELECT id FROM contacts;
    INSERT OR IGNORE INTO dirty_ids SELECT id FROM chat_policy;
    CREATE TEMP TRIGGER directory_alias AFTER INSERT ON main.aliases BEGIN
      INSERT INTO dirty_ids VALUES (new.lid), (new.pn) ON CONFLICT DO NOTHING;
    END;
  `)
  // Source keys are immutable. Aliases are insert-only and may arrive after their contacts.
  const tracked = { chats: ['name', 'lastActivity'], contacts: ['name', 'savedName'], chat_policy: ['policy'] }
  for (const [table, columns] of Object.entries(tracked)) {
    for (const action of ['INSERT', 'UPDATE', 'DELETE']) {
      const row = action === 'DELETE' ? 'old' : 'new'
      const guard = action === 'UPDATE'
        ? 'WHEN ' + columns.map(key => `new.${key} IS NOT old.${key}`).join(' OR ')
        : ''
      db.exec(`
        CREATE TEMP TRIGGER directory_${table}_${action} AFTER ${action} ON main.${table} ${guard} BEGIN
          INSERT INTO dirty_ids VALUES (${row}.id) ON CONFLICT DO NOTHING;
        END;
      `)
    }
  }

  const pending = db.prepare('SELECT 1 FROM dirty_ids LIMIT 1')
  const refresh = db.prepare(`
    WITH keys AS (
      SELECT DISTINCT coalesce(a.pn, d.id) AS id FROM dirty_ids d LEFT JOIN aliases a ON a.lid = d.id
    ), addresses AS (
      SELECT id, id AS address FROM keys
      UNION ALL
      SELECT k.id, a.lid FROM keys k CROSS JOIN aliases a ON a.pn = k.id
    ), resolved AS (
      SELECT x.id,
        coalesce(max(iif(x.id=x.address, nullif(c.savedName,''), null)), max(nullif(c.savedName,'')),
                 max(iif(x.id=x.address, nullif(c.name,''), null)), max(nullif(c.name,'')),
                 max(iif(x.id=x.address, h.name, null)), max(h.name)) AS name,
        group_concat(concat_ws(char(31), x.address, c.savedName, c.name, h.name), char(31)) AS terms,
        max(h.lastActivity) AS activity, max(h.id IS NOT NULL) AS hasChat,
        max(c.id IS NOT NULL) AS hasContact,
        CASE WHEN max(p.policy = 'read') THEN 'read'
             WHEN max(p.policy = 'read_send') THEN 'read_send' END AS policy
      FROM addresses x
      LEFT JOIN contacts c ON c.id=x.address
      LEFT JOIN chats h ON h.id=x.address
      LEFT JOIN chat_policy p ON p.id=x.address
      GROUP BY x.id
      HAVING count(c.id) + count(h.id) + count(p.id) > 0
    )
    INSERT INTO directory
    SELECT id, name, directory_key(coalesce(name,id)), directory_key(terms),
           activity, hasChat, hasContact, policy FROM resolved
  `)
  function flush() {
    if (!pending.get()) return
    db.exec('SAVEPOINT rebuild_directory')
    try {
      db.exec(`DELETE FROM directory WHERE id IN (
        SELECT id FROM dirty_ids UNION SELECT a.pn FROM dirty_ids d CROSS JOIN aliases a ON a.lid=d.id
      )`)
      refresh.run()
      db.exec('DELETE FROM dirty_ids; RELEASE rebuild_directory')
    } catch (error) {
      db.exec('ROLLBACK TO rebuild_directory; RELEASE rebuild_directory')
      throw error
    }
  }

  const statements = new Map()
  function search(kind, { query, limit, offset }, permission = 'all') {
    flush()
    const admin = kind === 'admin' || kind === 'recent'
    const recent = kind === 'recent' || kind === 'chats'
    const term = normalise(query)
    const digits = /^\+?[0-9 ()-]+$/.test(term) ? term.replace(/\D/g, '') : ''
    const where = []
    const args = []
    if (recent) where.push('hasChat = 1')
    if (kind === 'contacts') where.push('hasContact = 1')
    if (!admin) where.push("policy IN ('read','read_send')")
    else if (permission === 'default') where.push('policy IS NULL')
    else if (permission !== 'all') {
      where.push('policy = ?')
      args.push(permission)
    }
    if (term) {
      where.push(digits ? "(instr(terms, ?) OR (id LIKE '%@s.whatsapp.net' AND instr(id, ?)))" : 'instr(terms, ?)')
      args.push(term)
      if (digits) args.push(digits)
    }
    const sql = `SELECT id, name${recent ? ', lastActivity' : ''}${admin ? ', policy' : ''}
      FROM directory ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY ${recent ? 'lastActivity DESC, ' : ''}sortKey, id LIMIT ? OFFSET ?`
    if (!statements.has(sql)) statements.set(sql, db.prepare(sql))
    return statements.get(sql).all(...args, limit, offset)
  }

  const lookup = db.prepare('SELECT name FROM directory WHERE id = ?')
  return {
    search,
    knownName(id) {
      flush()
      return lookup.get(id)?.name ?? null
    },
  }
}
