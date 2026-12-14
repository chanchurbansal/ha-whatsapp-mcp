import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { openAccounts } from '../src/accounts.mjs'
import { openAttachments } from '../src/attachments.mjs'
import { createServer } from '../src/mcp.mjs'

const chatId = '101@s.whatsapp.net'
const day = 86400_000
const media = (value, mimetype = 'application/pdf') => ({
  data: Buffer.from(value).toString('base64'), mimetype, filename: '../sample.pdf',
})

async function directory(t) {
  const dir = await mkdtemp(join(tmpdir(), 'attachment-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function fixture(t, options) {
  const dir = await directory(t)
  const logs = []
  const log = line => logs.push(line)
  const logger = { info: log, warn: log, error: log }
  const accounts = openAccounts(dir, events => ({
    async start() { events.onStatus({ state: 'connected' }) }, async stop() {},
  }), logger, options)
  t.after(() => accounts.close())

  async function link(name) {
    const { slug, token } = accounts.add({ name })
    const authenticate = () => ({ account: accounts.authenticate(slug, 'Bearer ' + token) })
    const { account } = authenticate()
    const server = createServer(account, logger, { authenticate })
    const client = new Client({ name: 'synthetic', version: '1' })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await server.connect(a)
    await client.connect(b)
    t.after(() => client.close())
    const get = (messageId, id = chatId, delivery) => client.callTool({
      name: 'download_attachment', arguments: { chatId: id, messageId, delivery },
    })
    function seed(id) {
      account.store.saveMessages([{ chatId, id, timestamp: 100, mediaType: 'document' }])
    }
    return { account, client, get, seed, token }
  }
  return { accounts, logs, link }
}

test('MCP returns native media and embedded files only on demand and enforces account and chat access', async t => {
  const { accounts, link, logs } = await fixture(t)
  const a = await link('profile1')
  const b = await link('profile2')
  let calls = 0
  let sample
  a.account.adapter.downloadAttachment = async () => { calls++; return sample }
  const types = ['application/pdf', 'image/png', 'audio/mpeg', 'audio/ogg; codecs=opus',
    'video/mp4', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'image/webp']
  types.forEach((_, i) => a.seed('item' + i))
  assert.equal((await a.get('item0')).isError, true)
  assert.equal(calls, 0)
  a.account.store.setPolicy(chatId, 'read')
  for (const [i, type] of types.entries()) {
    sample = media('synthetic-' + i, type)
    const { content } = await a.get('item' + i)
    const mimeType = type.split(';')[0]
    assert.deepEqual(JSON.parse(content[0].text), { filename: 'sample.pdf', size: 11, mimeType })
    const native = /^(image|audio)\//.test(type)
    assert.equal(content[1].type, native ? type.split('/')[0] : 'resource')
    assert.equal(native ? content[1].data : content[1].resource.blob, sample.data)
    assert.equal(native ? content[1].mimeType : content[1].resource.mimeType, mimeType)
    assert.equal(content[2].type, 'resource_link')
    assert.match(content[2].uri, /^whatsapp:\/\/attachments\/[a-f0-9-]{36}$/)
    const { contents } = await a.client.readResource({ uri: content[2].uri })
    assert.deepEqual(contents, [{ uri: content[2].uri, mimeType, blob: sample.data }])
  }
  a.account.status.state = 'disconnected'
  a.account.store.saveAliases([{ lid: '202@lid', pn: chatId }])
  assert.equal((await a.get('item0', '202@lid')).content[1].resource.blob, media('synthetic-0').data)
  a.account.store.setPolicy(chatId, null)
  assert.ok((await a.get('item0')).isError)
  assert.equal(calls, types.length)
  assert.throws(() => accounts.authenticate('profile1', 'Bearer ' + b.token))
  b.account.store.setPolicy(chatId, 'read_send')
  b.account.adapter.downloadAttachment = async () => media('distinct')
  assert.ok((await b.get('item0')).isError)
  b.seed('item0')
  assert.equal((await b.get('item0')).content[1].resource.blob, media('distinct').data)
  await accounts.remove(a.account)
  await assert.rejects(readdir(a.account.dir), { code: 'ENOENT' })
  assert.doesNotMatch(logs.join(''), /profile1|item0|sample.pdf|101@|c3ludGhldGlj/)
})

test('failures, disconnects, missing media and revocation during download leave no files', async t => {
  const { link, logs, accounts } = await fixture(t)
  const { account, seed, get } = await link('profile3')
  seed('target')
  account.store.setPolicy(chatId, 'read')
  account.adapter.downloadAttachment = async () => { throw Error('sensitive payload') }
  assert.match((await get('target')).content[0].text, /failed/)
  account.status.state = 'disconnected'
  assert.match((await get('target')).content[0].text, /disconnected/)
  account.status.state = 'connected'
  for (const result of [undefined, { data: '!!!' }]) {
    account.adapter.downloadAttachment = async () => result
    assert.match((await get('target')).content[0].text, /unavailable/)
  }
  account.adapter.downloadAttachment = async () => {
    account.store.setPolicy(chatId, null)
    return media('sensitive')
  }
  assert.ok((await get('target')).isError)
  account.store.setPolicy(chatId, 'read')
  account.adapter.downloadAttachment = async () => {
    accounts.rotate(account)
    return media('sensitive')
  }
  assert.ok((await get('target')).isError)
  assert.deepEqual(await readdir(join(account.dir, 'attachments')), [])
  assert.doesNotMatch(logs.join(''), /sensitive/)
})

test('persistent LRU, sliding 30-day expiry, automatic cleanup and interrupted writes', async t => {
  const dir = await directory(t)
  const root = join(dir, 'attachments')
  let time = 0
  const options = { maxBytes: 4, now: () => time, interval: 10 }
  let cache = openAttachments(dir, {}, options)
  t.after(() => cache.close())
  let calls = 0
  const get = id => cache.get({ chatId, id }, () => true, async () => { calls++; return media(id) })
  await Promise.all([get('aa'), get('aa')])
  assert.equal(calls, 1)
  await get('bb')
  time += 29 * day
  assert.ok((await get('aa')).cached)
  await get('cc')
  assert.equal((await readdir(root)).length, 2)
  assert.ok((await get('aa')).cached)
  assert.equal((await get('bb')).cached, false)
  assert.equal((await get('oversized')).cached, false)
  assert.equal((await get('oversized')).cached, false)
  await cache.close()
  await writeFile(join(root, 'a'.repeat(64) + '.part'), 'partial')
  cache = openAttachments(dir, {}, options)
  time += 29 * day
  assert.ok((await get('aa')).cached)
  assert.equal((await readdir(root)).length, 2)
  time += 30 * day
  for (let i = 0; i < 100 && (await readdir(root)).length; i++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.deepEqual(await readdir(root), [])
  assert.equal((await get('aa')).cached, false)
})

test('resource links are private, account-bound, revocable and never refetch remote media', async t => {
  let time = 0
  const { link, accounts, logs } = await fixture(t, { now: () => time })
  const a = await link('source')
  const b = await link('other')
  let calls = 0
  for (const profile of [a, b]) {
    profile.seed('sample')
    profile.account.store.setPolicy(chatId, 'read')
    profile.account.adapter.downloadAttachment = async () => { calls++; return media('binary', 'image/png') }
  }
  const { content } = await a.get('sample', chatId, 'link')
  assert.deepEqual(content.map(c => c.type), ['text', 'resource_link'])
  const { uri } = content[1]
  assert.deepEqual((await a.client.listResources()).resources, [])
  assert.equal((await a.client.listResourceTemplates()).resourceTemplates[0].uriTemplate, 'whatsapp://attachments/{id}')
  const embedded = await a.get('sample', chatId, 'embedded')
  assert.deepEqual(embedded.content.map(c => c.type), ['text', 'resource'])
  assert.equal(embedded.content[1].resource.uri, uri)
  assert.equal(embedded.content[1].resource.blob, media('binary').data)
  assert.notEqual((await b.get('sample')).content[2].uri, uri)
  await assert.rejects(b.client.readResource({ uri }), { code: -32002 })
  a.account.store.setPolicy(chatId, null)
  await assert.rejects(a.client.readResource({ uri }), { code: -32002 })
  a.account.store.setPolicy(chatId, 'read')
  time += 29 * day
  assert.equal((await a.client.readResource({ uri })).contents[0].blob, media('binary').data)
  time += 30 * day
  await assert.rejects(a.client.readResource({ uri }), { code: -32002 })
  assert.equal(calls, 2)
  const renewed = (await a.get('sample')).content[2].uri
  assert.notEqual(renewed, uri)
  await assert.rejects(a.client.readResource({ uri }), { code: -32002 })
  accounts.rotate(a.account)
  await assert.rejects(a.client.readResource({ uri: renewed }), { code: -32002 })
  assert.ok(!logs.join('').includes(uri))
})

test('link requests fall back to inline data when storage is disabled', async t => {
  const { link } = await fixture(t, { maxBytes: 0 })
  const { account, get, seed } = await link('nocache')
  seed('note')
  account.store.setPolicy(chatId, 'read')
  account.adapter.downloadAttachment = async () => media('note', 'audio/ogg; codecs=opus')
  const { content } = await get('note', chatId, 'link')
  assert.deepEqual(content.map(c => c.type), ['text', 'audio'])
  assert.equal(content[1].data, media('note').data)
})
