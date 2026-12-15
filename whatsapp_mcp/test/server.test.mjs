import pkg from '../package.json' with { type: 'json' };
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { startServers } from '../src/server.mjs';

const ALICE = '15550000101@s.whatsapp.net';
const BOB = '15550000102@s.whatsapp.net';
const ALICE_LID = '100001@lid';
const FAMILY = '100000001@g.us';
const GROUP = '100000002@g.us';
const historyTimestamp = Date.UTC(2025, 11, 1);

function fakeWhatsApp() {
  const adapters = new Map();

  function adapterFactory({ slug, ...events }) {
    const calls = [];
    const adapter = {
      events,
      calls,
      async start() {
        events.onStatus({ state: 'connected' });
      },
      async stop() {},
      async chatDetails(id) {
        return id === FAMILY
          ? { name: 'Family 👋', description: 'Weekend plans', members: [ALICE_LID, BOB] }
          : { about: 'Available ☀️' };
      },
      async sendMessage(chatId, message) {
        calls.push({ tool: 'send_message', chatId, message });
        return { id: 'sent-message' };
      },
      async createGroup(subject, participantIds) {
        calls.push({ tool: 'create_group', subject, participantIds });
        return {
          id: GROUP,
          participants: participantIds.map((id) => ({ id, status: '200' })),
        };
      },
    };
    adapters.set(slug, adapter);
    return adapter;
  }

  return { adapters, adapterFactory };
}

async function respondWithJson(response) {
  const body = await response.text();
  return body ? JSON.parse(body) : undefined;
}

async function fixture(t, { ingressOnly = false, nativeFetch, logger } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'ha-whatsapp-mcp-'));
  const provider = fakeWhatsApp();
  let servers;
  let mcpBase;
  let adminBase;
  let requestId = 0;

  t.after(async () => {
    await servers?.close();
    await rm(directory, { recursive: true, force: true });
  });

  async function start() {
    servers = await startServers({
      dataDir: directory,
      adminPort: 0,
      mcpPort: 0,
      ingressOnly,
      adapterFactory: provider.adapterFactory,
      nativeFetch,
      logger,
    });
    adminBase = `http://127.0.0.1:${servers.adminServer.address().port}`;
    mcpBase = `http://127.0.0.1:${servers.mcpServer.address().port}`;
  }

  await start();

  async function admin(path, method = 'GET', payload, marker = true) {
    const response = await fetch(new URL(path, adminBase), {
      method,
      headers: payload && {
        'content-type': 'application/json',
        ...(marker && { 'x-ha-whatsapp-admin': '1' }),
      },
      body: payload && JSON.stringify(payload),
    });
    return { status: response.status, body: await respondWithJson(response) };
  }

  async function update(path, method, payload) {
    const { status, body } = await admin(path, method, payload);
    assert.ok(status >= 200 && status < 300, JSON.stringify({ status, body }));
    return body;
  }

  async function mcp(account, method, params, token = account.token) {
    const response = await fetch(`${mcpBase}/mcp/whatsapp/${account.slug}`, {
      method: 'POST',
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        ...(token && { authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++requestId, method, params }),
    });
    const body = await response.text();
    if (!body) return { status: response.status };
    const data = response.headers.get('content-type')?.includes('text/event-stream')
      ? body.split(/\r?\n/).find((line) => line.startsWith('data: '))?.slice(6)
      : body;
    return {
      status: response.status,
      ...(response.ok && { envelope: JSON.parse(data) }),
    };
  }

  return {
    admin,
    mcp,
    get mcpBase() { return mcpBase; },
    async account(name) {
      return update('/api/accounts', 'POST', { name });
    },
    async patch(account, patch) {
      return update(`/api/accounts/${account.slug}`, 'PATCH', patch);
    },
    async policy(account, chatId, policy) {
      return update(`/api/accounts/${account.slug}/chats`, 'PUT', { chatId, policy });
    },
    tool(account, name, args = {}) {
      return mcp(account, 'tools/call', { name, arguments: args });
    },
    adapter(account) {
      const adapter = provider.adapters.get(account.slug);
      assert.ok(adapter, `no fake adapter for ${account.slug}`);
      return adapter;
    },
    async restart() {
      await servers.close();
      await start();
    },
  };
}

function result(response) {
  assert.equal(response.status, 200);
  assert.equal(response.envelope.jsonrpc, '2.0');
  assert.equal(response.envelope.error, undefined, JSON.stringify(response.envelope));
  assert.ok(response.envelope.result, JSON.stringify(response.envelope));
  return response.envelope.result;
}

function toolData(response) {
  const tool = result(response);
  assert.equal(Boolean(tool.isError), false, JSON.stringify(tool));
  return tool.structuredContent;
}

