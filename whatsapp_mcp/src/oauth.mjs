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
import { logFailure, requestId } from './diagnostics.mjs'

const readScope = 'whatsapp:read'
const sendScope = 'whatsapp:send'
const supportedScopes = new Set([readScope, sendScope, 'offline_access'])
const prefix = '/oauth/whatsapp'
const issuerMetadata = '/.well-known/oauth-authorization-server' + prefix
const resourceMetadata = '/.well-known/oauth-protected-resource'
export const webhookPrefix = '/api/webhook/whatsapp_mcp_'
const accountSlug = /^[a-z0-9][a-z0-9_-]{0,47}$/
const nativeAuth = 'http://homeassistant:8123'
const random = () => randomBytes(32).toString('base64url')
const hash = value => createHash('sha256').update(value).digest('hex')
function normalizeScopes(scopes) {
  const requested = (scopes ?? []).filter(value => value !== 'offline_access')
  if (requested.some(value => !supportedScopes.has(value)) || (requested.length && !requested.includes(readScope))) {
    throw new InvalidRequestError('Unsupported scope')
  }
  return [readScope, ...(requested.includes(sendScope) ? [sendScope] : [])]
}
const callbackAllowed = uri => {
  const u = new URL(uri)
  // Dynamic registration never fetches the client URL. Allow only the known cloud callback origins.
  return u.protocol === 'https:' && !u.port && !u.username && !u.password && !u.search && !u.hash &&
    u.hostname === 'chatgpt.com' &&
    (/^\/connector\/oauth\/[A-Za-z0-9_-]+$/.test(u.pathname) || u.pathname === '/connector_platform_oauth_redirect')
}

