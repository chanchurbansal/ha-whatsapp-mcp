import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as settle } from 'node:timers/promises'

test('typing cancels old searches, ignores late responses, and recovers after a timeout', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  class Element extends EventTarget {
    value = ''
    children = []
    append(...rows) { this.children.push(...rows) }
    replaceChildren(...rows) { this.children = rows }
    setAttribute(name, value) { this[name] = value }
    getAttribute(name) { return this[name] }
  }
  const elements = new Map()
  function el(id) {
    if (!elements.has(id)) elements.set(id, new Element())
    return elements.get(id)
  }
  const requests = []
  globalThis.document = { getElementById: el, createElement: () => new Element() }
  globalThis.window = { location: { pathname: '/' } }
  globalThis.Option = Element
  t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
    if (url.pathname.endsWith('/accounts')) return Response.json({ accounts: [{ slug: 'test', state: 'connected' }] })
    if (!url.pathname.endsWith('/chats')) return Response.json({})
    const task = Promise.withResolvers()
    requests.push({ ...task, signal, query: url.searchParams.get('query') })
    if (url.searchParams.get('query') === 'slow') {
      signal.addEventListener('abort', () => task.reject(new Error('aborted')))
    }
    return task.promise
  })
  await import('../src/admin/admin.js')
  await settle()
  const type = value => {
    el('chat-query').value = value
    el('chat-query').dispatchEvent(new Event('input'))
    t.mock.timers.tick(180)
  }
  type('first')
  type('second')
  assert.equal(requests[1].signal.aborted, true)
  assert.equal(requests[2].query, 'second')
  requests[2].resolve(Response.json({ chats: [{ id: '123@lid', name: 'Result' }], hasMore: false }))
  await settle()
  requests[1].resolve(Response.json({ chats: [], hasMore: false }))
  await settle()
  assert.equal(el('chats').children.length, 1)
  type('slow')
  t.mock.timers.tick(12000)
  await settle()
  assert.match(el('chat-list-status').textContent, /timed out/)
  assert.equal(el('chats')['aria-busy'], 'false')
  type('missing')
  requests.at(-1).resolve(Response.json({ chats: [], hasMore: false }))
  await settle()
  assert.match(el('chat-list-status').textContent, /No matching/)
})
