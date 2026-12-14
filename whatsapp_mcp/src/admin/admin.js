import { configuredHomeAssistantOrigin, httpsOrigin } from './ha-origin.js'

const el = id => document.getElementById(id)
const selection = el('accounts')
const chatSearch = el('chat-query')
const permissionFilter = el('chat-permission-filter')
let active
let nextOffset = 0
let searchTimer
let filterRemovalTimer
const refreshing = new Set()
let chatController
let pollFailures = 0
let pollTimer
let polling = false
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
let chatsRequest = 0
let detailsRequest = 0
let accountsRequest = 0

async function api(path, method = 'GET', data, signal) {
  const options = { method, credentials: 'same-origin', signal }
  const operation = `${method} ${new URL(`./api/accounts${path}`, import.meta.url).pathname}`
  if (method !== 'GET') {
    options.headers = { 'Content-Type': 'application/json', 'X-HA-WhatsApp-Admin': '1' }
    options.body = JSON.stringify(data ?? {})
  }
  try {
    const response = await fetch(new URL(`./api/accounts${path}`, import.meta.url), options)
    const body = response.headers.get('content-type')?.includes('application/json') ? await response.json() : null
    if (!response.ok || !body) {
      const error = new Error(`${body?.error ?? `Request failed (${response.status})`}${body?.request_id ? ` (reference ${body.request_id})` : ''}`)
      error.operation = operation
      throw error
    }
    return body
  } catch (error) {
    if (!error.operation) error.operation = operation
    throw error
  }
}

function showError(error) {
  el('notice').textContent = error.operation ? `${error.operation} failed: ${error.message}` : error.message
}

function showToken(token, name) {
  el('token-account').textContent = name
  el('token').textContent = token
  el('credential').hidden = false
}

function activate(account, updateSettings) {
  const changed = active?.slug !== account?.slug
  const connected = active?.state !== 'connected' && account?.state === 'connected'
  const pairingChanged = active?.pairingAvailable !== account?.pairingAvailable
  active = account
  el('account').hidden = !account
  el('chat-settings').hidden = !account
  if (changed) {
    cancelChatRequest()
    el('snapshot-status').textContent = refreshing.has(account?.slug) ? 'Refreshing chats and contacts…' : ''
    showOAuth({})
    if (account) loadOAuth(account.slug).catch(showError)
  }
  if (!account) return
  el('account-context').textContent = `Showing ${account.name} · ${account.endpoint}`
  el('account-title').textContent = `Account settings · ${account.name}`
  el('chats-title').textContent = `Chats · ${account.name}`
  el('endpoint').textContent = account.endpoint
  el('state').textContent = [account.state.replaceAll('_', ' '), account.error, account.warning].filter(Boolean).join(' · ')
  el('reconnect').hidden = account.state === 'connected' || account.pairingAvailable
  el('pairing').hidden = !account.pairingAvailable
  el('refresh-snapshot').disabled = account.state !== 'connected' || refreshing.has(account.slug)
  if (account.pairingAvailable && (changed || pairingChanged)) updateQr()
  if (changed || updateSettings) {
    el('allow-create-group').checked = account.allowCreateGroup
  }
  if (changed) {
    detailsRequest += 1
    el('chat-details').hidden = true
    el('chat-details').replaceChildren()
    chatSearch.value = ''
    permissionFilter.value = 'all'
  }
  if (changed || connected) loadChats().catch(showError)
}

function updateQr() {
  if (!active?.pairingAvailable) {
    el('pairing-qr').removeAttribute('src')
    return
  }
  el('pairing-qr').src = new URL(`./api/accounts/${active.slug}/qr?t=${Date.now()}`, import.meta.url)
}

async function refresh(selected = selection.value) {
  const request = ++accountsRequest
  const { accounts } = await api('')
  if (request !== accountsRequest) return
  const account = accounts.find(item => item.slug === selected) ?? accounts[0]
  selection.replaceChildren(...accounts.map(item => new Option(`${item.name} (${item.slug})`, item.slug)))
  if (account) selection.value = account.slug
  activate(account, false)
}

function chatAvatar(name, group) {
  const badge = document.createElement('span')
  badge.className = 'chat-avatar'
  badge.setAttribute('aria-hidden', 'true')
  const emoji = [...segmenter.segment(name ?? '')]
    .find(({ segment }) => /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u.test(segment))?.segment
  const initials = (name ?? '').trim().split(/\s+/u).slice(0, 2)
    .map(word => segmenter.segment(word)[Symbol.iterator]().next().value?.segment ?? '').join('')
  badge.textContent = emoji || initials.toLocaleUpperCase() || (group ? '👥' : '👤')
  return badge
}

