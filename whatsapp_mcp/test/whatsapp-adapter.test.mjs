import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as baileys from 'baileys';
import { createWhatsAppAdapter } from '../src/whatsapp.mjs';

async function createFixture(t) {
  const sessionDir = await mkdtemp(join(tmpdir(), 'whatsapp-adapter-'));
  const events = new EventEmitter();
  const statuses = [];
  const messages = [];
  const contacts = [];
  const chats = [];
  const aliases = [];
  const sends = [];
  const sockets = [];
  const adapter = createWhatsAppAdapter({
    sessionDir,
    onStatus: (status) => statuses.push(status),
    onMessages: (items) => messages.push(...items),
    onContacts: (items) => contacts.push(...items),
    onAliases: (items) => aliases.push(...items),
    onChats: (items) => chats.push(...items),
    loadLibrary: async () => ({
      ...baileys,
      makeWASocket(options) {
        const socket = {
          options,
          ev: new EventEmitter(),
          user: { id: '555:2@s.whatsapp.net' },
          async end() { socket.ended = true; },
          async sendMessage(id, content) {
            sends.push({ id, content });
            return { key: { id: 'sent-id' } };
          },
          async groupCreate(subject) {
            return { id: '42@g.us', subject };
          },
          async groupMetadata() {
            return { participants: [{ id: '333@lid', phoneNumber: '123@s.whatsapp.net' }] };
          },
        };
        sockets.push(socket);
        events.emit('created', socket);
        return socket;
      },
    }),
  });
  t.after(async () => {
    try {
      await adapter.stop();
    } finally {
      await rm(sessionDir, { recursive: true, force: true });
    }
  });
  await adapter.start();
  return { adapter, events, statuses, messages, contacts, chats, aliases, sends, sockets };
}

test('the adapter pairs, recreates a socket after pairing, and restores credentials and signal keys', async (t) => {
  const { adapter, events, statuses, sockets } = await createFixture(t);
  const [first] = sockets;
  assert.deepEqual(first.options.browser, baileys.Browsers.ubuntu('Chrome'));
  first.ev.emit('connection.update', { qr: 'test-qr' });
  first.ev.emit('creds.update', { me: { name: 'Linked account' } });
  first.options.auth.keys.set({ session: { id: Buffer.from([1, 2, 3]) } });
  const restarted = once(events, 'created', { signal: AbortSignal.timeout(1000) });
  first.ev.emit('connection.update', {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: baileys.DisconnectReason.restartRequired } } },
  });
  const [second] = await restarted;
  second.ev.emit('connection.update', { connection: 'open' });
  assert.deepEqual(statuses, [
    { state: 'connecting' },
    { state: 'pairing', qr: 'test-qr' },
    { state: 'disconnected' },
    { state: 'connecting' },
    { state: 'connected' },
  ]);
  await adapter.stop();
  assert.equal(second.ended, true);
  await adapter.start();
  const third = sockets.at(-1);
  assert.equal(third.options.auth.creds.me.name, 'Linked account');
  assert.deepEqual(third.options.auth.keys.get('session', ['id']).id, Buffer.from([1, 2, 3]));
  third.ev.emit('connection.update', {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: baileys.DisconnectReason.loggedOut } } },
  });
  assert.deepEqual(statuses.at(-1), { state: 'logged_out' });
  await adapter.start();
  assert.equal(sockets.length, 3);
  await assert.rejects(adapter.sendMessage('123@s.whatsapp.net', { text: 'Hello' }), /disconnected/);
});

test('the adapter translates Baileys history events and skips view-once messages and statuses', async (t) => {
  const { contacts, messages, chats, aliases, sockets } = await createFixture(t);
  sockets[0].ev.emit('messaging-history.set', {
    chats: [{ id: '333@lid', name: 'Conversation' }],
    contacts: [{ id: '333@lid', name: 'Saved contact', notify: 'WhatsApp profile' }],
    lidPnMappings: [{ lid: '333@lid', pn: '123@s.whatsapp.net' }],
    messages: [
      { key: { id: 'm1', remoteJid: '333@lid' }, messageTimestamp: 100, message: { conversation: '🌻' } },
      {
        key: { id: 'm2', remoteJid: '333@lid' },
        messageTimestamp: 100,
        message: { viewOnceMessage: { message: { imageMessage: {} } } },
      },
      { key: { id: 'm3', remoteJid: 'status@broadcast' }, messageTimestamp: 100, message: { conversation: 'Status' } },
    ],
  });
  assert.deepEqual(aliases, [{ lid: '333@lid', pn: '123@s.whatsapp.net' }]);
  assert.deepEqual(chats[0], { id: '333@lid', name: 'Conversation' });
  assert.deepEqual(contacts, [{ id: '333@lid', name: 'WhatsApp profile', savedName: 'Saved contact' }]);
  assert.deepEqual(messages, [
    { id: 'm1', chatId: '333@lid', senderId: '333@lid', timestamp: 100_000, fromMe: false, text: '🌻' },
  ]);
});

test('the adapter sends Unicode and image buffers and verifies group participant membership', async (t) => {
  const { adapter, chats, sends, sockets } = await createFixture(t);
  sockets[0].ev.emit('connection.update', { connection: 'open' });
  const data = Buffer.from([1, 2, 3]);
  assert.deepEqual(await adapter.sendMessage('123@s.whatsapp.net', { text: 'Hello 🌻' }), { id: 'sent-id' });
  await adapter.sendMessage('123@s.whatsapp.net', {
    text: 'Caption 🎉',
    media: { type: 'image', data, mimeType: 'image/png' },
  });
  assert.deepEqual(sends, [
    { id: '123@s.whatsapp.net', content: { text: 'Hello 🌻', linkPreview: null } },
    {
      id: '123@s.whatsapp.net',
      content: { image: data, mimetype: 'image/png', jpegThumbnail: null, caption: 'Caption 🎉' },
    },
  ]);
  assert.deepEqual(await adapter.createGroup('Test group', ['123@s.whatsapp.net', '444@lid']), {
    id: '42@g.us',
    participants: [
      { id: '123@s.whatsapp.net', status: 'added' },
      { id: '444@lid', status: 'unconfirmed' },
    ],
  });
  assert.deepEqual(chats, [{ id: '42@g.us', name: 'Test group' }]);
});
