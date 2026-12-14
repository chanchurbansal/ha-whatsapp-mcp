import { readFileSync } from 'node:fs'
import pkg from '../package.json' with { type: 'json' }
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { openAccounts } from './accounts.mjs'
import { adminHandler } from './admin.mjs'
import { startBridgeSetup, syncBridgeIntegration } from './bridge.mjs'
import { onError } from './http.mjs'
import { mcpHandler } from './mcp.mjs'
import { createOAuth } from './oauth.mjs'
import { createWhatsAppAdapter } from './whatsapp.mjs'
import { logFailure, requestId, logEvent, routeName } from './diagnostics.mjs'

function createListener(handler, logger, pending) {
  return createServer({
    requestTimeout: 30_000,
    headersTimeout: 10_000,
    connectionsCheckingInterval: 1_000,
    keepAliveTimeout: 5_000,
  }, (req, res) => {
    req.requestId = requestId()
    res.setHeader('X-Request-ID', req.requestId)
    const started = performance.now()
    res.once('close', () => {
      const elapsed = Math.round(performance.now() - started)
      if (res.writableFinished && res.statusCode < 400 && elapsed < 5000) return
      logEvent(logger, 'http_request', {
        request_id: req.requestId, route: routeName(req.url ?? ''), method: req.method,
        status: res.statusCode, elapsed_ms: elapsed, aborted: !res.writableFinished,
        ...(res.statusCode === 400 && req.mcpDiagnostics),
      }, 'warn')
    })
    const request = handler(req, res)
      .catch(error => onError(res, error, logger, {
        requestId: req.requestId,
        method: req.method,
        path: String(req.url ?? '').split('?')[0].slice(0, 256),
      }))
      .finally(() => pending.delete(request))
    pending.add(request)
    request.catch(error => logFailure(logger, 'http.handler', error, { requestId: req.requestId }))
  })
}

function listen(server, host, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.off('error', reject)
      resolve()
    })
  })
}

function closeListener(server) {
  return new Promise(resolve => {
    server.close(resolve)
    server.closeIdleConnections()
  })
}

export async function startServers({
  dataDir,
  adminHost = '127.0.0.1',
  adminPort = 8099,
  mcpHost = '127.0.0.1',
  mcpPort = 8098,
  ingressOnly = false,
  adapterFactory = createWhatsAppAdapter,
  logger = console,
  nativeFetch,
  cacheOptions,
}) {
  if (!ingressOnly && !['127.0.0.1', '::1'].includes(adminHost)) {
    throw new Error('The standalone admin listener must use a loopback address')
  }
  const accounts = openAccounts(dataDir, adapterFactory, logger, cacheOptions)
  const oauth = createOAuth(dataDir, nativeFetch, logger)
  const pending = new Set()
  const adminServer = createListener(adminHandler(accounts, ingressOnly, oauth, async () => {
    try {
      await syncBridgeIntegration(accounts.list(), logger)
      return undefined
    } catch (error) {
      logFailure(logger, 'bridge.account_sync', error, {}, 'warn')
      return 'Account data was saved, but Home Assistant bridge setup could not be synchronized. Check app logs.'
    }
  }, logger), logger, pending)
  const mcpServer = createListener(mcpHandler(accounts, logger, oauth), logger, pending)
  let closing
  const close = () => {
    closing ??= (async () => {
      await Promise.all([closeListener(adminServer), closeListener(mcpServer)])
      // A tool call can still be awaiting WhatsApp after its client has disconnected.
      await Promise.allSettled(pending)
      try {
        oauth.close()
      } catch (error) {
        logFailure(logger, 'oauth.database_close', error, {}, 'warn')
      } finally {
        await accounts.close()
      }
    })()
    return closing
  }
  try {
    await listen(adminServer, adminHost, adminPort)
    await listen(mcpServer, mcpHost, mcpPort)
  } catch (error) {
    await close()
    throw error
  }
  void startBridgeSetup(() => accounts.list(), logger)
  return { adminServer, mcpServer, close }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  // Monitor without suppressing Node's normal fatal exit and stack trace.
  process.on('uncaughtExceptionMonitor', (error, origin) => {
    logFailure(console, 'process.fatal', error, { phase: origin })
  })
  logEvent(console, 'process_start', { version: pkg.version, node: process.version, pid: process.pid })
  const dataDir = process.env.DATA_DIR ?? './data'
  let options = {}
  try {
    options = JSON.parse(readFileSync(resolve(dataDir, 'options.json'), 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const cacheMiB = Number(process.env.ATTACHMENT_CACHE_MIB ?? options.attachment_cache_mib ?? 512)
  if (!Number.isSafeInteger(cacheMiB) || cacheMiB < 0 || cacheMiB > 1048576) {
    throw new Error('Invalid attachment cache size in MiB')
  }
  const app = await startServers({
    dataDir,
    cacheOptions: { maxBytes: cacheMiB * 1024 ** 2 },
    adminHost: process.env.ADMIN_HOST,
    adminPort: Number(process.env.ADMIN_PORT ?? 8099),
    mcpHost: process.env.MCP_HOST,
    mcpPort: Number(process.env.MCP_PORT ?? 8098),
    ingressOnly: process.env.INGRESS_ONLY === '1',
  })
  console.log(`WhatsApp MCP ready on port ${app.mcpServer.address().port}`)
  process.once('SIGINT', () => app.close())
  process.once('SIGTERM', () => app.close())
}
