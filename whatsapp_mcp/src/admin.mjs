import { readFileSync } from 'node:fs'
import { describeChat, RequestError } from './accounts.mjs'
import { json, objectBody, readJson } from './http.mjs'
import { isChatId } from './store.mjs'

const assets = new Map([
  ['/', ['text/html; charset=utf-8', readFileSync(new URL('./admin/index.html', import.meta.url))]],
  ['/admin.js', ['text/javascript; charset=utf-8', readFileSync(new URL('./admin/admin.js', import.meta.url))]],
  ['/ha-origin.js', ['text/javascript; charset=utf-8', readFileSync(new URL('./admin/ha-origin.js', import.meta.url))]],
  ['/admin.css', ['text/css; charset=utf-8', readFileSync(new URL('./admin/admin.css', import.meta.url))]],
])

const ingressAddress = '172.30.32.2'
const loopbackHost = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]+)?$/i
const writeMethods = new Set(['POST', 'PATCH', 'PUT'])

function staticResponse(res, [type, body]) {
  res.writeHead(200, {
    'Cache-Control': 'no-store',
    'Content-Type': type,
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'self'; form-action 'none'; base-uri 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  })
  res.end(body)
}

function searchPage(search) {
  const query = (search.get('query') ?? '').slice(0, 200)
  const offset = Number(search.get('offset') ?? '0')
  if (!Number.isInteger(offset) || offset < 0 || offset > 1_000_000) {
    throw new RequestError(400, 'Invalid offset')
  }
  return { query: query.trim(), limit: 6, offset }
}

export function adminHandler(accounts, ingressOnly, oauth) {
  return async (req, res) => {
    const address = req.socket.remoteAddress?.replace(/^::ffff:/, '')
    if (ingressOnly && address !== ingressAddress) {
      throw new RequestError(403, 'Use the Home Assistant app panel')
    }
    if (!ingressOnly && !loopbackHost.test(req.headers.host ?? '')) {
      throw new RequestError(403, 'Use a loopback host for the standalone admin panel')
    }
    const { method } = req
    const url = new URL(req.url, 'http://localhost')
    const { pathname, searchParams } = url
    if (method === 'GET' && assets.has(pathname)) return staticResponse(res, assets.get(pathname))

    if (writeMethods.has(method) && req.headers['x-ha-whatsapp-admin'] !== '1') {
      throw new RequestError(403, 'Admin request header is required')
    }
    if (!['GET', ...writeMethods].includes(method)) throw new RequestError(405, 'Method not allowed')
    if (pathname === '/api/accounts') {
      if (method === 'GET') return json(res, 200, { accounts: accounts.list() })
      if (method === 'POST') {
        const body = objectBody(await readJson(req, 4096))
        return json(res, 201, accounts.add(body))
      }
      throw new RequestError(405, 'Method not allowed')
    }

    const match = /^\/api\/accounts\/([a-z0-9][a-z0-9_-]{0,47})(?:\/(chats|chat-details|rotate-token|connector-link|oauth|qr))?$/.exec(pathname)
    if (!match) throw new RequestError(404, 'Page not found')
    const account = accounts.get(match[1])
    const operation = match[2]
    if (!operation && method === 'GET') return json(res, 200, accounts.view(account))
    if (!operation && method === 'PATCH') {
      const body = objectBody(await readJson(req, 4096))
      return json(res, 200, accounts.update(account, body))
    }
    if (operation === 'chats' && method === 'GET') {
      const page = searchPage(searchParams)
      const matches = account.store.listPolicyCandidates(page, { recentOnly: !page.query })
      return json(res, 200, { chats: matches.slice(0, 5), hasMore: matches.length > 5 })
    }
    if (operation === 'chat-details' && method === 'GET') {
      const id = searchParams.get('id')
      if (!isChatId(id)) throw new RequestError(400, 'Provide a valid chat ID')
      return json(res, 200, await describeChat(account, id))
    }
    if (operation === 'chats' && method === 'PUT') {
      const { chatId, policy } = objectBody(await readJson(req, 4096))
      if (!isChatId(chatId) || ![null, 'allow', 'block'].includes(policy)) {
        throw new RequestError(400, 'Provide a valid chat ID and policy (allow, block, or null)')
      }
      account.store.setPolicy(chatId, policy)
      return json(res, 200, { chatId: account.store.canonical(chatId), policy })
    }
    if (operation === 'oauth' && method === 'GET') {
      const config = oauth.config(account.slug)
      return json(res, 200, { enabled: Boolean(config), native: Boolean(config?.native), url: oauth.url(account.slug) })
    }
    if (operation === 'oauth' && method === 'POST') {
      const body = objectBody(await readJson(req, 4096))
      if (body.action === 'enable') return json(res, 200, oauth.enable(account.slug, body.origin, body.native === true))
      if (body.action === 'approve') return json(res, 200, oauth.approve(account.slug))
      if (body.action === 'disable') return json(res, 200, oauth.disable(account.slug))
      throw new RequestError(400, 'Unknown OAuth action')
    }
    if (operation === 'connector-link' && method === 'POST') {
      const { enabled } = objectBody(await readJson(req, 4096))
      if (typeof enabled !== 'boolean') throw new RequestError(400, 'Provide a boolean enabled value')
      return json(res, 200, enabled ? accounts.issueConnector(account) : accounts.revokeConnector(account))
    }
    if (operation === 'rotate-token' && method === 'POST') {
      return json(res, 200, accounts.rotate(account))
    }
    if (operation === 'qr' && method === 'GET') {
      if (!account.status.qr) throw new RequestError(404, 'Pairing QR is not available')
      const { default: QRCode } = await import('qrcode')
      const qr = account.status.qr
      if (!qr) throw new RequestError(404, 'Pairing QR is not available')
      const image = await QRCode.toBuffer(qr, { width: 320, errorCorrectionLevel: 'M' })
      res.writeHead(200, {
        'Cache-Control': 'no-store',
        'Content-Type': 'image/png',
        'X-Content-Type-Options': 'nosniff',
      })
      return res.end(image)
    }
    throw new RequestError(405, 'Method not allowed')
  }
}