function chatRow(chat) {
  const row = document.createElement('li')
  const group = chat.id.endsWith('@g.us')
  const number = /^([0-9]+)@s\.whatsapp\.net$/.exec(chat.id)?.[1]
  const open = document.createElement('button')
  open.type = 'button'
  open.className = 'chat-open'
  const copy = document.createElement('span')
  copy.className = 'chat-copy'
  const name = document.createElement('strong')
  name.textContent = chat.name || (number ? '+' + number : chat.id)
  const summary = document.createElement('small')
  summary.textContent = group ? 'Group' : number ? '+' + number : 'Contact'
  copy.append(name, summary)
  open.append(chatAvatar(chat.name, group), copy)
  if (chat.lastActivity) {
    const date = new Date(chat.lastActivity)
    const time = document.createElement('time')
    time.dateTime = date.toISOString()
    time.title = date.toLocaleString()
    time.textContent = date.toDateString() === new Date().toDateString()
      ? date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
      : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
    open.append(time)
  }
  open.addEventListener('click', () => showDetails(chat).catch(showError))
  const permission = document.createElement('div')
  permission.className = 'permission-switch'
  permission.setAttribute('role', 'radiogroup')
  permission.setAttribute('aria-label', `Permission for ${chat.name ?? chat.id}`)
  for (const [value, label] of [[null, 'Blocked'], ['read', 'Read'], ['read_send', 'Read + send']]) {
    const option = document.createElement('button')
    option.type = 'button'
    option.className = 'permission-option'
    option.setAttribute('role', 'radio')
    option.setAttribute('aria-checked', String((chat.policy ?? null) === value))
    option.textContent = label
    option.addEventListener('click', () => saveChatPermission(chat, value, permission, option).catch(showError))
    permission.append(option)
  }
  row.append(open, permission)
  return row
}

async function saveChatPermission(chat, policy, group, selected) {
  if ((chat.policy ?? null) === policy) return
  const options = [...group.querySelectorAll('[role="radio"]')]
  options.forEach(option => { option.disabled = true })
  const slug = active?.slug
  try {
    await api(`/${slug}/chats`, 'PUT', { chatId: chat.id, policy })
    if (active?.slug !== slug) return
    chat.policy = policy
    for (const option of options) {
      option.setAttribute('aria-checked', String(option === selected))
    }
    el('notice').textContent = 'Chat permission saved'
    const filter = permissionFilter.value
    const remainsVisible = filter === 'all' || (filter === 'default' ? policy === null : policy === filter)
    if (!remainsVisible) {
      clearTimeout(filterRemovalTimer)
      filterRemovalTimer = setTimeout(() => {
        filterRemovalTimer = undefined
        loadChats().catch(showError)
      }, 5000)
    }
  } finally {
    options.forEach(option => { option.disabled = false })
  }
}

function cancelChatRequest() {
  chatsRequest += 1
  clearTimeout(searchTimer)
  chatController?.abort()
}

function fetchChats(slug, params) {
  const controller = new AbortController()
  chatController = controller
  const timeout = setTimeout(() => controller.abort(), 12_000)
  return api(`/${slug}/chats?${params}`, 'GET', undefined, controller.signal)
    .catch(error => {
      if (controller.signal.aborted) throw new Error('Search timed out. Try again or check the app log.')
      throw error
    })
    .finally(() => {
      clearTimeout(timeout)
      if (chatController === controller) chatController = undefined
    })
}

async function loadChats({ append = false } = {}) {
  if (!active) return
  cancelChatRequest()
  const request = chatsRequest
  const query = chatSearch.value.trim()
  const permission = permissionFilter.value
  const list = el('chats')
  const status = el('chat-list-status')
  const more = el('load-more')
  el('chat-list-title').textContent = query ? 'Search results' : permission === 'all' ? 'Recent chats' : 'Chats by permission'
  if (!append) {
    clearTimeout(filterRemovalTimer)
    filterRemovalTimer = undefined
    nextOffset = 0
    list.replaceChildren()
    more.hidden = true
  }
  list.setAttribute('aria-busy', 'true')
  status.textContent = query ? 'Searching…' : 'Loading chats…'
  status.hidden = false
  more.disabled = true
  try {
    const params = new URLSearchParams({ query, offset: String(nextOffset), permission })
    const { chats, hasMore } = await fetchChats(active.slug, params)
    if (request !== chatsRequest) return
    status.hidden = true
    list.append(...chats.map(chatRow))
    nextOffset += chats.length
    more.hidden = !hasMore
    if (!nextOffset) {
      status.textContent = query ? 'No matching chats or contacts.' : 'Synced chats will appear here.'
      status.hidden = false
    }
  } catch (error) {
    if (request !== chatsRequest) return
    status.textContent = `Loading chats failed: ${error.message}`
    status.hidden = false
  } finally {
    if (request === chatsRequest) {
      list.setAttribute('aria-busy', 'false')
      more.disabled = false
    }
  }
}

