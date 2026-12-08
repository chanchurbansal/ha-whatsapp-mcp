import { DatabaseSync } from 'node:sqlite';

export function openWhatsAppAuth(path, { BufferJSON, initAuthCreds, proto }) {
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS credentials (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS signal_keys (
        type TEXT NOT NULL,
        id TEXT NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY (type, id)
      );
    `);

    const readCreds = db.prepare('SELECT value FROM credentials WHERE id = 1');
    const writeCreds = db.prepare('INSERT OR REPLACE INTO credentials VALUES (1, ?)');
    const readKey = db.prepare('SELECT value FROM signal_keys WHERE type = ? AND id = ?');
    const writeKey = db.prepare('INSERT OR REPLACE INTO signal_keys VALUES (?, ?, ?)');
    const deleteKey = db.prepare('DELETE FROM signal_keys WHERE type = ? AND id = ?');
    const savedCreds = readCreds.get();
    const parse = (value) => JSON.parse(value, BufferJSON.reviver);
    const serialize = (value) => JSON.stringify(value, BufferJSON.replacer);
    const creds = savedCreds ? parse(savedCreds.value) : initAuthCreds();

    return {
      state: {
        creds,
        keys: {
          get(type, ids) {
            const result = Object.create(null);
            for (const id of ids) {
              const row = readKey.get(type, id);
              if (!row) continue;
              const value = parse(row.value);
              result[id] = type === 'app-state-sync-key'
                ? proto.Message.AppStateSyncKeyData.fromObject(value)
                : value;
            }
            return result;
          },
          set(data) {
            db.exec('BEGIN IMMEDIATE');
            try {
              for (const [type, keys] of Object.entries(data)) {
                for (const [id, value] of Object.entries(keys)) {
                  if (value == null) deleteKey.run(type, id);
                  else writeKey.run(type, id, serialize(value));
                }
              }
              db.exec('COMMIT');
            } catch (error) {
              db.exec('ROLLBACK');
              throw error;
            }
          },
        },
      },
      saveCreds(update) {
        Object.assign(creds, update);
        writeCreds.run(serialize(creds));
      },
      close() {
        db.close();
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
