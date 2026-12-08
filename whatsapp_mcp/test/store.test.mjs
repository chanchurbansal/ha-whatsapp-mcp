import assert from 'node:assert/strict';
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
  store.setPolicy(ALICE_LID, 'block');
  store.setPolicy(ALICE, 'allow');
  store.saveMessages([
    { id: 'first', chatId: ALICE, text: 'First', timestamp: 1000 },
    { id: 'first', chatId: ALICE_LID, text: 'First', timestamp: 1000 },
    { id: 'second', chatId: ALICE_LID, text: 'Second', timestamp: 2000 },
  ]);

  store.saveAliases([{ lid: ALICE_LID, pn: ALICE }]);

  assert.equal(store.getPolicy(ALICE), 'block');
  assert.equal(store.getPolicy(ALICE_LID), 'block');
  assert.deepEqual(store.listChats({ query: '', limit: 10, offset: 0 }, 'allow'), []);

  store.setPolicy(ALICE, 'allow');
  assert.equal(store.getPolicy(ALICE_LID), 'allow');
  const page = { query: '', limit: 10, offset: 0 };
  assert.deepEqual(store.listChats(page, 'block').map(({ id }) => id), [ALICE]);
  assert.deepEqual(store.readMessages(ALICE_LID, page).map(({ id }) => id), ['second', 'first']);
});

test('chat filters run before pagination for either account default', (t) => {
  const store = fixture(t);
  store.saveChats([
    { id: ALICE, name: 'Alice' },
    { id: BOB, name: 'Bob' },
    { id: FAMILY, name: 'Family' },
  ]);
  store.setPolicy(ALICE, 'block');
  store.setPolicy(BOB, 'allow');

  assert.deepEqual(store.listChats({ query: '', limit: 1, offset: 0 }, 'allow').map(({ id }) => id), [BOB]);
  assert.deepEqual(store.listChats({ query: '', limit: 1, offset: 1 }, 'allow').map(({ id }) => id), [FAMILY]);
  assert.deepEqual(store.listChats({ query: '', limit: 1, offset: 1 }, 'block'), []);
});
