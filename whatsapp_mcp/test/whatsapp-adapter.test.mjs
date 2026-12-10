import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createWhatsAppAdapter } from '../src/whatsapp.mjs';

function id(value) {
  return { _serialized: value };
}

async function createFixture(t) {
  const sessionDir = await mkdtemp(join(tmpdir(), 'whatsapp-web-adapter-'));
  const statuses = [];
  const messages = [];
  const contacts = [];
  const chats = [];
  const aliases = [];
  const sends = [];
  const clients = [];
  const adapter = createWhatsAppAdapter({
    sessionDir,
    onStatus: value => statuses.push(value),
    onMessages: values => messages.push(...values),
    onContacts: values => contacts.push(...values),
    onAliases: values => aliases.push(...values),
    onChats: values => chats.push(...values),
    logger: { info() {}, warn() {}, error() {} },
    loadLibrary: async () => ({
      LocalAuth: class LocalAuth { constructor(options) { this.options = options; } },
      MessageMedia: class MessageMedia {
        constructor(mimetype, data) { Object.assign(this, { mimetype, data }); }
      },
      Client: class Client extends EventEmitter {
        constructor(options) {
          super();
          this.options = options;
          this.info = { wid: id('555@c.us') };
          this.createdGroups = [];
          clients.push(this);
        }
        async initialize() {}
        async destroy() { this.destroyed = true; }
        async getContacts() { return this.contacts ?? []; }
        async getChats() { return this.chats ?? []; }
        async getChatById(chatId) { return this.chatDetails?.[chatId] ?? null; }
        async getContactById() { return null; }
        async sendMessage(chatId, content, options) {
          sends.push({ chatId, content, options });
          return { id: { id: 'sent-id' } };
        }
        async createGroup(subject, participantIds) {
          this.createdGroups.push({ subject, participantIds });
          return { gid: id('42@g.us'), participants: { '123@c.us': { code: 200 } } };
        }
      },
    }),
  });
  t.after(async () => {
    try { await adapter.stop(); } finally { await rm(sessionDir, { recursive: true, force: true }); }
  });
  await adapter.start();
  return { adapter, statuses, messages, contacts, chats, aliases, sends, clients };
}

test('the adapter persists a WhatsApp Web session, exposes pairing, and syncs saved contact names', async t => {
  const { statuses, contacts, chats, aliases, clients } = await createFixture(t);
  const client = clients[0];
  assert.equal(client.options.authStrategy.clientId, 'whatsapp');
  assert.match(client.options.authStrategy.options.dataPath, /webjs-auth/);
  client.emit('qr', 'pairing-code');
  client.contacts = [
    { id: id('333@c.us'), name: 'Phone address book', pushname: 'WhatsApp profile', number: '333' },
    { id: id('100@lid'), name: 'LID saved name', pushname: 'Profile name', number: '444' },
  ];
  client.chats = [{ id: id('333@c.us'), name: 'Phone address book', timestamp: 100 }];
  client.emit('ready');
  await new Promise(resolve => setImmediate(resolve));

  assert.deepEqual(statuses, [
    { state: 'connecting' }, { state: 'pairing', qr: 'pairing-code' }, { state: 'connected' },
  ]);
  assert.deepEqual(contacts, [
    { id: '333@s.whatsapp.net', name: 'WhatsApp profile', savedName: 'Phone address book' },
    { id: '100@lid', name: 'Profile name', savedName: 'LID saved name' },
  ]);
  assert.deepEqual(aliases, [{ lid: '100@lid', pn: '444@s.whatsapp.net' }]);
  assert.deepEqual(chats, [{ id: '333@s.whatsapp.net', name: 'Phone address book', lastActivity: 100_000 }]);
});

test('the adapter imports incoming and outgoing message_create events with normalized IDs', async t => {
  const { messages, clients } = await createFixture(t);
  const client = clients[0];
  client.emit('ready');
  client.emit('message_create', {
    id: { id: 'incoming-id', _serialized: 'false_333@c.us_incoming-id' },
    from: '333@c.us', to: '555@c.us', fromMe: false, timestamp: 100,
    type: 'chat', body: 'hello',
  });
  client.emit('message_create', {
    id: { id: 'outgoing-id', _serialized: 'true_333@c.us_outgoing-id' },
    from: '555@c.us', to: '333@c.us', fromMe: true, timestamp: 101,
    type: 'chat', body: 'reply',
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(messages, [
    { id: 'incoming-id', chatId: '333@s.whatsapp.net', senderId: '333@s.whatsapp.net', timestamp: 100_000, fromMe: false, text: 'hello' },
    { id: 'outgoing-id', chatId: '333@s.whatsapp.net', senderId: '555@s.whatsapp.net', timestamp: 101_000, fromMe: true, text: 'reply' },
  ]);
});

test('the adapter sends text and media and confirms group member statuses', async t => {
  const { adapter, clients, sends } = await createFixture(t);
  clients[0].emit('ready');
  assert.deepEqual(await adapter.sendMessage('123@s.whatsapp.net', { text: 'Hello 🌻' }), { id: 'sent-id' });
  const data = Buffer.from([1, 2, 3]);
  await adapter.sendMessage('123@s.whatsapp.net', {
    text: 'Caption 🎉', media: { type: 'image', data, mimeType: 'image/png' },
  });
  assert.deepEqual(sends[0], { chatId: '123@c.us', content: 'Hello 🌻', options: undefined });
  assert.deepEqual(sends[1].content, Object.assign(Object.create(Object.getPrototypeOf(sends[1].content)), {
    mimetype: 'image/png', data: 'AQID',
  }));
  assert.deepEqual(sends[1].options, { caption: 'Caption 🎉' });
  assert.deepEqual(await adapter.createGroup('Test group', ['123@s.whatsapp.net']), {
    id: '42@g.us', participants: [{ id: '123@s.whatsapp.net', status: 'added' }],
  });
  assert.deepEqual(clients[0].createdGroups, [{ subject: 'Test group', participantIds: ['123@c.us'] }]);
});

test('the adapter destroys its browser client when stopped', async t => {
  const { adapter, clients } = await createFixture(t);
  const client = clients[0];
  await adapter.stop();
  assert.equal(client.destroyed, true);
});
