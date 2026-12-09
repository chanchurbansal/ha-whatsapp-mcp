import { createHash, randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import express from 'express'
import { authorizationHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/authorize.js'
import { clientRegistrationHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/register.js'
import { tokenHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/token.js'
import { revocationHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/revoke.js'
import { InvalidGrantError, InvalidRequestError } from '@modelcontextprotocol/sdk/server/auth/errors.js'
import { RequestError } from './accounts.mjs'
import { httpsOrigin } from './admin/ha-origin.js'

const scope = 'whatsapp:read'
const prefix = '/oauth/whatsapp'
const issuerMetadata = '/.well-known/oauth-authorization-server' + prefix
const resourceMetadata = '/.well-known/oauth-protected-resource'
const resourcePrefix = '/mcp/whatsapp/'
const random = () => randomBytes(32).toString('base64url')
const hash = value => createHash('sha256').update(value).digest('hex')
const callbackAllowed = uri => {
  const u = new URL(uri)
  // Dynamic registration never fetches the client URL. Allow only the known cloud callback origins.
  return u.protocol === 'https:' && !u.port && !u.username && !u.password && !u.hash &&
    ((['chatgpt.com', 'www.chatgpt.com'].includes(u.hostname) && (/^\/connector\/oauth\/[^/]+$/.test(u.pathname) || u.pathname === '/connector_platform_oauth_redirect')) ||
    (['claude.ai', 'claude.com'].includes(u.hostname) && u.pathname === '/api/mcp/auth_callback') ||
    (u.hostname === 'oauth-redirect.googleusercontent.com' && /^\/r\/[^/]+$/.test(u.pathname)))
}
const safe = value => String(value ?? '').replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[c])

export function createOAuth(dataDir, accounts) {
  const db = new DatabaseSync(join(dataDir, 'oauth.sqlite'))
  db.exec(`
    CREATE TABLE IF NOT EXISTS oauth_records (
      kind TEXT NOT NULL, key TEXT NOT NULL, slug TEXT, expiry INTEGER NOT NULL, value TEXT NOT NULL,
      PRIMARY KEY (kind, key)
    );
    CREATE INDEX IF NOT EXISTS oauth_expiry ON oauth_records (expiry);
    CREATE INDEX IF NOT EXISTS oauth_slug ON oauth_records (slug);
  `)
  const read = db.prepare('SELECT value FROM oauth_records WHERE kind = ? AND key = ? AND expiry > ?')
  const put = db.prepare('INSERT OR REPLACE INTO oauth_records VALUES (?, ?, ?, ?, ?)')
  const del = db.prepare('DELETE FROM oauth_records WHERE kind = ? AND key = ?')
  const clear = db.prepare('DELETE FROM oauth_records WHERE expiry <= ?')
  const get = (kind, id) => {
    const record = read.get(kind, hash(id), Date.now())
    return record && JSON.parse(record.value)
  }
  function save(kind, id, value, seconds) {
    clear.run(Date.now())
    put.run(kind, hash(id), value.slug ?? null, Date.now() + seconds * 1000, JSON.stringify(value))
  }
  const erase = (kind, id) => del.run(kind, hash(id))
  const config = slug => get('config', slug)
  const resource = (origin, slug) => origin + resourcePrefix + slug
  const originFor = slug => config(slug)?.origin
  const originOf = () => db.prepare("SELECT json_extract(value, '$.origin') AS origin FROM oauth_records WHERE kind = 'config' LIMIT 1").get()?.origin
  const clientStore = {
    getClient(id) { return get('client', id) },
    registerClient(client) {
      if (!client.redirect_uris.length || client.redirect_uris.some(uri => !callbackAllowed(uri))) {
        throw new InvalidRequestError('Unsupported OAuth callback URI')
      }
      if (!['none', 'client_secret_post', 'client_secret_basic'].includes(client.token_endpoint_auth_method)) {
        throw new InvalidRequestError('Unsupported client authentication method')
      }
      save('client', client.client_id, client, 30 * 86400)
      return client
    },
  }
  function issue(client, grant, family = random()) {
    const access_token = random()
    const refresh_token = random()
    const auth = { slug: grant.slug, resource: grant.resource, client: client.client_id, family }
    save('access', access_token, auth, 3600)
    save('refresh', refresh_token, auth, 30 * 86400)
    return { access_token, refresh_token, token_type: 'Bearer', expires_in: 3600, scope }
  }

  function grantFor(kind, id, client) {
    const grant = get(kind, id)
    if (!grant || grant.client !== client.client_id || !config(grant.slug)) throw new InvalidGrantError('Invalid OAuth grant')
    return grant
  }
  const provider = {
    clientsStore: clientStore,
    async authorize(client, params, res) {
      const requested = params.resource?.href
      const slug = requested && new URL(requested).pathname.slice(resourcePrefix.length)
      const origin = slug && originFor(slug)
      if (!origin || requested !== resource(origin, slug)) throw new InvalidRequestError('Select an enabled WhatsApp MCP account')
      if (!/^[A-Za-z0-9_-]{43}$/.test(params.codeChallenge) ||
          params.scopes?.some(s => s !== scope && s !== 'offline_access')) {
        throw new InvalidRequestError('Unsupported scope or PKCE challenge')
      }
      const request = random()
      save('request', request, { slug, resource: requested, client: client.client_id,
        redirect: params.redirectUri, state: params.state, challenge: params.codeChallenge }, 600)
      res.setHeader('Content-Security-Policy', "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'")
      res.setHeader('Referrer-Policy', 'no-referrer')
      res.type('html').send(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Connect WhatsApp MCP</title>
        <h1>Approve WhatsApp MCP access</h1><p>${safe(client.client_name || new URL(params.redirectUri).hostname)} requests read access to the allowed chats in <strong>${safe(accounts.get(slug).name)}</strong>.</p>
        <p>Sign in to Home Assistant as an admin, open WhatsApp MCP, and generate an approval code for this account. Enter it here to approve access.</p>
        <form method="post" action="${prefix}/approve"><input type="hidden" name="request" value="${request}">
        <label>Approval code <input name="approval" type="password" required autocomplete="off" maxlength="43"></label>
        <button type="submit">Approve read access</button></form></html>`)
    },
    async challengeForAuthorizationCode(client, code) { return grantFor('code', code, client).challenge },
    async exchangeAuthorizationCode(client, code, verifier, redirect, requested) {
      const grant = grantFor('code', code, client)
      if (redirect !== grant.redirect || (requested && requested.href !== grant.resource)) throw new InvalidGrantError('OAuth grant does not match this request')
      erase('code', code)
      return issue(client, grant)
    },
    async exchangeRefreshToken(client, token, scopes, requested) {
      const grant = grantFor('refresh', token, client)
      if ((requested && requested.href !== grant.resource) || scopes?.some(s => s !== scope && s !== 'offline_access')) {
        throw new InvalidGrantError('OAuth grant does not match this request')
      }
      erase('refresh', token)
      return issue(client, grant, grant.family)
    },
    async revokeToken(client, request) {
      const token = request.token
      const grant = get('refresh', token) ?? get('access', token)
      if (grant?.client === client.client_id) {
        db.prepare("DELETE FROM oauth_records WHERE kind IN ('access', 'refresh') AND json_extract(value, '$.family') = ?").run(grant.family)
      }
    },
  }

  const app = express()
  app.disable('x-powered-by')
  app.use(prefix, (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    if (!originOf()) return res.sendStatus(404)
    next()
  })
  app.use(prefix + '/authorize', authorizationHandler({ provider }))
  app.use(prefix + '/token', tokenHandler({ provider }))
  app.use(prefix + '/register', clientRegistrationHandler({ clientsStore: clientStore }))
  app.use(prefix + '/revoke', revocationHandler({ provider }))
  app.post(prefix + '/approve', express.urlencoded({ extended: false, limit: '2kb' }), (req, res) => {
    const { request, approval } = req.body ?? {}
    if (typeof request !== 'string' || typeof approval !== 'string' ||
        !/^[A-Za-z0-9_-]{43}$/.test(request) || !/^[A-Za-z0-9_-]{43}$/.test(approval)) return res.status(400).send('Invalid or expired approval. Go back and try again.')
    const grant = get('request', request)
    if (!grant || get('approval', approval)?.slug !== grant.slug || !config(grant.slug)) {
      return res.status(400).send('Invalid or expired approval. Go back and try again.')
    }
    erase('approval', approval)
    erase('request', request)
    const code = random()
    save('code', code, grant, 120)
    const redirect = new URL(grant.redirect)
    redirect.searchParams.set('code', code)
    if (grant.state) redirect.searchParams.set('state', grant.state)
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.redirect(303, redirect.href)
  })
  app.use((req, res) => res.sendStatus(404))
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error)
    res.status(error.status === 413 ? 413 : 400).json({ error: 'invalid_request' })
  })

  return {
    close: () => db.close(),
    config,
    enable(slug, suppliedOrigin) {
      const origin = httpsOrigin(suppliedOrigin)
      if (!origin) throw new RequestError(400, 'Enter a public HTTPS origin')
      const existing = originOf()
      if (existing && existing !== origin) throw new RequestError(409, 'Use the same OAuth origin for all enabled accounts')
      save('config', slug, { slug, origin }, 100 * 365 * 86400)
      return { url: resource(origin, slug), enabled: true }
    },
    approve(slug) {
      if (!config(slug)) throw new RequestError(409, 'Enable OAuth for this account first')
      db.prepare("DELETE FROM oauth_records WHERE kind = 'approval' AND slug = ?").run(slug)
      const approval = random()
      save('approval', approval, { slug }, 600)
      return { approval }
    },
    disable(slug) {
      db.prepare('DELETE FROM oauth_records WHERE slug = ?').run(slug)
      return { enabled: false }
    },
    validate(slug, header) {
      if (typeof header !== 'string') return false
      const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(header)?.[1]
      const origin = originFor(slug)
      const grant = token && get('access', token)
      return Boolean(origin && grant?.slug === slug && grant.resource === resource(origin, slug))
    },
    discovery(slug) {
      const origin = originFor(slug)
      return origin && origin + resourceMetadata + resourcePrefix + slug
    },
    routes(req, res) {
      const path = req.url?.split('?')[0]
      if (path === issuerMetadata && req.method === 'GET') {
        const origin = originOf()
        if (!origin) return false
        const at = origin + prefix
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ issuer: at, authorization_endpoint: at + '/authorize',
          token_endpoint: at + '/token', registration_endpoint: at + '/register', revocation_endpoint: at + '/revoke',
          response_types_supported: ['code'], code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
          grant_types_supported: ['authorization_code', 'refresh_token'], scopes_supported: [scope, 'offline_access'] }))
        return true
      }
      if (path?.startsWith(resourceMetadata + resourcePrefix) && req.method === 'GET') {
        const slug = path.slice((resourceMetadata + resourcePrefix).length)
        const origin = originFor(slug)
        if (!origin) return false
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ resource: resource(origin, slug), authorization_servers: [origin + prefix],
          scopes_supported: [scope], bearer_methods_supported: ['header'] }))
        return true
      }
      if (!path?.startsWith(prefix + '/')) return false
      return new Promise(resolve => {
        res.once('finish', resolve)
        res.once('close', resolve)
        app(req, res)
      })
    },
  }
}
