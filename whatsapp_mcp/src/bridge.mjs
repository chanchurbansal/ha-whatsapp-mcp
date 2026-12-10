import { cp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const domain = 'whatsapp_mcp_bridge'
const componentSource = '/app/custom_components/whatsapp_mcp_bridge'
const componentDestination = '/config/custom_components/whatsapp_mcp_bridge'
const accountsFile = '/config/.whatsapp_mcp_bridge.json'
const coreApi = 'http://supervisor/core/api'

async function readManifest(path) {
  try {
    return JSON.parse(await readFile(join(path, 'manifest.json'), 'utf8'))
  } catch {
    return undefined
  }
}

async function installComponent(logger) {
  const source = await readManifest(componentSource)
  if (!source) throw new Error('Bundled bridge integration manifest is missing')
  const installed = await readManifest(componentDestination)
  if (installed?.version === source.version) {
    logger.info(`Bridge integration ${source.version} is already installed`)
    return false
  }

  const parent = join('/config/custom_components')
  await mkdir(parent, { recursive: true })
  const staging = join(parent, `.${domain}.staging`)
  await rm(staging, { recursive: true, force: true })
  await cp(componentSource, staging, { recursive: true })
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
  } catch {}
  if (existing === value) return false

  const temporary = `${accountsFile}.tmp`
  await writeFile(temporary, value, { mode: 0o600 })
  await rename(temporary, accountsFile)
  logger.info(`Updated bridge account list with ${accounts.length} account(s)`)
  return true
}

async function coreRequest(token, path, method = 'GET', body) {
  const response = await fetch(coreApi + path, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  })
  const content = await response.text()
  if (!response.ok) throw new Error(`Home Assistant API ${method} ${path} returned ${response.status}: ${content.slice(0, 300)}`)
  return content ? JSON.parse(content) : undefined
}

async function ensureConfigEntry(token, logger, reloadExisting) {
  const entries = await coreRequest(token, '/config/config_entries/entry')
  const existing = entries.find(entry => entry.domain === domain)
  if (existing) {
    if (reloadExisting) {
      await coreRequest(token, `/config/config_entries/entry/${existing.entry_id}/reload`, 'POST')
      logger.info('Reloaded WhatsApp MCP Bridge config entry after account list update')
    } else {
      logger.info('WhatsApp MCP Bridge config entry is present')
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
  try {
    await coreRequest(token, '/services/persistent_notification/create', 'POST', {
      title: 'Restart Home Assistant to finish WhatsApp MCP setup',
      message: 'WhatsApp MCP installed or updated the WhatsApp MCP Bridge integration. Restart Home Assistant once so Core can load the bridge. The app will create its config entry and register the account webhooks after Core starts again.',
      notification_id: 'whatsapp_mcp_bridge_restart',
    })
    logger.info('Created Home Assistant restart notification for the bridge integration')
  } catch (error) {
    logger.warn(`Could not create bridge restart notification: ${error.message}`)
  }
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

    await ensureConfigEntry(token, logger, accountsChanged)
  } catch (error) {
    logger.warn(`Bridge integration setup will retry: ${error.message}`)
    throw error
  }
}

export async function startBridgeSetup(accounts, logger) {
  if (!process.env.SUPERVISOR_TOKEN) {
    logger.warn('Bridge auto-install is disabled because SUPERVISOR_TOKEN is unavailable')
    return
  }

  async function checkAgain() {
    try {
      await syncBridgeIntegration(accounts(), logger)
    } catch {
      logger.info('Bridge setup is not ready yet. It will retry in 30 seconds.')
    }
    const timer = setTimeout(checkAgain, 30_000)
    timer.unref()
  }
  await checkAgain()
}
