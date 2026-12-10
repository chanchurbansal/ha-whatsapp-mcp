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

function createListener(handler, logger, pending) {
  return createServer({
    requestTimeout: 30_000,
    headersTimeout: 10_000,
    connectionsCheckingInterval: 1_000,
    keepAliveTimeout: 5_000,
  }, (req, res) => {
    const request = handler(req, res)
      .catch(error => onError(res, error, logger))
      .finally(() => pending.delete(request))
    pending.add(request)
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
}) {
  if (!ingressOnly && !['127.0.0.1', '::1'].includes(adminHost)) {
    throw new Error('The standalone admin listener must use a loopback address')
  }
  const accounts = openAccounts(dataDir, adapterFactory, logger)
  const oauth = createOAuth(dataDir, nativeFetch, logger)
  const pending = new Set()
  const adminServer = createListener(adminHandler(accounts, ingressOnly, oauth, async () => {
    try {
      await syncBridgeIntegration(accounts.list(), logger)
    } catch (error) {
      logger.warn(`Bridge account synchronization will retry: ${error.message}`)
    }
  }), logger, pending)
  const mcpServer = createListener(mcpHandler(accounts, logger, oauth), logger, pending)
  let closing
  const close = () => {
    closing ??= (async () => {
      await Promise.all([closeListener(adminServer), closeListener(mcpServer)])
      // A tool call can still be awaiting WhatsApp after its client has disconnected.
      await Promise.allSettled(pending)
      oauth.close()
      await accounts.close()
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
  const app = await startServers({
    dataDir: process.env.DATA_DIR ?? './data',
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
