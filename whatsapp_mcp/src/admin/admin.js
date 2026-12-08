const el = id => document.getElementById(id)
const selection = el('accounts')
const chatSearch = el('chat-query')
let active
let page = 0
let chatsRequest = 0
let detailsRequest = 0
let accountsRequest = 0

async function api(path, method = 'GET', data) {
  const options = { method, credentials: 'same-origin' }
  if (method !== 'GET') {
    options.headers = { 'Content-Type': 'application/json', 'X-HA-WhatsApp-Admin': '1' }
    options.body = JSON.stringify(data ?? {})
  }
  const response = await fetch(new URL(`./api/accounts${path}`, import.meta.url), options)
  const body = await response.json()
  if (!response.ok) throw new Error(body.error ?? 'Request failed')
  return body
}

function showError(error) {
  el('notice').textContent = error.message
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
  if (!account) return
  el('endpoint').textContent = account.endpoint
  el('state').textContent = account.state.replaceAll('_', ' ')
  el('pairing').hidden = !account.pairingAvailable
  if (account.pairingAvailable && (changed || pairingChanged)) updateQr()
  if (changed || updateSettings) {
    el('default-policy').value = account.defaultPolicy
    el('allow-send').checked = account.allowSend
    el('allow-create-group').checked = account.allowCreateGroup
  }
  if (changed) {
    detailsRequest += 1
    el('chat-details').hidden = true
    el('chat-details').replaceChildren()
    el('chat-id').value = ''
    page = 0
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
  selection.replaceChildren(...accounts.map(item => new Option(item.name, item.slug)))
  if (account) selection.value = account.slug
  activate(account, false)
}

async function loadChats() {
  if (!active) return
  const request = ++chatsRequest
  const params = new URLSearchParams({ query: chatSearch.value, offset: String(page * 50) })
  const { chats } = await api(`/${active.slug}/chats?${params}`)
  if (request !== chatsRequest) return
  el('chats').replaceChildren(...chats.map(chat => {
    const row = document.createElement('li')
    const group = chat.id.endsWith('@g.us')
    const number = /^([0-9]+)@s\.whatsapp\.net$/.exec(chat.id)?.[1]
    const open = document.createElement('button')
    open.type = 'button'
    open.className = 'chat-open'
    const name = document.createElement('strong')
    name.textContent = chat.name || (number ? '+' + number : chat.id)
    const summary = document.createElement('small')
    const time = chat.lastActivity ? new Date(chat.lastActivity).toLocaleString() : ''
    summary.textContent = [group ? 'Group' : number && chat.name ? '+' + number : 'Contact', time]
      .filter(Boolean).join(' · ')
    open.append(name, summary)
    open.addEventListener('click', () => showDetails(chat).catch(showError))
    const edit = document.createElement('button')
    edit.type = 'button'
    edit.className = 'secondary'
    edit.textContent = { allow: 'Allowed', block: 'Blocked' }[chat.policy] ?? 'Account default'
    edit.setAttribute('aria-label', `Edit access for ${chat.name ?? chat.id}`)
    edit.addEventListener('click', () => {
      el('chat-id').value = chat.id
      el('chat-rule-policy').value = chat.policy ?? ''
      el('chat-rule-policy').focus()
    })
    row.append(open, edit)
    return row
  }))
  if (!chats.length) {
    const empty = document.createElement('li')
    empty.textContent = chatSearch.value ? 'No matching chats or contacts.' : 'Synced chats will appear here.'
    el('chats').append(empty)
  }
  el('previous-page').disabled = page === 0
  el('next-page').disabled = chats.length < 50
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
  detail.textContent = [item.phoneNumber, profile || (item.detailsAvailable ? '' : 'Profile details unavailable')]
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
  const { slug, token } = await api('', 'POST', { name })
  el('name').value = ''
  el('notice').textContent = `${name} added`
  showToken(token, name)
  await refresh(slug)
})

submit('account-policy', async () => {
  const slug = active.slug
  const updated = await api(`/${slug}`, 'PATCH', {
    defaultPolicy: el('default-policy').value,
    allowSend: el('allow-send').checked,
    allowCreateGroup: el('allow-create-group').checked,
  })
  if (active.slug === slug) activate(updated, true)
  el('notice').textContent = `Settings saved for ${updated.name}`
})

submit('chat-rule', async () => {
  await api(`/${active.slug}/chats`, 'PUT', {
    chatId: el('chat-id').value.trim(),
    policy: el('chat-rule-policy').value || null,
  })
  el('notice').textContent = 'Chat exception saved'
  await loadChats()
})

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

selection.addEventListener('change', () => refresh().catch(showError))
chatSearch.addEventListener('input', () => {
  page = 0
  loadChats().catch(showError)
})
el('refresh-chats').addEventListener('click', () => loadChats().catch(showError))
el('previous-page').addEventListener('click', () => {
  page -= 1
  loadChats().catch(showError)
})
el('next-page').addEventListener('click', () => {
  page += 1
  loadChats().catch(showError)
})

refresh().catch(showError)
setInterval(async () => {
  try {
    await refresh()
    updateQr()
  } catch (error) {
    showError(error)
  }
}, 5000)
