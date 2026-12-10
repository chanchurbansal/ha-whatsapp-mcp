import { join } from 'node:path'
import { rm } from 'node:fs/promises'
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
    const store = openAccountStore(dir)
    store.migrateLegacyPermissions(Boolean(row.allowSend))
    catalog.setBlockedDefault(row.slug)
    const account = {
      slug: row.slug,
      name: row.name,
      digest: row.digest,
      allowCreateGroup: Boolean(row.allowCreateGroup),
      dir,
      store,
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
      isSnapshotFresh: store.isSnapshotFresh,
      markSnapshotSynced: store.markSnapshotSynced,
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
    const { slug, name, allowCreateGroup, status } = account
    return { slug, name, allowCreateGroup, state: status.state,
      pairingAvailable: Boolean(status.qr), endpoint: `/mcp/whatsapp/${slug}` }
  }

  for (const row of catalog.read()) connect(restore(row))

  return {
    get,
    authenticate(slug, header) {
      const account = get(slug)
      if (!acceptsToken(header, account.digest)) throw new RequestError(401, 'Valid account token required')
      return account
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
      const row = { slug, name, digest, allowCreateGroup: false }
      catalog.add(row)
      const account = restore(row)
      connect(account)
      return { ...view(account), token }
    },
    update(account, input) {
      const update = { ...account }
      for (const key of ['allowCreateGroup']) {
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
    async reconnect(account) {
      if (typeof account.adapter.reconnect === 'function') {
        await account.adapter.reconnect({ reauthenticate: true })
      } else {
        await account.adapter.stop()
        connect(account)
        await account.connecting
      }
      return view(account)
    },
    async remove(account) {
      await account.adapter.stop()
      await account.connecting
      account.store.close()
      catalog.remove(account.slug)
      accounts.delete(account.slug)
      await rm(account.dir, { recursive: true, force: true })
      return { deleted: true }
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
