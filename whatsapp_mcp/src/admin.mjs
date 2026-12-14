import { readFileSync } from 'node:fs'
import { describeChat, RequestError } from './accounts.mjs'
import { json, objectBody, readJson } from './http.mjs'
import { isChatId } from './store.mjs'
import { classifyError, logEvent, logFailure, publicErrorMessage } from './diagnostics.mjs'

const assets = new Map([
  ['/', ['text/html; charset=utf-8', readFileSync(new URL('./admin/index.html', import.meta.url))]],
  ['/admin.js', ['text/javascript; charset=utf-8', readFileSync(new URL('./admin/admin.js', import.meta.url))]],
  ['/ha-origin.js', ['text/javascript; charset=utf-8', readFileSync(new URL('./admin/ha-origin.js', import.meta.url))]],
  ['/admin.css', ['text/css; charset=utf-8', readFileSync(new URL('./admin/admin.css', import.meta.url))]],
])

const ingressAddress = '172.30.32.2'
const loopbackHost = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]+)?$/i
const writeMethods = new Set(['POST', 'PATCH', 'PUT', 'DELETE'])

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
  const pageSize = Number(search.get('limit') ?? '5')
  if (!Number.isInteger(offset) || offset < 0 || offset > 1_000_000) {
    throw new RequestError(400, 'Invalid offset')
  }
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 1000) {
    throw new RequestError(400, 'Invalid page size')
  }
  return { query: query.trim(), limit: pageSize + 1, offset }
}

export function adminHandler(accounts, ingressOnly, oauth, onAccountsChanged = async () => {}, logger = console) {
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
        const created = accounts.add(body)
        const warning = await onAccountsChanged()
        return json(res, 201, warning ? { ...created, warning } : created)
      }
      throw new RequestError(405, 'Method not allowed')
    }

    const match = /^\/api\/accounts\/([a-z0-9][a-z0-9_-]{0,47})(?:\/(chats|chat-details|rotate-token|oauth|qr|reconnect|sync))?$/.exec(pathname)
    if (!match) throw new RequestError(404, 'Page not found')
    const account = accounts.get(match[1])
    const operation = match[2]
    if (!operation && method === 'GET') return json(res, 200, accounts.view(account))
    if (!operation && method === 'DELETE') {
      const result = await accounts.remove(account)
      let warning
      try {
        oauth.disable(account.slug)
      } catch (error) {
        logFailure(logger, 'oauth.revoke_account_grants_after_delete', error, { account: account.slug, requestId: req.requestId }, 'error')
        warning = 'Account data was deleted, but OAuth grants could not be revoked. Check app logs.'
      }
      const bridgeWarning = await onAccountsChanged()
      const warnings = [warning, bridgeWarning].filter(Boolean)
      return json(res, 200, warnings.length ? { ...result, warning: warnings.join(' ') } : result)
    }
    if (!operation && method === 'PATCH') {
      const body = objectBody(await readJson(req, 4096))
      return json(res, 200, accounts.update(account, body))
    }
    if (operation === 'reconnect' && method === 'POST') {
      return json(res, 200, await accounts.reconnect(account))
    }
    if (operation === 'sync' && method === 'POST') {
      if (account.status.state !== 'connected') throw new RequestError(409, 'Connect this WhatsApp account before refreshing chats and contacts')
      try {
        return json(res, 200, await account.adapter.refreshSnapshot())
      } catch (error) {
        const facts = classifyError(error)
        const failure = new RequestError(facts.retryable ? 503 : 500,
          publicErrorMessage(error, 'Chat and contact refresh failed. Check app logs.'), {
            cause: error, retryable: facts.retryable,
          })
        throw failure
      }
    }
    if (operation === 'chats' && method === 'GET') {
      const page = searchPage(searchParams)
      const permission = searchParams.get('permission') ?? 'all'
      if (!['all', 'default', 'read', 'read_send'].includes(permission)) {
        throw new RequestError(400, 'Permission must be all, default, read, or read_send')
      }
      const started = performance.now()
      const matches = account.store.listPolicyCandidates(page, {
        recentOnly: !page.query && permission === 'all', permission,
      })
      const elapsed = Math.round(performance.now() - started)
      if (elapsed >= 100) logEvent(logger, 'directory_slow', {
        request_id: req.requestId, account: account.slug, elapsed_ms: elapsed,
        mode: page.query ? 'search' : permission === 'all' ? 'recent' : 'filter',
        offset: page.offset, returned: Math.min(matches.length, page.limit - 1),
      }, 'warn')
      return json(res, 200, { chats: matches.slice(0, page.limit - 1), hasMore: matches.length >= page.limit })
    }
    if (operation === 'chat-details' && method === 'GET') {
      const id = searchParams.get('id')
      if (!isChatId(id)) throw new RequestError(400, 'Provide a valid chat ID')
      return json(res, 200, await describeChat(account, id, undefined, logger, req.requestId))
    }
    if (operation === 'chats' && method === 'PUT') {
      const { chatId, policy } = objectBody(await readJson(req, 4096))
      if (!isChatId(chatId) || ![null, 'read', 'read_send'].includes(policy)) {
        throw new RequestError(400, 'Provide a valid chat ID and permission (read, read_send, or null)')
      }
      account.store.setPolicy(chatId, policy)
      return json(res, 200, { chatId: account.store.canonical(chatId), policy })
    }
    if (operation === 'oauth' && method === 'GET') {
      const config = oauth.config(account.slug)
      return json(res, 200, { enabled: Boolean(config), url: oauth.url(account.slug) })
    }
    if (operation === 'oauth' && method === 'POST') {
      const body = objectBody(await readJson(req, 4096))
      if (body.action === 'enable') return json(res, 200, oauth.enable(account.slug, body.origin))
      if (body.action === 'disable') return json(res, 200, oauth.disable(account.slug))
      throw new RequestError(400, 'Unknown OAuth action')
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
