import { openAttachments } from './attachments.mjs'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { acceptsToken, issueToken, openAccountStore, openCatalog, phoneNumber } from './store.mjs'
import { classifyError, logFailure, publicErrorMessage } from './diagnostics.mjs'

export class RequestError extends Error {
  constructor(status, message, { cause, retryable } = {}) {
    super(message, { cause })
    this.status = status
    if (retryable !== undefined) this.retryable = retryable
  }
}

export function openAccounts(dataDir, adapterFactory, logger, cacheOptions) {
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
      attachments: openAttachments(dir, logger, cacheOptions),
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
    account.connecting = Promise.resolve().then(() => account.adapter.start()).catch(error => {
      account.status = { state: 'failed', error: publicErrorMessage(error, 'WhatsApp account startup failed. Check app logs.') }
      logFailure(logger, 'whatsapp.account_start', error, { account: account.slug })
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
      ...(status.error ? { error: status.error } : {}), ...(status.warning ? { warning: status.warning } : {}),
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
      // A failed deletion must never let a new profile inherit another account's files.
      if (existsSync(join(dataDir, slug))) throw new RequestError(409, 'Local files already exist for this endpoint')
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
      let phase = 'stop WhatsApp session'
      try {
        await account.adapter.stop()
        await account.connecting
        phase = 'close account database'
        await account.attachments.close()
        account.store.close()
        phase = 'remove account catalog entry'
        catalog.remove(account.slug)
        accounts.delete(account.slug)
        phase = 'remove local account files'
        await rm(account.dir, { recursive: true, force: true })
        return { deleted: true }
      } catch (error) {
        logFailure(logger, 'account.delete', error, { account: account.slug, phase })
        const partial = phase === 'remove local account files'
          ? ' The account was removed, but some local files may remain.'
          : ''
        throw new RequestError(500, `Account deletion failed during ${phase}.${partial} Refresh the account list and check app logs.`, {
          cause: error,
          retryable: classifyError(error).retryable,
        })
      }
    },
    async close() {
      const results = await Promise.allSettled([...accounts.values()].map(async account => {
        await account.adapter.stop()
        await account.connecting
      }))
      results.forEach((result, index) => {
        if (result.status === 'rejected') logFailure(logger, 'account.shutdown', result.reason,
          { account: [...accounts.keys()][index] }, 'warn')
      })
      for (const account of accounts.values()) {
        await account.attachments.close()
        try { account.store.close() } catch (error) {
          logFailure(logger, 'account.database_close', error, { account: account.slug })
        }
      }
      catalog.close()
    },
  }
}

export async function describeChat(account, chatId, visible = () => true, logger = console, requestId) {
  const { store } = account
  const id = store.canonical(chatId)
  const isGroup = id.endsWith('@g.us')
  const base = { id, name: store.knownName(id), type: isGroup ? 'group' : 'person',
    phoneNumber: phoneNumber(id) }
  if (account.status.state !== 'connected') return { ...base, detailsAvailable: false }
  try {
    const details = await account.adapter.chatDetails(id, requestId)
    if (!isGroup) return { ...base, detailsAvailable: true, about: details.about,
      ...(details.aboutUnavailable ? { aboutUnavailable: true, request_id: requestId } : {}) }
    const members = [...new Set(details.members.map(store.canonical))]
      .filter(visible)
      .map(memberId => ({ id: memberId, name: store.knownName(memberId), phoneNumber: phoneNumber(memberId) }))
    return { ...base, name: details.name ?? base.name, detailsAvailable: true,
      description: details.description, members }
  } catch (error) {
    logFailure(logger, 'whatsapp.chat_details', error, { account: account.slug, requestId }, 'warn')
    return { ...base, detailsAvailable: false, request_id: requestId,
      error: publicErrorMessage(error, 'Live WhatsApp details are unavailable. Try again.') }
  }
}
