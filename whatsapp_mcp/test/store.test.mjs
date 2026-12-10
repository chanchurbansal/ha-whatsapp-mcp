import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { openAccountStore } from '../src/store.mjs';

const ALICE = '15550000201@s.whatsapp.net';
const ALICE_LID = '200001@lid';
const BOB = '15550000202@s.whatsapp.net';
const FAMILY = '200000001@g.us';

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'ha-whatsapp-store-'));
  const store = openAccountStore(directory);
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return store;
}

test('late aliases combine prior rules and deduplicate previously synced messages', (t) => {
  const store = fixture(t);
  store.setPolicy(ALICE_LID, 'read');
  store.setPolicy(ALICE, 'read_send');
  store.saveMessages([
    { id: 'first', chatId: ALICE, text: 'First', timestamp: 1000 },
    { id: 'first', chatId: ALICE_LID, text: 'First', timestamp: 1000 },
    { id: 'second', chatId: ALICE_LID, text: 'Second', timestamp: 2000 },
  ]);

  store.saveAliases([{ lid: ALICE_LID, pn: ALICE }]);

  assert.equal(store.getPolicy(ALICE), 'read');
  assert.equal(store.getPolicy(ALICE_LID), 'read');

  store.setPolicy(ALICE, 'read_send');
  assert.equal(store.getPolicy(ALICE_LID), 'read_send');
  const page = { query: '', limit: 10, offset: 0 };
  assert.deepEqual(store.listChats(page).map(({ id }) => id), [ALICE]);
  assert.deepEqual(store.readMessages(ALICE_LID, page).map(({ id }) => id), ['second', 'first']);
});

test('contact name wins over conflicting chat names across a phone/LID alias', (t) => {
  const store = fixture(t);
  store.saveAliases([{ lid: ALICE_LID, pn: ALICE }]);
  store.saveContacts([{ id: ALICE, name: 'WhatsApp profile' }]);
  store.saveChats([
    { id: ALICE_LID, name: 'Saved Contact Name' },
    { id: ALICE, name: 'Saved Contact Name' },
  ]);
  store.saveContacts([{ id: ALICE, name: 'Updated WhatsApp profile', savedName: 'Phone Contact Name' }]);
  store.saveContacts([{ id: ALICE, name: 'Later WhatsApp profile' }]);

  assert.deepEqual(
    store.listPolicyCandidates({ query: '', limit: 10, offset: 0 }, { recentOnly: true })
      .map(({ id, name }) => ({ id, name })),
    [{ id: ALICE, name: 'Phone Contact Name' }],
  );
});

test('chat permission filters run before pagination and treat no override as blocked', (t) => {
  const store = fixture(t);
  store.saveChats([
    { id: ALICE, name: 'Alice' },
    { id: BOB, name: 'Bob' },
    { id: FAMILY, name: 'Family' },
  ]);
  store.setPolicy(ALICE, 'read');
  store.setPolicy(BOB, 'read_send');

  assert.deepEqual(store.listChats({ query: '', limit: 1, offset: 0 }).map(({ id }) => id), [ALICE]);
  assert.deepEqual(store.listChats({ query: '', limit: 1, offset: 1 }).map(({ id }) => id), [BOB]);
  assert.deepEqual(store.listPolicyCandidates({ query: '', limit: 10, offset: 0 }, {
    permission: 'default',
  }).map(({ id }) => id), [FAMILY]);
});