function assertToolDenied(response) {
  assert.equal(response.status, 200);
  assert.ok(response.envelope.error || response.envelope.result?.isError,
    JSON.stringify(response.envelope));
}

function addHistory(adapter) {
  adapter.events.onContacts([
    { id: ALICE, name: 'Alice Example' },
    { id: BOB, name: 'Bob Example' },
  ]);
  adapter.events.onChats([
    { id: ALICE, name: 'Alice Example' },
    { id: BOB, name: 'Bob Example' },
    { id: FAMILY, name: 'Family' },
  ]);
  adapter.events.onMessages([
    { id: 'a-01', chatId: ALICE, senderId: ALICE, text: 'Weekend plans 🎉', timestamp: historyTimestamp, fromMe: false },
    { id: 'a-02', chatId: ALICE, senderId: ALICE, text: 'Latest photo', timestamp: historyTimestamp + 1000, fromMe: false, mediaType: 'image' },
    { id: 'b-01', chatId: BOB, senderId: BOB, text: 'Excluded text', timestamp: historyTimestamp, fromMe: false },
  ]);
}

test('MCP routes authenticate and isolate separate normalized accounts', { timeout: 15_000 }, async (t) => {
  const app = await fixture(t);
  const personal = await app.account('CBPersonal');
  const secondary = await app.account('CBSecondary');
  assert.equal(personal.slug, 'cbpersonal');
  assert.notEqual(personal.token, secondary.token);

  const duplicate = await app.admin('/api/accounts', 'POST', { name: 'cbpersonal' });
  assert.ok(duplicate.status >= 400 && duplicate.status < 500);
  assert.equal((await app.admin('/api/accounts', 'POST', { name: 'Unauthorized' }, false)).status, 403);
  assert.equal((await fetch(`${app.mcpBase}/api/accounts`)).status, 404);

  const invalid = await app.mcp(personal, 'tools/list', undefined, '');
  assert.equal(invalid.status, 401);
  const crossed = await app.mcp(personal, 'tools/list', undefined, secondary.token);
  assert.ok([401, 403].includes(crossed.status));
  const browserRequest = await fetch(`${app.mcpBase}/mcp/whatsapp/${personal.slug}`, {
    method: 'POST',
    headers: { origin: 'https://example.test', authorization: `Bearer ${personal.token}` },
  });
  assert.equal(browserRequest.status, 403);

  const handshake = result(await app.mcp(personal, 'initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'WhatsApp MCP tests', version: '1.0.0' },
  }));
  assert.ok(handshake.capabilities.tools);
  assert.ok(handshake.serverInfo.name);
  const client = new Client({ name: 'Official SDK client', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${app.mcpBase}/mcp/whatsapp/${personal.slug}`), {
    requestInit: { headers: { Authorization: `Bearer ${personal.token}` } },
  });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.ok(tools.some(({ name }) => name === 'read_messages'));
    assert.ok(tools.some(({ name }) => name === 'list_incoming_messages'));
  } finally {
    await client.close();
  }

  addHistory(app.adapter(personal));
  assert.deepEqual(toolData(await app.tool(secondary, 'list_chats')).chats, []);
  assertToolDenied(await app.tool(secondary, 'read_messages', { chatId: ALICE }));
  await app.policy(secondary, ALICE, 'read');
  assert.deepEqual(toolData(await app.tool(secondary, 'read_messages', { chatId: ALICE })).messages, []);
});

test('ingress-only administration denies direct requests and is absent from MCP', { timeout: 15_000 }, async (t) => {
  const app = await fixture(t, { ingressOnly: true });

  assert.equal((await app.admin('/api/accounts')).status, 403);
  assert.equal((await app.admin('/api/accounts', 'POST', { name: 'Blocked' })).status, 403);
  assert.equal((await fetch(`${app.mcpBase}/api/accounts`)).status, 404);
});

test('token rotation revokes the previous credential', { timeout: 15_000 }, async (t) => {
  const app = await fixture(t);
  const account = await app.account('CBPersonal');
  const accountPath = `/api/accounts/${account.slug}`;

  assert.equal((await app.admin(accountPath)).body.token, undefined);
  const rotated = await app.admin(`${accountPath}/rotate-token`, 'POST', {});
  assert.equal(rotated.status, 200);
  assert.equal(typeof rotated.body.token, 'string');
  assert.notEqual(rotated.body.token, account.token);
  assert.equal((await app.mcp(account, 'tools/list')).status, 401);
  assert.ok(result(await app.mcp(account, 'tools/list', undefined, rotated.body.token)).tools.length);
});

test('new accounts block chats by default and per-chat permissions govern read tools', { timeout: 15_000 }, async (t) => {
  const app = await fixture(t);
  const account = await app.account('CBPersonal');
  const adapter = app.adapter(account);
  addHistory(adapter);

  assert.equal(account.defaultPolicy, undefined);
  assert.equal(account.allowSend, undefined);
  assert.deepEqual(toolData(await app.tool(account, 'list_chats')).chats, []);
  assert.deepEqual(toolData(await app.tool(account, 'list_contacts')).contacts, []);
  assertToolDenied(await app.tool(account, 'read_messages', { chatId: BOB }));

  await app.policy(account, ALICE, 'read');
  assert.deepEqual(toolData(await app.tool(account, 'list_chats')).chats.map(({ id }) => id), [ALICE]);
  assert.deepEqual(toolData(await app.tool(account, 'list_contacts', { query: 'alice' })).contacts.map(({ id }) => id), [ALICE]);
  const messages = toolData(await app.tool(account, 'read_messages', { chatId: ALICE, query: 'Weekend' })).messages;
  assert.deepEqual(messages.map(({ text }) => text), ['Weekend plans 🎉']);
  const firstPage = toolData(await app.tool(account, 'read_messages', { chatId: ALICE, limit: 1 })).messages;
  const nextPage = toolData(await app.tool(account, 'read_messages', { chatId: ALICE, limit: 1, offset: 1 })).messages;
  assert.deepEqual(firstPage.map(({ id }) => id), ['a-02']);
  assert.deepEqual(nextPage.map(({ id }) => id), ['a-01']);

  adapter.events.onAliases([{ lid: ALICE_LID, pn: ALICE }]);
  assert.equal(toolData(await app.tool(account, 'read_messages', { chatId: ALICE_LID })).messages.length, 2);
  await app.policy(account, ALICE, null);
  assertToolDenied(await app.tool(account, 'read_messages', { chatId: ALICE }));
  assertToolDenied(await app.tool(account, 'read_messages', { chatId: ALICE_LID }));
  assertToolDenied(await app.tool(account, 'read_messages', { chatId: ALICE.toUpperCase() }));
  assert.ok(!toolData(await app.tool(account, 'list_contacts')).contacts.some(({ id }) => id === ALICE));

  await app.policy(account, ALICE, 'read');
  assert.equal(toolData(await app.tool(account, 'read_messages', { chatId: ALICE })).messages.length, 2);
});

test('list_incoming_messages drains multiple permitted chats in ingestion order and filters old bodies', { timeout: 15_000 }, async (t) => {
  const app = await fixture(t);
  const account = await app.account('Feed');
  await app.policy(account, ALICE, 'read');
  await app.policy(account, BOB, 'read_send');
  const now = Date.now();
  const since = new Date(now - 5_000).toISOString();
  app.adapter(account).events.onMessages([
    { id: 'alice-new', chatId: ALICE, senderId: ALICE, text: 'new first', timestamp: now - 10_000 },
    { id: 'bob-out', chatId: BOB, senderId: ALICE, text: 'outgoing', timestamp: now - 20_000, fromMe: true },
    { id: 'alice-late', chatId: ALICE, senderId: ALICE, text: 'late sync', timestamp: now - 60_000, mediaType: 'image' },
    { id: 'alice-old', chatId: ALICE, text: 'too old', timestamp: now - 2 * 60 * 60 * 1000 - 1 },
    { id: 'blocked', chatId: FAMILY, text: 'not permitted', timestamp: now - 1_000 },
  ]);

  const first = toolData(await app.tool(account, 'list_incoming_messages', { since, limit: 2 }));
  assert.deepEqual(first.messages.map(({ message_id, chat_id }) => [message_id, chat_id]), [
    ['alice-new', ALICE], ['bob-out', BOB],
  ]);
  assert.equal(first.messages[1].from_me, true);
  assert.match(first.messages[0].first_seen_at, /^\d{4}-\d\d-\d\dT.*Z$/);
  assert.equal(first.has_more, true);

  const last = toolData(await app.tool(account, 'list_incoming_messages', { cursor: first.next_cursor, limit: 2 }));
  assert.deepEqual(last.messages.map(({ message_id, text, media_type }) => [message_id, text, media_type]), [
    ['alice-late', 'late sync', 'image'],
  ]);
  assert.equal(last.has_more, false);
  const afterLast = toolData(await app.tool(account, 'list_incoming_messages', { cursor: last.next_cursor }));
  assert.deepEqual(afterLast.messages, []);
  assert.equal(afterLast.has_more, false);
  assert.ok(!JSON.stringify([first, last, afterLast]).includes('too old'));
  assert.ok(!JSON.stringify([first, last, afterLast]).includes('not permitted'));
});

test('empty feed cursor resumes at new arrivals and survives an app restart', { timeout: 15_000 }, async (t) => {
  const app = await fixture(t);
  const account = await app.account('Resume');
  await app.policy(account, ALICE, 'read');
  const since = new Date(Date.now() - 1_000).toISOString();
  const empty = toolData(await app.tool(account, 'list_incoming_messages', { since }));
  assert.deepEqual(empty.messages, []);
  assert.equal(empty.has_more, false);

  app.adapter(account).events.onMessages([
    { id: 'arrived-after-empty', chatId: ALICE, text: 'new', timestamp: Date.now() },
  ]);
  await app.restart();
  const resumed = toolData(await app.tool(account, 'list_incoming_messages', { cursor: empty.next_cursor }));
  assert.deepEqual(resumed.messages.map(({ message_id }) => message_id), ['arrived-after-empty']);
});

test('messages arriving between pages remain visible after the saved checkpoint', { timeout: 15_000 }, async (t) => {
  const app = await fixture(t);
  const account = await app.account('Arrivals');
  await app.policy(account, ALICE, 'read');
  await app.policy(account, BOB, 'read');
  await app.policy(account, FAMILY, 'read');
  const since = new Date(Date.now() - 1_000).toISOString();
  const adapter = app.adapter(account);
  adapter.events.onMessages([
    { id: 'first', chatId: ALICE, text: 'first', timestamp: Date.now() },
    { id: 'second', chatId: BOB, text: 'second', timestamp: Date.now() },
  ]);
  const first = toolData(await app.tool(account, 'list_incoming_messages', { since, limit: 1 }));
  assert.deepEqual(first.messages.map(({ message_id }) => message_id), ['first']);
  assert.equal(first.has_more, true);
  adapter.events.onMessages([
    { id: 'third', chatId: FAMILY, text: 'arrived later', timestamp: Date.now() },
  ]);
  const rest = toolData(await app.tool(account, 'list_incoming_messages', { cursor: first.next_cursor, limit: 10 }));
  assert.deepEqual(rest.messages.map(({ message_id }) => message_id), ['second', 'third']);
});

test('incoming feed rechecks chat policy on every cursor page and rejects crossed cursors', { timeout: 15_000 }, async (t) => {
  const app = await fixture(t);
  const account = await app.account('Revocation');
  await app.policy(account, ALICE, 'read');
  await app.policy(account, BOB, 'read');
  app.adapter(account).events.onMessages([
    { id: 'allowed-first', chatId: ALICE, text: 'first', timestamp: Date.now() },
    { id: 'will-be-revoked', chatId: BOB, text: 'private', timestamp: Date.now() },
  ]);
  const since = new Date(Date.now() - 1_000).toISOString();
  const first = toolData(await app.tool(account, 'list_incoming_messages', { since, limit: 1 }));
  assert.equal(first.has_more, true);
  await app.policy(account, BOB, null);
  const next = toolData(await app.tool(account, 'list_incoming_messages', { cursor: first.next_cursor }));
  assert.deepEqual(next.messages, []);
  assert.equal(next.has_more, false);

  const other = await app.account('Other');
  assertToolDenied(await app.tool(other, 'list_incoming_messages', { cursor: first.next_cursor }));
  assertToolDenied(await app.tool(account, 'list_incoming_messages', { since, cursor: first.next_cursor }));
  assertToolDenied(await app.tool(account, 'list_incoming_messages', { since: 'yesterday' }));
});

test('send and group tools require permission and enforce chat policy', { timeout: 15_000 }, async (t) => {
  const app = await fixture(t);
  const account = await app.account('CBPersonal');
  const adapter = app.adapter(account);
  addHistory(adapter);
  await app.policy(account, ALICE, 'read');

  assertToolDenied(await app.tool(account, 'send_message', { chatId: ALICE, text: 'Hello' }));
  assertToolDenied(await app.tool(account, 'create_group', { subject: 'Friends', participantIds: [ALICE] }));
  await app.patch(account, { allowCreateGroup: true });
  assertToolDenied(await app.tool(account, 'send_message', { chatId: BOB, text: 'No delivery' }));
  assertToolDenied(await app.tool(account, 'create_group', { subject: 'Friends', participantIds: [ALICE, BOB] }));
  assert.deepEqual(adapter.calls, []);
  await app.policy(account, ALICE, 'read_send');

  assert.equal(toolData(await app.tool(account, 'send_message', { chatId: ALICE, text: 'Hello 👋🏽' })).id, 'sent-message');
  assert.equal(adapter.calls[0].tool, 'send_message');
  assert.equal(adapter.calls[0].chatId, ALICE);
  assert.equal(adapter.calls[0].message.text, 'Hello 👋🏽');
  assert.equal(adapter.calls[0].message.media, undefined);

  const attachments = [
    { type: 'image', mimeType: 'image/png', bytes: Buffer.from('89504e470d0a1a0a00000000', 'hex') },
    { type: 'video', mimeType: 'video/mp4', bytes: Buffer.from('00000014667479706d70343200000000', 'hex') },
  ];
  for (const { type, mimeType, bytes } of attachments) {
    toolData(await app.tool(account, 'send_message', {
      chatId: ALICE,
      text: 'Caption 🎬',
      media: { type, mimeType, base64: bytes.toString('base64') },
    }));
    assert.deepEqual(adapter.calls.at(-1).message.media, { type, mimeType, data: bytes });
    assert.equal(adapter.calls.at(-1).message.text, 'Caption 🎬');
  }

  assertToolDenied(await app.tool(account, 'send_message', {
    chatId: ALICE,
    media: { type: 'image', mimeType: 'image/png', base64: 'not base64!' },
  }));
  assertToolDenied(await app.tool(account, 'send_message', {
    chatId: ALICE,
    media: { type: 'video', mimeType: 'image/png', base64: attachments[0].bytes.toString('base64') },
  }));
  assert.equal(adapter.calls.length, 3);

  const group = toolData(await app.tool(account, 'create_group', { subject: 'Friends', participantIds: [ALICE] }));
  assert.equal(group.id, GROUP);
  assert.deepEqual(adapter.calls.at(-1), { tool: 'create_group', subject: 'Friends', participantIds: [ALICE] });
  assertToolDenied(await app.tool(account, 'read_messages', { chatId: GROUP }));
});

test('MCP token, permissions and synced history survive a restart', { timeout: 15_000 }, async (t) => {
  const app = await fixture(t);
  const account = await app.account('CBPersonal');
  addHistory(app.adapter(account));
  await app.policy(account, ALICE, 'read_send');

  await app.restart();

  const response = toolData(await app.tool(account, 'read_messages', { chatId: ALICE }));
  assert.deepEqual(response.messages.map(({ id }) => id), ['a-02', 'a-01']);
  assertToolDenied(await app.tool(account, 'read_messages', { chatId: BOB }));
  assert.equal(toolData(await app.tool(account, 'send_message', { chatId: ALICE, text: 'After restart' })).id, 'sent-message');
});

test('chat search sorts by recent activity and profile details respect member access', async (t) => {
  const app = await fixture(t);
  const account = await app.account('Browse');
  const { events } = app.adapter(account);
  events.onAliases([{ lid: ALICE_LID, pn: ALICE }]);
  events.onContacts([{ id: ALICE, name: 'Élodie ☀️' }, { id: BOB, name: 'Bob' }]);
  events.onChats([{ id: FAMILY, name: 'Family 👋' }]);
  events.onMessages([
    { id: 'older', chatId: FAMILY, timestamp: historyTimestamp, text: 'A group message' },
    { id: 'newer', chatId: ALICE_LID, timestamp: historyTimestamp + 60_000, text: 'Hello' },
  ]);
  await app.policy(account, ALICE, 'read');
  await app.policy(account, FAMILY, 'read');
  const chats = toolData(await app.tool(account, 'list_chats')).chats;
  assert.deepEqual(chats.map(({ id }) => id), [ALICE, FAMILY]);
  assert.equal(chats[0].name, 'Élodie ☀️');
  assert.equal(chats[0].phoneNumber, '+15550000101');
  assert.equal(chats[0].lastActivity, historyTimestamp + 60_000);
  for (const query of ['éLODIE', '☀️', '+1 (555) 000-0101']) {
    const matches = toolData(await app.tool(account, 'list_chats', { query })).chats;
    assert.deepEqual(matches.map(({ id }) => id), [ALICE]);
  }
  const group = toolData(await app.tool(account, 'get_chat_details', { chatId: FAMILY }));
  assert.equal(group.description, 'Weekend plans');
  assert.deepEqual(group.members.map(({ id }) => id), [ALICE_LID, BOB]);
  assert.equal(group.members[0].phoneNumber, null);
  assert.equal(toolData(await app.tool(account, 'get_chat_details', { chatId: ALICE })).about, 'Available ☀️');
  assertToolDenied(await app.tool(account, 'get_chat_details', { chatId: BOB }));
});

test('admin chat browsing returns five recent chats and searches contact-only matches', async (t) => {
  const app = await fixture(t);
  const account = await app.account('Pages');
  const { events } = app.adapter(account);
  events.onChats(Array.from({ length: 7 }, (_, n) => ({
    id: `123${n}@g.us`, name: `Group ${n} 🌿`, lastActivity: historyTimestamp + n,
  })));
  events.onContacts([{ id: ALICE, name: 'Alice 🌿' }]);
  const path = `/api/accounts/${account.slug}/chats`;
  const first = (await app.admin(path)).body;
  const next = (await app.admin(path + '?offset=5')).body;
  assert.deepEqual(first.chats.map(chat => chat.id), ['1236@g.us', '1235@g.us', '1234@g.us', '1233@g.us', '1232@g.us']);
  assert.equal(first.hasMore, true);
  assert.deepEqual(next.chats.map(chat => chat.id), ['1231@g.us', '1230@g.us']);
  assert.equal(next.hasMore, false);
  const query = encodeURIComponent('🌿');
  const search = (await app.admin(path + '?query=' + query)).body;
  const moreSearch = (await app.admin(path + '?offset=5&query=' + query)).body;
  assert.equal(search.chats.length, 5);
  assert.equal(search.hasMore, true);
  const matches = [...search.chats, ...moreSearch.chats].map(chat => chat.id);
  assert.deepEqual(matches, [ALICE, ...Array.from({ length: 7 }, (_, n) => `123${n}@g.us`)]);
  assert.equal(moreSearch.hasMore, false);

  await app.policy(account, ALICE, 'read_send');
  const overridden = (await app.admin(path + '?permission=read_send')).body;
  assert.deepEqual(overridden.chats.map(({ id }) => id), [ALICE]);
  const defaults = (await app.admin(path + '?permission=default')).body;
  assert.equal(defaults.chats.some(({ id }) => id === ALICE), false);
  assert.equal(defaults.hasMore, true);
  assert.equal((await app.admin(path + '?permission=write')).status, 400);
});

test('the webhook delegates login to Home Assistant and exposes only WhatsApp-scoped tokens', async (t) => {
  const calls = [];
  let admin = false;
  const app = await fixture(t, { nativeFetch: async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith('/admin')) {
      assert.equal(options.headers.Authorization, 'Bearer private-home-assistant-access');
      return new Response(null, { status: admin ? 204 : 403 });
    }
    if (options.body.get('action') === 'revoke') return new Response(null, { status: 200 });
    return Response.json({ access_token: 'private-home-assistant-access', refresh_token: 'private-core-refresh' });
  } });
  const account = await app.account('Native');
  const issuer = 'https://ha.example.com';
  const webhook = '/api/webhook/whatsapp_mcp_native';
  const resource = issuer + webhook;
  const configured = await app.admin('/api/accounts/native/oauth', 'POST', { action: 'enable', origin: issuer });
  assert.equal(configured.body.url, resource);
  const resourceResponse = await fetch(app.mcpBase + webhook);
  assert.equal(resourceResponse.status, 401);
  assert.match(resourceResponse.headers.get('www-authenticate'), /oauth-protected-resource\/api\/webhook/);
  const redirect_uri = 'https://chatgpt.com/connector/oauth/test-connector';
  const otherClient = await fetch(app.mcpBase + '/oauth/whatsapp/register', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] }),
  });
  assert.equal(otherClient.status, 400);
  const legacy = await fetch(app.mcpBase + account.endpoint + '/connect/' + 'X'.repeat(43));
  assert.equal(legacy.status, 404);
  const client = await fetch(app.mcpBase + '/oauth/whatsapp/register', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [redirect_uri], token_endpoint_auth_method: 'none' }),
  });
  assert.equal(client.status, 201);
  const { client_id } = await client.json();
  const verifier = 'x'.repeat(43);
  const code_challenge = createHash('sha256').update(verifier).digest('base64url');
  const args = new URLSearchParams({ client_id, redirect_uri, response_type: 'code', code_challenge,
    code_challenge_method: 'S256', resource, state: 'outer-state' });
  async function login() {
    const response = await fetch(app.mcpBase + '/oauth/whatsapp/authorize?' + args, { redirect: 'manual' });
    const redirect = new URL(response.headers.get('location'));
    assert.equal(redirect.origin + redirect.pathname, issuer + '/auth/authorize');
    assert.equal(redirect.searchParams.get('code_challenge_method'), 'S256');
    return fetch(app.mcpBase + '/oauth/whatsapp/ha-callback?' +
      new URLSearchParams({ code: 'native-code', state: redirect.searchParams.get('state') }), { redirect: 'manual' });
  }
  assert.equal((await login()).status, 403);
  admin = true;
  const approved = await login();
  assert.equal(approved.status, 303);
  const redirect = new URL(approved.headers.get('location'));
  assert.equal(redirect.searchParams.get('state'), 'outer-state');
  const token = await fetch(app.mcpBase + '/oauth/whatsapp/token', {
    method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code: redirect.searchParams.get('code'),
      client_id, redirect_uri, resource, code_verifier: verifier }),
  });
  assert.equal(token.status, 200, await token.clone().text());
  const { access_token, refresh_token } = await token.json();
  assert.notEqual(access_token, 'private-home-assistant-access');
  assert.ok(calls.some(({ options }) => options.body?.get('action') === 'revoke'));
  const request = token => fetch(app.mcpBase + webhook, {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'content-type': 'application/json',
      accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert.equal((await request(account.token)).status, 401);
  const tools = await (await request(access_token)).json();
  assert.ok(tools.result.tools.length);
  assert.ok(tools.result.tools.every(tool => tool.annotations.readOnlyHint));
  const refresh = audience => fetch(app.mcpBase + '/oauth/whatsapp/token', {
    method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token,
      client_id, resource: audience }),
  });
  assert.equal((await refresh(issuer + '/api/webhook/whatsapp_mcp_other')).status, 400);
  const refreshed = await refresh(resource);
  assert.equal(refreshed.status, 200);
  const newAccess = (await refreshed.json()).access_token;
  assert.equal((await refresh(resource)).status, 400);
  await app.admin('/api/accounts/native/oauth', 'POST', { action: 'disable' });
  assert.equal((await request(newAccess)).status, 404);
});

test('connection status reports pairing without exposing QR or other profiles', async t => {
  const app = await fixture(t);
  const first = await app.account('First');
  const second = await app.account('Second');
  app.adapter(first).events.onStatus({ state: 'pairing', qr: 'private-code' });
  assert.deepEqual(toolData(await app.tool(first, 'get_connection_status')), {
    version: pkg.version, state: 'pairing', pairingRequired: true, recentEvents: [],
  });
  assert.equal(toolData(await app.tool(second, 'get_connection_status')).state, 'connected');
});

test('partial About failures and failed lookups return a diagnostic reference', async t => {
  const app = await fixture(t);
  const account = await app.account('Partial');
  const adapter = app.adapter(account);
  addHistory(adapter);
  await app.policy(account, ALICE, 'read');
  adapter.chatDetails = async () => ({ about: null, aboutUnavailable: true });
  const partial = toolData(await app.tool(account, 'get_chat_details', { chatId: ALICE }));
  assert.equal(partial.aboutUnavailable, true);
  assert.match(partial.request_id, /^[a-f0-9-]{36}$/);
  adapter.chatDetails = async () => { throw new Error('lookup failed'); };
  const failed = toolData(await app.tool(account, 'get_chat_details', { chatId: ALICE }));
  assert.equal(failed.detailsAvailable, false);
  assert.match(failed.request_id, /^[a-f0-9-]{36}$/);
  assert.notEqual(failed.request_id, partial.request_id);
});

test('attachment links work across authenticated HTTP requests and restarts', async t => {
  const app = await fixture(t);
  const account = await app.account('testmedia');
  const chatId = '100@g.us';
  const adapter = app.adapter(account);
  adapter.events.onMessages([{ chatId, id: 'test-file', timestamp: 100, mediaType: 'document' }]);
  adapter.downloadAttachment = async () => ({ mimetype: 'application/pdf', data: 'AQID' });
  await app.policy(account, chatId, 'read');
  const tool = result(await app.tool(account, 'download_attachment', { chatId, messageId: 'test-file' }));
  const { uri } = tool.content.find(block => block.type === 'resource_link');
  await app.restart();
  assert.equal((await app.mcp(account, 'resources/read', { uri }, '')).status, 401);
  const read = await app.mcp(account, 'resources/read', { uri });
  assert.deepEqual(result(read).contents, [{ uri, mimeType: 'application/pdf', blob: 'AQID' }]);
  await app.policy(account, chatId, null);
  assert.equal((await app.mcp(account, 'resources/read', { uri })).envelope.error.code, -32002);
});

test('reaction tool resolves the stored voice key after restart and enforces chat policy', async t => {
  const app = await fixture(t)
  const account = await app.account('Voice')
  const webId = 'false_' + ALICE_LID + '_note'
  const { events } = app.adapter(account)
  events.onMessages([{ chatId: ALICE_LID, id: 'note', webId, timestamp: 100, mediaType: 'audio', fromMe: false }])
  events.onAliases([{ lid: ALICE_LID, pn: ALICE }])
  await app.restart()
  const calls = []
  app.adapter(account).reactToMessage = async (source, emoji, addresses, authorized) => {
    calls.push({ source, emoji, addresses, permitted: authorized() })
    return { id: source.id }
  }
  const react = emoji => app.tool(account, 'react_to_message', { chatId: ALICE, messageId: 'note', emoji })
  assertToolDenied(await react('👍'))
  await app.policy(account, ALICE, 'read')
  assertToolDenied(await react('👍'))
  await app.policy(account, ALICE, 'read_send')
  assert.deepEqual(toolData(await react('❤️')), { id: 'note' })
  assert.deepEqual(toolData(await react('')), { id: 'note' })
  assert.deepEqual(calls.map(c => c.emoji), ['❤️', ''])
  assert.equal(calls[0].source.webId, webId)
  assert.equal(calls[0].source.chatId, ALICE_LID)
  assert.equal(calls[0].permitted, true)
  assert.deepEqual(calls[0].addresses, [ALICE, ALICE_LID])
})

test('MCP 400 diagnostics classify rejected requests without recording client values', async t => {
  const records = [];
  const app = await fixture(t, { logger: { warn(line) {
    if (line.includes('"event":"http_request"')) records.push(JSON.parse(line));
  }, info() {}, error() {} } });
  const account = await app.account('Example');
  async function post(body, version) {
    const response = await fetch(`${app.mcpBase}/mcp/whatsapp/${account.slug}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${account.token}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        ...(version && { 'mcp-protocol-version': version }),
      },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    await response.text();
    return response.status;
  }
  assert.equal(await post('{private-marker'), 400);
  assert.equal(await post({ jsonrpc: '1.0', method: 'private-marker', params: null }), 400);
  const list = { jsonrpc: '2.0', method: 'tools/list', id: 'private-marker' };
  assert.equal(await post(list, 'private-marker'), 400);
  assert.equal(await post(list, '2000-01-01'), 400);
  assert.equal(await post({ jsonrpc: '2.0', method: 'notifications/initialized' }), 202);
  assert.deepEqual(records.map(r => r.reason), [
    'invalid_json', 'invalid_json_rpc', 'unsupported_protocol', 'unsupported_protocol',
  ]);
  assert.equal(records[1].rpc_method, 'other');
  assert.equal(records[1].params_type, 'null');
  assert.equal(records[2].protocol_version, 'other');
  assert.equal(records[3].protocol_version, '2000-01-01');
  assert.equal(records[3].rpc_method, 'tools/list');
  assert.equal(records[3].id_type, 'string');
  assert.ok(!JSON.stringify(records).includes('private-marker'));
  assert.ok(!JSON.stringify(records).includes(account.token));
});

