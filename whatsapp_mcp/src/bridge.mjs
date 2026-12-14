import { cp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DependencyError, classifyError, logFailure, retryDelay } from './diagnostics.mjs'

const domain = 'whatsapp_mcp_bridge'
const componentSource = '/app/custom_components/whatsapp_mcp_bridge'
const componentDestination = '/config/custom_components/whatsapp_mcp_bridge'
const accountsFile = '/config/.whatsapp_mcp_bridge.json'
const restartMarker = '/config/.whatsapp_mcp_bridge_restart_pending'
const coreApi = 'http://supervisor/core/api'

async function readManifest(path) {
  try {
    return JSON.parse(await readFile(join(path, 'manifest.json'), 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return undefined
    throw error
  }
}

async function installComponent(logger) {
  const source = await readManifest(componentSource)
  if (!source) throw new Error('Bundled bridge integration manifest is missing')
  const installed = await readManifest(componentDestination)
  if (installed?.version === source.version) {
    return false
  }

  const parent = join('/config/custom_components')
  await mkdir(parent, { recursive: true })
  const staging = join(parent, `.${domain}.staging`)
  await rm(staging, { recursive: true, force: true })
  await cp(componentSource, staging, { recursive: true })
  await writeFile(restartMarker, '1', { mode: 0o600 })
  await rm(componentDestination, { recursive: true, force: true })
  await rename(staging, componentDestination)
  logger.info(installed
    ? `Updated bridge integration ${installed.version} to ${source.version}`
    : `Installed bridge integration ${source.version}`)
  return true
}

async function saveAccounts(accounts, logger) {
  const value = JSON.stringify({ accounts: accounts.map(account => account.slug).sort() })
  let existing
  try {
    existing = await readFile(accountsFile, 'utf8')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  if (existing === value) return false

  const temporary = `${accountsFile}.tmp`
  await writeFile(temporary, value, { mode: 0o600 })
  await rename(temporary, accountsFile)
  logger.info(`Updated bridge account list with ${accounts.length} account(s)`)
  return true
}

async function coreRequest(token, path, method = 'GET', body) {
  let response
  try {
    response = await fetch(coreApi + path, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    })
  } catch (cause) {
    throw new DependencyError('Home Assistant API request failed before receiving a response', {
      dependency: 'homeassistant', operation: `${method} ${path}`, code: cause.code,
      retryable: classifyError(cause).retryable, cause,
    })
  }
  const content = await response.text()
  if (!response.ok) throw new DependencyError('Home Assistant API returned an error response', {
    dependency: 'homeassistant', operation: `${method} ${path}`, status: response.status,
    retryable: response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500,
  })
  if (!content) return undefined
  try { return JSON.parse(content) } catch (cause) {
    throw new DependencyError('Home Assistant API returned invalid JSON', {
      dependency: 'homeassistant', operation: `${method} ${path}`, code: 'HA_INVALID_JSON', retryable: false, cause,
    })
  }
}

async function ensureConfigEntry(token, logger, reloadExisting) {
  const entries = await coreRequest(token, '/config/config_entries/entry')
  const existing = entries.find(entry => entry.domain === domain)
  if (existing) {
    if (reloadExisting) {
      await coreRequest(token, `/config/config_entries/entry/${existing.entry_id}/reload`, 'POST')
      logger.info('Reloaded WhatsApp MCP Bridge config entry after account list update')
    }
    return true
  }

  const flow = await coreRequest(token, '/config/config_entries/flow', 'POST', { handler: domain })
  if (flow.type === 'create_entry') {
    logger.info('Created WhatsApp MCP Bridge config entry')
    return true
  }
  if (flow.type === 'abort' && flow.reason === 'already_configured') {
    logger.info('WhatsApp MCP Bridge config entry already exists')
    return true
  }
  throw new Error(`Unexpected bridge config flow response: ${JSON.stringify(flow).slice(0, 300)}`)
}

async function notifyRestart(token, logger) {
  await coreRequest(token, '/services/persistent_notification/create', 'POST', {
    title: 'Restart Home Assistant to finish WhatsApp MCP setup',
    message: 'WhatsApp MCP installed or updated the WhatsApp MCP Bridge integration. Restart Home Assistant once so Core can load the bridge. The app will create its config entry and register the account webhooks after Core starts again.',
    notification_id: 'whatsapp_mcp_bridge_restart',
  })
  await rm(restartMarker, { force: true })
  logger.info('Created or updated the Home Assistant bridge restart notification')
}

export async function syncBridgeIntegration(accounts, logger) {
  const token = process.env.SUPERVISOR_TOKEN
  if (!token) {
    logger.warn('Bridge auto-install is disabled because SUPERVISOR_TOKEN is unavailable')
    return
  }

  try {
    const restartRequired = await installComponent(logger)
    const accountsChanged = await saveAccounts(accounts, logger)
    if (restartRequired) {
      await notifyRestart(token, logger)
      return
    }

    let restartPending = false
    try { restartPending = (await readFile(restartMarker, 'utf8')) === '1' } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    if (restartPending) {
      await notifyRestart(token, logger)
      return
    }

    return await ensureConfigEntry(token, logger, accountsChanged)
  } catch (error) {
    logFailure(logger, 'bridge.integration_setup', error, {}, 'warn')
    throw error
  }
}

export async function startBridgeSetup(accounts, logger) {
  if (!process.env.SUPERVISOR_TOKEN) {
    logger.warn('Bridge auto-install is disabled because SUPERVISOR_TOKEN is unavailable')
    return
  }

  let failures = 0
  let healthy = false
  async function checkAgain() {
    let delay = 30_000
    try {
      const ready = await syncBridgeIntegration(accounts(), logger)
      if (ready && !healthy) logger.info(JSON.stringify({
        event: 'bridge_ready', timestamp: new Date().toISOString(), previous_failures: failures,
      }))
      healthy = Boolean(ready)
      failures = 0
    } catch (error) {
      healthy = false
      const facts = classifyError(error)
      if (!facts.retryable) {
        logFailure(logger, 'bridge.setup_retry_stopped', error, {}, 'error')
        return
      }
      failures += 1
      delay = retryDelay(failures, { baseMs: 30_000, maxMs: 15 * 60_000 })
      logger.warn(JSON.stringify({ event: 'retry_scheduled', operation: 'bridge.integration_setup',
        attempt: failures, delay_ms: delay, retryable: true, code: facts.code, status: facts.status }))
    }
    const timer = setTimeout(checkAgain, delay)
    timer.unref()
  }
  await checkAgain()
}