async function refreshVisibleChats({ quiet = false } = {}) {
  if (!active || document.hidden || filterRemovalTimer !== undefined) return
  const list = el('chats')
  if (list.getAttribute('aria-busy') === 'true') return

  const request = ++chatsRequest
  const slug = active.slug
  const query = chatSearch.value.trim()
  const permission = permissionFilter.value
  if (nextOffset > 1000) return
  const loadedCount = Math.max(nextOffset, 5)
  const more = el('load-more')
  list.setAttribute('aria-busy', 'true')

  try {
    const params = new URLSearchParams({ query, offset: '0', permission, limit: String(loadedCount) })
    const { chats: refreshed, hasMore } = await fetchChats(slug, params)
    if (request !== chatsRequest || active?.slug !== slug) return
    list.replaceChildren(...refreshed.map(chatRow))
    nextOffset = refreshed.length
    more.hidden = !hasMore
    if (!nextOffset) {
      const status = el('chat-list-status')
      status.textContent = query ? 'No matching chats or contacts.' : 'Synced chats will appear here.'
      status.hidden = false
    } else {
      el('chat-list-status').hidden = true
    }
  } catch (error) {
    if (request === chatsRequest) {
      if (!quiet) showError(error)
      throw error
    }
  } finally {
    if (request === chatsRequest) list.setAttribute('aria-busy', 'false')
  }
}

async function showDetails(chat) {
  const request = ++detailsRequest
  const panel = el('chat-details')
  panel.hidden = false
  panel.textContent = 'Loading chat details…'
  const item = await api(`/${active.slug}/chat-details?${new URLSearchParams({ id: chat.id })}`)
  if (request !== detailsRequest) return
  const title = document.createElement('h3')
  title.textContent = item.name || item.phoneNumber || item.id
  const detail = document.createElement('p')
  const profile = item.type === 'group' ? item.description : item.about
  detail.textContent = [item.phoneNumber, profile || (item.detailsAvailable ? '' : item.error || 'Profile details unavailable')]
    .filter(Boolean).join(' · ')
  const close = document.createElement('button')
  close.type = 'button'
  close.className = 'secondary'
  close.textContent = 'Close details'
  close.addEventListener('click', () => { panel.hidden = true })
  title.tabIndex = -1
  panel.replaceChildren(title)
  if (detail.textContent) panel.append(detail)
  if (item.members?.length) {
    const heading = document.createElement('p')
    heading.textContent = `${item.members.length} members`
    const list = document.createElement('ul')
    for (const member of item.members) {
      const row = document.createElement('li')
      row.textContent = [member.name, member.phoneNumber].filter(Boolean).join(' · ') || member.id
      list.append(row)
    }
    panel.append(heading, list)
  }
  panel.append(close)
  title.focus()
}

function submit(form, action) {
  el(form).addEventListener('submit', event => {
    event.preventDefault()
    action().catch(showError)
  })
}

submit('add-account', async () => {
  const name = el('name').value.trim()
  const { slug, token, warning } = await api('', 'POST', { name })
  el('name').value = ''
  el('notice').textContent = warning || `${name} added`
  showToken(token, name)
  await refresh(slug)
})

submit('account-policy', async () => {
  const slug = active.slug
  const updated = await api(`/${slug}`, 'PATCH', {
    allowCreateGroup: el('allow-create-group').checked,
  })
  if (active.slug === slug) activate(updated, true)
  el('notice').textContent = `Settings saved for ${updated.name}`
})

function connectorOrigin() {
  const input = el('connector-origin').value.trim()
  if (!input) return ''
  const origin = httpsOrigin(input)
  if (!origin) throw new Error('Enter an HTTPS origin such as https://mcp.example.com')
  return origin
}

function showOAuth({ enabled = false, url = null }) {
  el('oauth-result').hidden = !enabled
  el('oauth-url').textContent = url ?? ''
  el('enable-oauth').hidden = enabled
  el('disable-oauth').hidden = !enabled
}

async function loadOAuth(slug) {
  const state = await api(`/${slug}/oauth`)
  if (active?.slug === slug) showOAuth(state)
}