test('message feed migration preserves history without backfilling it into the new feed', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'ha-whatsapp-store-migration-'));
  const legacy = new DatabaseSync(join(directory, 'data.sqlite'));
  legacy.exec(`
    CREATE TABLE messages (
      chatId TEXT NOT NULL, id TEXT NOT NULL, senderId TEXT, text TEXT,
      timestamp INTEGER NOT NULL, fromMe INTEGER NOT NULL, mediaType TEXT,
      PRIMARY KEY (chatId, id)
    );
    CREATE TABLE chat_policy (id TEXT PRIMARY KEY, policy TEXT NOT NULL);
    INSERT INTO chat_policy VALUES ('${ALICE}', 'allow');
    INSERT INTO messages VALUES ('${ALICE}', 'old-row', NULL, 'legacy body', ${Date.now()}, 0, NULL);
  `);
  legacy.close();
  const store = openAccountStore(directory);
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });

  store.migrateLegacyPermissions(true);
  assert.equal(store.getPolicy(ALICE), 'read_send');
  assert.deepEqual(store.readMessages(ALICE, { query: '', limit: 10, offset: 0 }).map(({ id }) => id), ['old-row']);
  const now = Date.now();
  store.saveMessages([{ id: 'new-row', chatId: ALICE, text: 'new body', timestamp: now }]);
  const page = store.listIncomingMessages({ position: 0, since: 1, limit: 10, now });
  assert.deepEqual(page.messages.map(({ message_id }) => message_id), ['new-row']);
  assert.equal(page.messages[0].text, 'new body');
});

test('incoming feed pages by first persistence, checks permissions, and signs durable cursors', (t) => {
  const store = fixture(t);
  const now = Date.now();
  const since = now - 10_000;
  store.setPolicy(ALICE, 'read');
  store.setPolicy(BOB, 'read_send');
  store.saveMessages([
    { id: 'a-new', chatId: ALICE, text: 'first persisted', timestamp: now - 10_000 },
    { id: 'b-out', chatId: BOB, text: 'outgoing', timestamp: now - 20_000, fromMe: true },
    { id: 'a-late', chatId: ALICE, text: 'late sync', timestamp: now - 60_000 },
    { id: 'a-expired', chatId: ALICE, text: 'expired', timestamp: now - 2 * 60 * 60 * 1000 - 1 },
    { id: 'blocked', chatId: FAMILY, text: 'blocked', timestamp: now - 1000 },
  ]);

  const first = store.listIncomingMessages({ position: 0, since, limit: 2, now: now + 1 });
  assert.deepEqual(first.messages.map(({ message_id }) => message_id), ['a-new', 'b-out']);
  assert.equal(first.messages[1].from_me, true);
  assert.equal(first.hasMore, true);
  const cursor = store.encodeMessageCursor(first.position, since);
  assert.deepEqual(store.decodeMessageCursor(cursor), { v: 1, position: first.position, since });

  store.setPolicy(BOB, null);
  store.saveMessages([{ id: 'a-between', chatId: ALICE, text: 'arrived between pages', timestamp: now - 5000 }]);
  const second = store.listIncomingMessages({
    ...store.decodeMessageCursor(cursor), limit: 10, now: now + 1,
  });
  assert.deepEqual(second.messages.map(({ message_id }) => message_id), ['a-late', 'a-between']);
  assert.deepEqual(second.messages.map(({ text }) => text), ['late sync', 'arrived between pages']);
  assert.equal(second.hasMore, false);
  assert.ok(!JSON.stringify(second.messages).includes('expired'));
  assert.ok(!JSON.stringify(second.messages).includes('blocked'));

  const empty = store.listIncomingMessages({
    ...store.decodeMessageCursor(store.encodeMessageCursor(second.position, since)),
    limit: 10, now: now + 1,
  });
  assert.deepEqual(empty.messages, []);
  const emptyCursor = store.encodeMessageCursor(empty.position, since);
  store.saveMessages([{ id: 'after-empty', chatId: ALICE, text: 'new after empty', timestamp: now }]);
  const resumed = store.listIncomingMessages({
    ...store.decodeMessageCursor(emptyCursor), limit: 10, now: now + 1,
  });
  assert.deepEqual(resumed.messages.map(({ message_id }) => message_id), ['after-empty']);

  const other = fixture(t);
  assert.throws(() => other.decodeMessageCursor(cursor), /Invalid cursor/);
});
