import { join } from 'node:path'
import { acceptsToken, issueToken, openAccountStore, openCatalog, phoneNumber } from './store.mjs'

export class RequestError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

export function openAccounts(dataDir, adapterFactory, logger) {
  const catalog = openCatalog(dataDir)
  const accounts = new Map()

  function restore(row) {
    const dir = join(dataDir, row.slug)
    const account = {
      ...row,
      allowSend: Boolean(row.allowSend),
      allowCreateGroup: Boolean(row.allowCreateGroup),
      dir,
      store: openAccountStore(dir),
      status: { state: 'connecting' },
    }
    accounts.set(account.slug, account)
    return account
  }

  function connect(account) {
    const { store } = account
    account.adapter = adapterFactory({
      slug: account.slug,
      sessionDir: join(account.dir, 'session'),
      onStatus: status => { account.status = status },
      onChats: store.saveChats,
      onContacts: store.saveContacts,
      onMessages: store.saveMessages,
      onAliases: store.saveAliases,
      logger,
    })
    account.connecting = Promise.resolve().then(() => account.adapter.start()).catch(() => {
      account.status = { state: 'failed' }
      logger.error('WhatsApp account startup failed')
    })
  }

  function get(slug) {
    const account = accounts.get(slug)
    if (!account) throw new RequestError(404, 'Account not found')
    return account
  }

  function view(account) {
    const { slug, name, defaultPolicy, allowSend, allowCreateGroup, status } = account
    return { slug, name, defaultPolicy, allowSend, allowCreateGroup, state: status.state,
      connectorEnabled: Boolean(account.connectorDigest), pairingAvailable: Boolean(status.qr), endpoint: `/mcp/whatsapp/${slug}` }
  }

  for (const row of catalog.read()) connect(restore(row))

  return {
    get,
    authenticate(slug, header) {
      const account = get(slug)
      if (!acceptsToken(header, account.digest)) throw new RequestError(401, 'Valid account token required')
      return account
    },
    authenticateConnector(slug, secret) {
      const account = accounts.get(slug)
      if (!account?.connectorDigest || !acceptsToken(`Bearer ${secret}`, account.connectorDigest)) {
        throw new RequestError(404, 'Endpoint not found')
      }
      return account
    },
    issueConnector(account) {
      const { token, digest } = issueToken()
      catalog.saveConnector(account.slug, digest)
      account.connectorDigest = digest
      return { path: `/mcp/whatsapp/${account.slug}/connect/${token}` }
    },
    revokeConnector(account) {
      catalog.removeConnector(account.slug)
      account.connectorDigest = null
      return { connectorEnabled: false }
    },
    list: () => [...accounts.values()].map(view),
    view,
    add({ name }) {
      if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/.test(name)) {
        throw new RequestError(400, 'Use 1–48 letters, digits, hyphens, or underscores for the account name')
      }
      const slug = name.toLowerCase()
      if (accounts.has(slug)) throw new RequestError(409, 'An account already uses this endpoint')
      const { token, digest } = issueToken()
      const row = { slug, name, digest, defaultPolicy: 'block', allowSend: false, allowCreateGroup: false }
      catalog.add(row)
      const account = restore(row)
      connect(account)
      return { ...view(account), token }
    },
    update(account, input) {
      const update = { ...account }
      if ('defaultPolicy' in input) {
        if (!['allow', 'block'].includes(input.defaultPolicy)) {
          throw new RequestError(400, 'defaultPolicy must be allow or block')
        }
        update.defaultPolicy = input.defaultPolicy
      }
      for (const key of ['allowSend', 'allowCreateGroup']) {
        if (!(key in input)) continue
        if (typeof input[key] !== 'boolean') throw new RequestError(400, `${key} must be a boolean`)
        update[key] = input[key]
      }
      catalog.save(update)
      Object.assign(account, update)
      return view(account)
    },
    rotate(account) {
      const { token, digest } = issueToken()
      catalog.save({ ...account, digest })
      account.digest = digest
      return { token }
    },
    async close() {
      await Promise.allSettled([...accounts.values()].map(async account => {
        await account.adapter.stop()
        await account.connecting
      }))
      for (const account of accounts.values()) account.store.close()
      catalog.close()
    },
  }
}

export async function describeChat(account, chatId, visible = () => true) {
  const { store } = account
  const id = store.canonical(chatId)
  const isGroup = id.endsWith('@g.us')
  const base = { id, name: store.knownName(id), type: isGroup ? 'group' : 'person',
    phoneNumber: phoneNumber(id) }
  if (account.status.state !== 'connected') return { ...base, detailsAvailable: false }
  try {
    const details = await account.adapter.chatDetails(id)
    if (!isGroup) return { ...base, detailsAvailable: true, about: details.about }
    const members = [...new Set(details.members.map(store.canonical))]
      .filter(visible)
      .map(memberId => ({ id: memberId, name: store.knownName(memberId), phoneNumber: phoneNumber(memberId) }))
    return { ...base, name: details.name ?? base.name, detailsAvailable: true,
      description: details.description, members }
  } catch {
    return { ...base, detailsAvailable: false }
  }
}