function oauthAction(id, action, data, render) {
  const button = el(id)
  button.addEventListener('click', async () => {
    const slug = active?.slug
    if (!slug) return
    if (action === 'disable' && !window.confirm('Disable OAuth and revoke all OAuth grants for this account?')) return
    button.disabled = true
    try {
      const result = await api(`/${slug}/oauth`, 'POST', { action, ...data() })
      if (active?.slug === slug) render(result)
    } catch (error) {
      showError(error)
    } finally {
      button.disabled = false
    }
  })
}

oauthAction('enable-oauth', 'enable', () => ({ origin: connectorOrigin() }), showOAuth)
oauthAction('disable-oauth', 'disable', () => ({}), showOAuth)
el('rotate').addEventListener('click', async () => {
  const { slug, name } = active
  if (!window.confirm(`Rotate the token for ${name}? Existing clients will need the new token.`)) return
  try {
    const { token } = await api(`/${slug}/rotate-token`, 'POST')
    showToken(token, name)
    el('notice').textContent = `Token rotated for ${name}`
  } catch (error) {
    showError(error)
  }
})

el('dismiss').addEventListener('click', () => {
  el('credential').hidden = true
  el('token').textContent = ''
  el('token-account').textContent = ''
})

el('reconnect').addEventListener('click', async () => {
  const { slug } = active ?? {}
  if (!slug) return
  const button = el('reconnect')
  button.disabled = true
  el('notice').textContent = ''
  try {
    await api(`/${slug}/reconnect`, 'POST')
    if (active?.slug === slug) await refresh(slug)
  } catch (error) {
    showError(error)
  } finally {
    button.disabled = false
  }
})

el('delete-account').addEventListener('click', async () => {
  const account = active
  if (!account) return
  const confirmed = window.confirm(
    `Delete ${account.name}? This permanently removes its WhatsApp session, synced chats and messages, permissions, MCP token, and OAuth grants.`,
  )
  if (!confirmed) return
  const button = el('delete-account')
  button.disabled = true
  try {
    const result = await api(`/${account.slug}`, 'DELETE')
    el('credential').hidden = true
    el('token').textContent = ''
    el('token-account').textContent = ''
    el('notice').textContent = result.warning || `${account.name} deleted`
    await refresh()
  } catch (error) {
    showError(error)
    await refresh().catch(refreshError => showError(refreshError))
  } finally {
    button.disabled = false
  }
})

selection.addEventListener('change', () => refresh().catch(showError))
el('refresh-snapshot').addEventListener('click', async () => {
  const slug = active?.slug
  const button = el('refresh-snapshot')
  if (!slug || button.disabled) return
  refreshing.add(slug)
  button.disabled = true
  el('snapshot-status').textContent = `Refreshing chats and contacts for ${active.name}…`
  try {
    const result = await api(`/${slug}/sync`, 'POST')
    if (active?.slug !== slug) return
    el('snapshot-status').textContent = `Refreshed ${result.chats} chats and ${result.contacts} contacts for ${active.name}.`
    await loadChats()
  } catch (error) {
    if (active?.slug === slug) el('snapshot-status').textContent = `Chat and contact refresh failed: ${error.message}`
  } finally {
    refreshing.delete(slug)
    if (active?.slug === slug) button.disabled = active.state !== 'connected'
  }
})
chatSearch.addEventListener('input', () => {
  cancelChatRequest()
  el('chats').setAttribute('aria-busy', 'true')
  el('chat-list-status').textContent = 'Searching…'
  el('chat-list-status').hidden = false
  el('load-more').disabled = true
  searchTimer = setTimeout(() => loadChats(), 180)
})
permissionFilter.addEventListener('change', () => loadChats().catch(showError))
el('load-more').addEventListener('click', () => loadChats({ append: true }))

el('connector-origin').value = configuredHomeAssistantOrigin(window)
refresh().catch(showError)
async function poll() {
  if (polling) return schedulePoll(5000)
  polling = true
  try {
    await refresh()
    updateQr()
    if (!document.hidden) await refreshVisibleChats({ quiet: true })
    if (pollFailures) {
      pollFailures = 0
      if (el('notice').textContent.startsWith('Live refresh failed')) el('notice').textContent = ''
    }
    schedulePoll(document.hidden ? 15_000 : 5000)
  } catch (error) {
    pollFailures += 1
    const delay = Math.min(60_000, 5000 * (2 ** Math.min(pollFailures - 1, 4)))
    el('notice').textContent = `Live refresh failed${error.operation ? ` (${error.operation})` : ''}: ${error.message}. Showing the last saved data. Retrying in ${Math.ceil(delay / 1000)} seconds.`
    schedulePoll(delay)
  } finally {
    polling = false
  }
}

function schedulePoll(delay) {
  clearTimeout(pollTimer)
  pollTimer = setTimeout(() => { void poll() }, delay)
}

schedulePoll(5000)
