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

async function createFixture(t, initialize, waitForStartup = true) {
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
        async initialize() {
          this.pupPage = new EventEmitter();
          this._registerFramenavigatedHandler();
          await initialize?.(this, clients.length);
        }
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
  const startup = adapter.start();
  if (waitForStartup) await startup;
  return { adapter, statuses, messages, contacts, chats, aliases, sends, clients };
}

test('the adapter persists a WhatsApp Web session, exposes pairing, and syncs saved contact names', async t => {
  const { statuses, contacts, chats, aliases, clients } = await createFixture(t);
  const client = clients[0];
  assert.equal(client.options.authStrategy.options.clientId, 'whatsapp');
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
    { id: 'incoming-id', webId: 'false_333@c.us_incoming-id', chatId: '333@s.whatsapp.net', senderId: '333@s.whatsapp.net', timestamp: 100_000, fromMe: false, text: 'hello' },
    { id: 'outgoing-id', webId: 'true_333@c.us_outgoing-id', chatId: '333@s.whatsapp.net', senderId: '555@s.whatsapp.net', timestamp: 101_000, fromMe: true, text: 'reply' },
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

test('a startup timeout releases Chromium before retrying the same profile', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const retry = Promise.withResolvers();
  const { clients, statuses } = await createFixture(t, (client, attempt) => {
    if (attempt === 1) throw Object.assign(new Error('Waiting failed'), { name: 'TimeoutError' });
    retry.resolve(client);
  });
  assert.equal(clients[0].destroyed, true);
  clients[0].emit('ready');
  assert.equal(statuses.at(-1).state, 'disconnected');
  t.mock.timers.tick(1500);
  const next = await retry.promise;
  assert.deepEqual(next.options.authStrategy.options, clients[0].options.authStrategy.options);
  next.emit('ready');
  assert.equal(statuses.at(-1).state, 'connected');
});

test('logout replaces the client once without rebinding QR on the old page', async t => {
  const paired = Promise.withResolvers();
  const { clients, statuses } = await createFixture(t, (client, attempt) => {
    if (attempt === 2) paired.resolve(client);
  });
  const old = clients[0];
  let injections = 0;
  old.inject = async () => { injections++; };
  old.pupPage.evaluate = async () => false;
  const frame = { parentFrame: () => null, url: () => 'https://web.whatsapp.com/?post_logout=1' };
  old.pupPage.emit('framenavigated', frame);
  old.pupPage.emit('framenavigated', frame);
  const next = await paired.promise;
  assert.equal(old.destroyed, true);
  assert.equal(injections, 0);
  assert.equal(clients.length, 2);
  next.emit('qr', 'fresh');
  old.emit('qr', 'stale');
  assert.deepEqual(statuses.at(-1), { state: 'pairing', qr: 'fresh' });
});

test('rejected page injections disconnect only the affected client', async t => {
  const { clients, statuses } = await createFixture(t);
  const client = clients[0];
  client.pupPage.evaluate = async () => false;
  client.inject = async () => { throw new Error('onQRChangedEvent already exists'); };
  client.pupPage.emit('framenavigated', { parentFrame: () => null, url: () => 'https://web.whatsapp.com/' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(client.destroyed, true);
  assert.equal(statuses.at(-1).state, 'disconnected');
});

test('device-qualified group authors use the user ID for contact lookup', async t => {
  const { clients, messages } = await createFixture(t);
  const lookups = [];
  clients[0].getContactById = async value => { lookups.push(value); return null; };
  clients[0].emit('message_create', {
    id: { id: 'group-message' }, from: '123@g.us', author: '456:7@lid',
    timestamp: 100, type: 'chat', body: 'hello', getChat: async () => null,
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(messages[0].senderId, '456@lid');
  assert.deepEqual(lookups, ['456@lid']);
});

test('a temporary disconnect preserves the linked browser profile', async t => {
  const { writeFile, readFile, mkdir } = await import('node:fs/promises');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const retry = Promise.withResolvers();
  const { clients } = await createFixture(t, (client, attempt) => {
    if (attempt === 2) retry.resolve(client);
  });
  const old = clients[0];
  const directory = old.options.authStrategy.options.dataPath;
  await mkdir(directory, { recursive: true });
  const marker = join(directory, 'profile-marker');
  await writeFile(marker, 'linked');
  old.emit('disconnected', 'NETWORK');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(old.destroyed, true);
  t.mock.timers.tick(1500);
  const next = await retry.promise;
  assert.equal(next.options.authStrategy.options.dataPath, directory);
  assert.equal(await readFile(marker, 'utf8'), 'linked');
});

test('a disconnect during startup retries after the first initialize settles', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const retry = Promise.withResolvers();
  const { clients } = await createFixture(t, async (client, attempt) => {
    if (attempt === 2) return retry.resolve(client);
    client.emit('disconnected', 'NETWORK');
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(1500);
    throw new Error('target closed');
  });
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(1500);
  assert.equal(await retry.promise, clients[1]);
  assert.equal(clients.length, 2);
  assert.equal(clients[0].destroyed, true);
});

test('a stalled initialize retries only its own profile and ignores late events', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const healthy = await createFixture(t, client => client.emit('ready'));
  const started = Promise.withResolvers();
  const recovered = Promise.withResolvers();
  const fixture = createFixture(t, (client, attempt) => {
    if (attempt === 1) {
      started.resolve(client);
      return new Promise(() => {});
    }
    client.emit('ready');
    recovered.resolve(client);
  });
  const stuck = await started.promise;
  t.mock.timers.tick(120_000);
  const { statuses } = await fixture;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stuck.destroyed, true);
  assert.match(statuses.at(-1).warning, /Retrying/);
  t.mock.timers.tick(1500);
  const next = await recovered.promise;
  assert.equal(next.options.authStrategy.options.dataPath, stuck.options.authStrategy.options.dataPath);
  stuck.emit('qr', 'obsolete');
  assert.equal(statuses.at(-1).state, 'connected');
  assert.equal(healthy.clients.length, 1);
  assert.equal(healthy.statuses.at(-1).state, 'connected');
  assert.ok(!healthy.clients[0].destroyed);
});

test('QR scanning pauses the deadline and authentication starts a new ready deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { clients, statuses } = await createFixture(t);
  const client = clients[0];
  client.emit('qr', 'waiting');
  t.mock.timers.tick(300_000);
  assert.equal(statuses.at(-1).state, 'pairing');
  assert.ok(!client.destroyed);
  client.emit('authenticated');
  t.mock.timers.tick(119_999);
  assert.ok(!client.destroyed);
  t.mock.timers.tick(1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(client.destroyed, true);
  assert.equal(statuses.at(-1).state, 'disconnected');
});

test('manual reconnect interrupts a stalled startup without waiting for the deadline', async t => {
  const started = Promise.withResolvers();
  const { adapter, clients, statuses } = await createFixture(t, (client, attempt) => {
    if (attempt === 1) {
      started.resolve(client);
      return new Promise(() => {});
    }
    client.emit('qr', 'new');
  }, false);
  const old = await started.promise;
  await adapter.reconnect({ reauthenticate: true });
  assert.equal(old.destroyed, true);
  assert.equal(clients.length, 2);
  assert.equal(statuses.at(-1).state, 'pairing');
});

test('unresponsive browser cleanup cannot block the next attempt', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const retry = Promise.withResolvers();
  const { clients } = await createFixture(t, (client, attempt) => {
    if (attempt === 2) retry.resolve(client);
  });
  const signals = [];
  const old = clients[0];
  old.destroy = () => new Promise(() => {});
  old.pupBrowser = { process: () => ({ exitCode: null, kill: signal => signals.push(signal) }) };
  old.emit('disconnected', 'NETWORK');
  t.mock.timers.tick(15_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(signals, ['SIGTERM']);
  t.mock.timers.tick(1500);
  const next = await retry.promise;
  assert.notEqual(next, old);
});

test('a saved contact can be looked up without a direct chat', async t => {
  const { adapter, clients } = await createFixture(t);
  const client = clients[0];
  client.emit('ready');
  client.getContactById = async id => {
    assert.equal(id, '123@c.us');
    return { getAbout: async () => 'available' };
  };
  assert.deepEqual(await adapter.chatDetails('123@s.whatsapp.net'), { about: 'available' });
});

test('chat fallback distinguishes unavailable About from a missing contact', async t => {
  const { adapter, clients } = await createFixture(t);
  const client = clients[0];
  client.emit('ready');
  client.getContactById = async () => { throw new Error('lookup unavailable'); };
  client.getChatById = async () => ({
    getContact: async () => ({ getAbout: async () => { throw new Error('About unavailable'); } }),
  });
  assert.deepEqual(await adapter.chatDetails('123@lid'), { about: null, aboutUnavailable: true });
  client.getChatById = async () => null;
  await assert.rejects(adapter.chatDetails('123@lid'), /Live contact unavailable/);
});

test('connection events bound history, rate-limit network failures and exclude private data', async t => {
  const { adapter, clients } = await createFixture(t);
  const client = clients[0];
  client.emit('qr', 'private-pairing-value');
  const failed = {
    failure: () => ({ errorText: 'net::ERR_NAME_NOT_RESOLVED' }),
    url: () => 'https://web.whatsapp.com/private-path?token=private-token',
  };
  for (let i = 0; i < 10; i++) client.pupPage.emit('requestfailed', failed);
  client.emit('change_state', 'private-state');
  client.emit('disconnected', 'private-reason');
  const events = adapter.connectionEvents();
  assert.equal(events.filter(e => e.phase === 'network_failure').length, 1);
  assert.doesNotMatch(JSON.stringify(events), /private/);
  assert.equal(events.at(-1).phase, 'disconnected');
  const other = await createFixture(t);
  for (let i = 0; i < 40; i++) other.clients[0].emit('change_state', 'OPENING');
  assert.equal(other.adapter.connectionEvents().length, 32);
  assert.equal(other.adapter.connectionEvents().some(e => e.phase === 'network_failure'), false);
});

test('a late snapshot failure cannot overwrite a disconnected state', async t => {
  const { clients, statuses } = await createFixture(t);
  const snapshot = Promise.withResolvers();
  const client = clients[0];
  client.getChats = () => snapshot.promise;
  client.emit('ready');
  await new Promise(resolve => setImmediate(resolve));
  client.pupPage.emit('error', new Error('page crashed'));
  snapshot.reject(new Error('target closed'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(statuses.at(-1).state, 'disconnected');
});

test('a missing getStatus method disables only About for the current browser', async t => {
  const { adapter, clients } = await createFixture(t);
  let calls = 0;
  const client = clients[0];
  client.emit('ready');
  client.getContactById = async () => ({
    getAbout: async () => { calls++; throw new TypeError('window.require(...).getStatus is not a function'); },
  });
  for (const id of ['123@lid', '456@lid']) {
    assert.equal((await adapter.chatDetails(id)).aboutUnavailable, true);
  }
  assert.equal(calls, 1);
  await adapter.reconnect();
  clients[1].emit('ready');
  clients[1].getContactById = async () => ({ getAbout: async () => 'available' });
  assert.equal((await adapter.chatDetails('123@lid')).about, 'available');
});

test('attachments use exact group keys and reject unrelated or protected messages before downloading', async t => {
  const { adapter, clients, messages } = await createFixture(t)
  const client = clients[0]
  client.emit('ready')
  let calls = 0
  const key = 'false_100@g.us_file_200@lid'
  const message = {
    id: { id: 'file', _serialized: key }, from: '100@g.us', author: '200@lid',
    fromMe: false, timestamp: 100, type: 'ptt', hasMedia: true,
    async downloadMedia() { calls++; return { mimetype: 'audio/ogg', data: 'AQI=' } },
  }
  client.emit('message_create', message)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(messages[0].webId, key)
  assert.equal(calls, 0)
  client.getMessageById = async id => id === key ? message : null
  assert.equal((await adapter.downloadAttachment(messages[0])).data, 'AQI=')
  for (const change of [{ from: '300@g.us' }, { id: { id: 'other' } }, { isEphemeral: true },
    { _data: { isViewOnce: true } }, { hasMedia: false }]) {
    client.getMessageById = async () => ({ ...message, ...change })
    assert.equal(await adapter.downloadAttachment(messages[0]), null)
  }
  assert.equal(calls, 1)
})

test('voice reactions use the stored key, without downloading audio or removing an existing reaction first', async t => {
  const { adapter, clients, messages } = await createFixture(t)
  const client = clients[0]
  client.emit('ready')
  const calls = []
  const voice = {
    type: 'ptt', from: '111@lid', fromMe: false, timestamp: 100, hasMedia: true,
    id: { id: 'note', _serialized: 'false_111@lid_note' },
    async react(emoji) { calls.push(emoji) },
    async downloadMedia() { assert.fail('Unexpected download') },
  }
  client.emit('message_create', voice)
  await new Promise(resolve => setImmediate(resolve))
  const keys = []
  client.getMessageById = async key => {
    keys.push(key)
    return key === voice.id._serialized ? voice : null
  }
  for (const emoji of ['👍', '❤️', '']) {
    const result = await adapter.reactToMessage(messages[0], emoji, ['222@s.whatsapp.net', '111@lid'], () => true)
    assert.deepEqual(result, { id: 'note' })
  }
  assert.deepEqual(calls, ['👍', '❤️', ''])
  assert.deepEqual(keys, Array(3).fill(voice.id._serialized))
})

test('legacy reactions resolve phone aliases and group participants, including outgoing notes', async t => {
  const { adapter, clients } = await createFixture(t)
  const client = clients[0]
  client.emit('ready')
  const written = []
  for (const [chatId, key, from, to, fromMe, senderId] of [
    ['222@s.whatsapp.net', 'false_111@lid_note', '111@lid', '555@c.us', false, '111@lid'],
    ['123@g.us', 'false_123@g.us_note_444@lid', '123@g.us', '555@c.us', false, '444@lid'],
    ['222@s.whatsapp.net', 'true_222@c.us_note', '555@c.us', '222@c.us', true, '555@s.whatsapp.net'],
  ]) {
    client.getMessageById = async candidate => {
      if (candidate !== key) throw new Error('Missing key')
      return { id: { id: 'note' }, from, fromMe, to, author: senderId, react: async () => written.push(key) }
    }
    const aliases = chatId.endsWith('@g.us') ? [chatId] : [chatId, '111@lid']
    await adapter.reactToMessage({ chatId, id: 'note', fromMe, senderId }, '❤️', aliases, () => true)
  }
  assert.equal(written.length, 3)
})

test('reject wrong targets and revoked permissions, and never repeat an uncertain reaction write', async t => {
  const { adapter, clients } = await createFixture(t)
  const client = clients[0]
  client.emit('ready')
  let writes = 0
  const source = { chatId: '123@g.us', id: 'note', senderId: '456@lid', fromMe: false }
  const message = {
    id: { id: 'note' }, from: source.chatId, author: source.senderId, fromMe: false,
    async react() { writes++; throw new Error('write outcome unknown') },
  }
  const run = (authorized = true) => adapter.reactToMessage(source, '👍', [source.chatId], () => authorized)
  for (const change of [{ from: '999@g.us' }, { id: { id: 'other' } }, { fromMe: true }, { author: '789@lid' }]) {
    client.getMessageById = async () => ({ ...message, ...change })
    await assert.rejects(run(), /resolve/)
  }
  client.getMessageById = async () => message
  await assert.rejects(run(false), /permission changed/)
  assert.equal(writes, 0)
  await assert.rejects(run(), /did not confirm the reaction/)
  assert.equal(writes, 1)
})

test('group image replies use the original participant-qualified key and never downgrade to plain text', async t => {
  const { adapter, clients, sends } = await createFixture(t);
  const client = clients[0];
  client.emit('ready');
  const chatId = '42@g.us';
  const source = { chatId, id: 'test-photo', senderId: '101@lid', fromMe: false,
    webId: 'false_42@g.us_test-photo_101:2@lid' };
  const lookups = [];
  client.getMessageById = async key => {
    lookups.push(key);
    return key === source.webId ? {
      id: { id: 'test-photo', _serialized: key },
      from: chatId, fromMe: false, author: '101:2@lid', type: 'image',
    } : null;
  };
  await adapter.sendMessage(chatId, { text: 'A test reply', replySource: source });
  assert.deepEqual(lookups, [source.webId]);
  assert.deepEqual(sends[0], { chatId, content: 'A test reply',
    options: { quotedMessageId: source.webId, ignoreQuoteErrors: false } });
  await assert.rejects(adapter.sendMessage(chatId, {
    text: 'Forbidden reply', replySource: source, authorized: () => false,
  }), /permission changed/);
  client.getMessageById = async () => ({
    id: { id: 'test-photo', _serialized: source.webId },
    from: '43@g.us', fromMe: false, author: '101@lid',
  });
  await assert.rejects(adapter.sendMessage(chatId, { text: 'Wrong group', replySource: source }), /not found/);
  assert.equal(sends.length, 1);
});

test('group metadata accepts device-qualified member addresses without duplicate tags', async t => {
  const { adapter, clients } = await createFixture(t);
  const client = clients[0];
  client.emit('ready');
  client.chatDetails = { '42@g.us': { isGroup: true, participants: [
    { id: id('101:2@lid') }, { id: id('101@lid') }, { id: id('102@c.us') },
  ] } };
  assert.deepEqual((await adapter.chatDetails('42@g.us')).members, ['101@lid', '102@s.whatsapp.net']);
});