test('group membership and mentions do not open a member’s blocked direct chat', async t => {
  const app = await fixture(t);
  const account = await app.account('Group-mentions');
  const adapter = app.adapter(account);
  adapter.events.onAliases([{ lid: ALICE_LID, pn: ALICE }]);
  const details = () => app.tool(account, 'get_chat_details', { chatId: FAMILY });
  const mention = (member, chatId = FAMILY) => app.tool(account, 'send_message', {
    chatId, text: 'Hello @' + member.split('@')[0] + '!', mentions: [member],
  });
  assertToolDenied(await details());
  await app.policy(account, FAMILY, 'read');
  assert.deepEqual(toolData(await details()).members.map(m => m.id), [ALICE_LID, BOB]);
  assertToolDenied(await mention(ALICE_LID));
  await app.policy(account, FAMILY, 'read_send');
  assert.deepEqual(toolData(await mention(ALICE_LID)), { id: 'sent-message' });
  assert.deepEqual(adapter.calls.at(-1).message.mentions, [ALICE_LID]);
  assertToolDenied(await mention('12345@lid'));
  assertToolDenied(await app.tool(account, 'read_messages', { chatId: ALICE }));
  assertToolDenied(await app.tool(account, 'get_chat_details', { chatId: ALICE }));
  assertToolDenied(await mention(BOB, ALICE));
  assert.equal(adapter.calls.length, 1);
});

test('quoted sends use the synced message from the authorized chat only', async t => {
  const app = await fixture(t);
  const account = await app.account('Quoted-sends');
  const adapter = app.adapter(account);
  const webId = 'false_' + FAMILY + '_test-photo_' + ALICE_LID;
  adapter.events.onMessages([{ chatId: FAMILY, id: 'test-photo', webId,
    timestamp: 100, fromMe: false, senderId: ALICE_LID, mediaType: 'image' }]);
  const reply = chatId => app.tool(account, 'send_message', {
    chatId, text: 'A test reply', replyToMessageId: 'test-photo',
  });
  await app.policy(account, FAMILY, 'read_send');
  await app.policy(account, ALICE, 'read_send');
  assertToolDenied(await reply(ALICE));
  assert.deepEqual(toolData(await reply(FAMILY)), { id: 'sent-message' });
  assert.equal(adapter.calls.length, 1);
  assert.equal(adapter.calls[0].message.replySource.webId, webId);
  assert.deepEqual(adapter.calls[0].message.replyAddresses, [FAMILY]);
});