export function createOAuth(dataDir, nativeFetch = fetch, logger = console) {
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
  const config = slug => {
    const entry = get('config', slug)
    return entry?.native ? entry : undefined
  }
  const resource = (origin, slug) => origin + webhookPrefix + slug
  const originFor = slug => config(slug)?.origin
  const originOf = () => db.prepare("SELECT json_extract(value, '$.origin') AS origin FROM oauth_records WHERE kind = 'config' AND json_extract(value, '$.native') = 1 LIMIT 1").get()?.origin
  const clientStore = {
    getClient(id) {
      const client = get('client', id)
      return client?.redirect_uris.every(callbackAllowed) ? client : undefined
    },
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
    const auth = { slug: grant.slug, resource: grant.resource, client: client.client_id, family,
      scopes: grant.scopes ?? [readScope] }
    save('access', access_token, auth, 3600)
    save('refresh', refresh_token, auth, 30 * 86400)
    return { access_token, refresh_token, token_type: 'Bearer', expires_in: 3600,
      scope: (grant.scopes ?? [readScope]).join(' ') }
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
      const requestedPath = requested && new URL(requested).pathname
      const account = requestedPath?.startsWith(webhookPrefix) && requestedPath.slice(webhookPrefix.length)
      const origin = accountSlug.test(account ?? '') && originFor(account)
      if (!origin || requested !== resource(origin, account)) throw new InvalidRequestError('Select an enabled WhatsApp MCP account')
      if (!/^[A-Za-z0-9_-]{43}$/.test(params.codeChallenge)) throw new InvalidRequestError('Unsupported PKCE challenge')
      const scopes = normalizeScopes(params.scopes)
      const request = random()
      const grant = { slug: account, resource: requested, client: client.client_id,
        redirect: params.redirectUri, state: params.state, challenge: params.codeChallenge, scopes }
      const verifier = random()
      const redirect = origin + prefix + '/ha-callback'
      save('ha-login', request, { ...grant, verifier, nativeRedirect: redirect }, 600)
      const login = new URL(origin + '/auth/authorize')
      login.search = new URLSearchParams({ client_id: origin + '/', redirect_uri: redirect, response_type: 'code',
        state: request, code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256' })
      res.setHeader('Referrer-Policy', 'no-referrer')
      res.redirect(302, login.href)
    },
    async challengeForAuthorizationCode(client, code) { return grantFor('code', code, client).challenge },
    async exchangeAuthorizationCode(client, code, verifier, redirect, requested) {
      const grant = grantFor('code', code, client)
      if (redirect !== grant.redirect || requested?.href !== grant.resource) throw new InvalidGrantError('OAuth grant does not match this request')
      erase('code', code)
      return issue(client, grant)
    },
    async exchangeRefreshToken(client, token, scopes, requested) {
      const grant = grantFor('refresh', token, client)
      let refreshedScopes
      try { refreshedScopes = scopes === undefined ? grant.scopes ?? [readScope] : normalizeScopes(scopes) } catch {
        throw new InvalidGrantError('OAuth grant does not match this request')
      }
      if ((requested && requested.href !== grant.resource) ||
          refreshedScopes.some(scopeValue => !(grant.scopes ?? [readScope]).includes(scopeValue))) {
        throw new InvalidGrantError('OAuth grant does not match this request')
      }
      erase('refresh', token)
      return issue(client, { ...grant, scopes: refreshedScopes }, grant.family)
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
  async function postToHA(body) {
    return nativeFetch(nativeAuth + '/auth/token', { method: 'POST', body, redirect: 'error',
      signal: AbortSignal.timeout(8000) })
  }
  app.get(prefix + '/ha-callback', async (req, res) => {
    const { code, state } = req.query
    res.setHeader('Referrer-Policy', 'no-referrer')
    logger.info(`WhatsApp MCP OAuth callback received: code=${typeof code === 'string' && Boolean(code)}, state_length=${typeof state === 'string' ? state.length : 0}`)
    if (typeof code !== 'string' || !code || code.length > 2048 ||
        typeof state !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(state)) {
      logger.warn('WhatsApp MCP OAuth callback rejected: missing or malformed code/state parameter')
      return res.status(400).send('OAuth callback could not be validated. Start the connection again.')
    }
    const grant = get('ha-login', state)
    const configNow = grant && config(grant.slug)
    if (!grant) {
      logger.warn('WhatsApp MCP OAuth callback rejected: state is unknown or expired')
      return res.status(400).send('OAuth callback could not be validated. Start the connection again.')
    }
    if (!configNow?.native || grant.nativeRedirect !== configNow.origin + prefix + '/ha-callback') {
      logger.warn('WhatsApp MCP OAuth callback rejected: account or redirect no longer matches')
      return res.status(400).send('OAuth callback could not be validated. Start the connection again.')
    }
    logger.info('WhatsApp MCP OAuth callback state validated')
    erase('ha-login', state)
    let refresh
    try {
      const exchange = await postToHA(new URLSearchParams({ grant_type: 'authorization_code', code,
        client_id: configNow.origin + '/', redirect_uri: grant.nativeRedirect, code_verifier: grant.verifier }))
      if (!exchange.ok) {
        const retryable = exchange.status === 408 || exchange.status === 425 || exchange.status === 429 || exchange.status >= 500
        logger.warn(JSON.stringify({ event: 'dependency_request_failed', operation: 'oauth.ha_token_exchange',
          request_id: req.requestId, status: exchange.status, retryable }))
        return res.status(retryable ? 502 : 403).send(retryable
          ? 'Home Assistant is temporarily unavailable. Start the connection again.'
          : 'Home Assistant could not complete sign-in. Check administrator approval and start the connection again.')
      }
      const tokens = await exchange.json()
      refresh = tokens.refresh_token
      if (typeof tokens.access_token !== 'string') return res.sendStatus(403)
      const check = await nativeFetch(nativeAuth + '/api/whatsapp_mcp_bridge/admin', { redirect: 'error',
        headers: { Authorization: `Bearer ${tokens.access_token}` }, signal: AbortSignal.timeout(8000) })
      if (check.status !== 204) {
        const retryable = check.status === 408 || check.status === 425 || check.status === 429 || check.status >= 500
        logFailure(logger, 'oauth.ha_admin_approval_check', Object.assign(new Error('Home Assistant approval check failed'), {
          status: check.status, retryable,
        }), { requestId: req.requestId }, retryable ? 'warn' : 'error')
        return res.status(retryable ? 502 : 403).send(retryable
          ? 'Home Assistant is temporarily unavailable. Start the connection again.'
          : 'A Home Assistant administrator must approve access.')
      }
      if (!config(grant.slug)?.native) return res.status(403).send('Account OAuth was disabled during sign-in. Start again.')
      const appCode = random()
      // Home Assistant credentials and the internal verifier never enter the client grant.
      const { verifier, nativeRedirect, ...clientGrant } = grant
      save('code', appCode, clientGrant, 120)
      const redirect = new URL(grant.redirect)
      redirect.searchParams.set('code', appCode)
      if (grant.state) redirect.searchParams.set('state', grant.state)
      logger.info('WhatsApp MCP OAuth sign-in completed')
      res.redirect(303, redirect.href)
    } catch (error) {
      const id = req.requestId ?? requestId()
      logFailure(logger, 'oauth.callback', error, { requestId: id })
      if (!res.headersSent) res.status(502).send(`Could not complete Home Assistant sign-in. Start again. Reference ${id}.`)
    } finally {
      if (typeof refresh === 'string') {
        await postToHA(new URLSearchParams({ action: 'revoke', token: refresh })).then(response => {
          if (!response.ok) logFailure(logger, 'oauth.temporary_refresh_revoke', Object.assign(
            new Error('Home Assistant rejected temporary token revocation'), {
              status: response.status,
              retryable: response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500,
            }), { requestId: req.requestId }, 'warn')
        }).catch(error => {
          logFailure(logger, 'oauth.temporary_refresh_revoke', error, { requestId: req.requestId }, 'warn')
        })
      }
    }
  })
  app.use((req, res) => res.sendStatus(404))
  app.use((error, req, res, next) => {
    if (res.headersSent) {
      logFailure(logger, 'oauth.response', error, { requestId: req.requestId })
      return next(error)
    }
    const status = Number(error.status)
    if (Number.isInteger(status) && status >= 400 && status < 500) {
      if (status === 429) return res.status(429).json({ error: 'temporarily_unavailable' })
      return res.status(status).json({ error: status === 413 ? 'request_too_large' : 'invalid_request' })
    }
    const id = req.requestId ?? requestId()
    logFailure(logger, 'oauth.request', error, { requestId: id })
    return res.status(500).json({ error: 'server_error', request_id: id })
  })

  return {
    close: () => db.close(),
    config,
    url: slug => originFor(slug) && resource(originFor(slug), slug),
    enable(slug, suppliedOrigin) {
      const origin = httpsOrigin(suppliedOrigin)
      if (!origin) throw new RequestError(400, 'Enter a public HTTPS origin')
      const existing = originOf()
      if (existing && existing !== origin) throw new RequestError(409, 'Use the same OAuth origin for all enabled accounts')
      if (!config(slug)) db.prepare('DELETE FROM oauth_records WHERE slug = ?').run(slug)
      save('config', slug, { slug, origin, native: true }, 100 * 365 * 86400)
      return { url: resource(origin, slug), enabled: true }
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
      if (!origin || grant?.slug !== slug || grant.resource !== resource(origin, slug)) return false
      return { canSend: (grant.scopes ?? [readScope]).includes(sendScope) }
    },
    discovery(slug) {
      const origin = originFor(slug)
      return origin && origin + resourceMetadata + webhookPrefix + slug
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
          grant_types_supported: ['authorization_code', 'refresh_token'], scopes_supported: [readScope, sendScope, 'offline_access'] }))
        return true
      }
      const metadataPrefix = resourceMetadata + webhookPrefix
      if (path?.startsWith(metadataPrefix) && req.method === 'GET') {
        const slug = path.slice(metadataPrefix.length)
        const origin = originFor(slug)
        if (!origin) return false
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ resource: resource(origin, slug), authorization_servers: [origin + prefix],
          scopes_supported: [readScope, sendScope], bearer_methods_supported: ['header'] }))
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
