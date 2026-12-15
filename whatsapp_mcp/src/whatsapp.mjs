import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { classifyError, logEvent, logFailure, publicErrorMessage, retryDelay, retryTransient } from './diagnostics.mjs';

const mediaTypes = new Set(['image', 'video', 'audio', 'document', 'sticker', 'ptt', 'call_log', 'poll_creation', 'scheduled_event_creation']);

function serialized(value) {
  if (typeof value === 'string') return value;
  return value?._serialized ?? value?.id?._serialized ?? '';
}

function normalizeId(value) {
  return serialized(value).replace(/@c\.us$/, '@s.whatsapp.net');
}

function authorId(author) {
  // WhatsApp can qualify a group author with the sending device number.
  return normalizeId(author).replace(/^(\d+):\d+(@(?:lid|s\.whatsapp\.net))$/, '$1$2');
}

function webId(value) {
  return normalizeId(value).replace(/@s\.whatsapp\.net$/, '@c.us');
}

function messageChatId(message) {
  const from = normalizeId(message?.from)
  return from.endsWith('@g.us') ? from : normalizeId(message?.fromMe ? message?.to : message?.from)
}

async function findMessageInChat(client, chatId, messageId) {
  const remoteChatId = webId(chatId)
  for (const fromMe of ['true', 'false']) {
    let message
    try { message = await client.getMessageById(`${fromMe}_${remoteChatId}_${messageId}`) } catch {}
    if (message && messageChatId(message) === normalizeId(remoteChatId)) return message
  }
  return null
}

// WhatsApp keys include the original remote address and sometimes a group participant.
// Only use server-side addresses and metadata from this account's message store.
function messageKeys({ chatId, id, fromMe, senderId }) {
  const base = `${Boolean(fromMe)}_${webId(chatId)}_${id}`
  return chatId.endsWith('@g.us') && isPerson(senderId ?? '')
    ? [`${base}_${webId(senderId)}`, base] : [base]
}

function lookupKeys(source, addresses) {
  const keys = new Set(source.webId ? [source.webId] : [])
  const directions = source.fromMe == null ? [false, true] : [Boolean(source.fromMe)]
  for (const chatId of new Set([source.chatId, ...addresses])) {
    for (const fromMe of directions) {
      for (const key of messageKeys({ ...source, chatId, fromMe })) keys.add(key)
    }
  }
  return keys
}

function isPerson(id) {
  return /@(?:lid|s\.whatsapp\.net)$/.test(id);
}

function isChat(id) {
  return isPerson(id) || id.endsWith('@g.us');
}

function unixMillis(value) {
  const seconds = Number(value);
  const timestamp = seconds * 1000;
  return Number.isSafeInteger(timestamp) && timestamp > 0 ? timestamp : null;
}

function toContact(contact) {
  const id = normalizeId(contact?.id);
  if (!isPerson(id)) return null;
  const name = contact.pushname || contact.verifiedName || null;
  const savedName = contact.name || contact.shortName || null;
  const hasSavedName = contact.name !== undefined || contact.shortName !== undefined;
  return { id, name, ...(hasSavedName ? { savedName } : {}) };
}

function toChat(chat, fallbackName) {
  const id = normalizeId(chat?.id);
  if (!isChat(id)) return null;
  const lastActivity = unixMillis(chat.timestamp ?? chat.lastMessage?.timestamp);
  return {
    id,
    name: chat.name || fallbackName || null,
    ...(chat.parentGroupId ? { parentGroupId: normalizeId(chat.parentGroupId) } : {}),
    ...(lastActivity ? { lastActivity } : {}),
  };
}

function toMessage(message, selfId) {
  if (!message?.id || message.isEphemeral || message.isViewOnce) return null;
  const id = message.id.id ?? String(message.id._serialized ?? '').split('_').at(-1);
  if (typeof id !== 'string' || !id) return null;
  const from = normalizeId(message.from);
  const to = normalizeId(message.to);
  const chatId = from.endsWith('@g.us') ? from : message.fromMe ? to : from;
  if (!isChat(chatId)) return null;
  const timestamp = unixMillis(message.timestamp);
  if (!timestamp) return null;
  const type = mediaTypes.has(message.type) ? message.type : null;
  if (!type && typeof message.body !== 'string') return null;
  const senderId = message.author ? authorId(message.author)
    : message.fromMe ? selfId : from;
  return {
    id,
    chatId,
    senderId: isPerson(senderId) ? senderId : chatId,
    timestamp,
    fromMe: Boolean(message.fromMe),
    text: typeof message.body === 'string' ? message.body : '',
    ...(message.id._serialized ? { webId: message.id._serialized } : {}),
    ...(type ? { mediaType: ({ ptt: 'audio', poll_creation: 'poll', scheduled_event_creation: 'event' })[type] ?? type } : {}),
  };
}

export function createWhatsAppAdapter({
  slug = 'unknown', sessionDir, onStatus, onChats, onContacts, onMessages, onAliases,
  isSnapshotFresh = () => false, markSnapshotSynced = () => {}, logger = console,
  loadLibrary = () => import('whatsapp-web.js'),
}) {
  let library;
  let client;
  let pendingStart;
  let cancelStartup;
  let pendingStop;
  let pendingReconnect;
  let retry;
  let generation = 0;
  let attempts = 0;
  let online = false;
  const unsupportedAbout = new WeakSet();
  let snapshotQueue = Promise.resolve();
  let forcedSnapshot;
  let snapshotRetryTimer;
  let snapshotAttempts = 0;
  const tasks = new Set();
  const contactsById = new Map();
  const authDir = join(sessionDir, 'webjs-auth');

  const recentEvents = [];
  let startedAt;
  function record(phase, fields = {}, level = 'info') {
    const event = { timestamp: new Date().toISOString(), generation, phase,
      elapsed_ms: Math.round(performance.now() - startedAt), ...fields };
    recentEvents.push(event);
    if (recentEvents.length > 32) recentEvents.shift();
    logEvent(logger, 'whatsapp.connection', { account: slug, ...event }, level);
  }

  async function releaseBrowser(active) {
    if (!active) return;
    let timer;
    try {
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Browser cleanup timed out')), 15_000);
        timer.unref();
      });
      await Promise.race([active.destroy(), timeout]);
    } catch (error) {
      logFailure(logger, 'whatsapp.browser_cleanup', error, { account: slug }, 'warn');
      // Only terminate the local Chromium child owned by this client.
      const child = active.pupBrowser?.process?.();
      if (child && child.exitCode === null && !child.killed) {
        try { child.kill('SIGTERM'); } catch (failure) {
          logFailure(logger, 'whatsapp.browser_terminate', failure, { account: slug }, 'warn');
        }
      }
    } finally {
      clearTimeout(timer);
    }
  }

  function reconnect({ reauthenticate = false, previousClient } = {}) {
    if (pendingStop) return Promise.resolve();
    if (!pendingReconnect || previousClient) cancelStartup?.();
    if (pendingReconnect) {
      if (!previousClient) return pendingReconnect;
      // Logout can arrive during initialize() of a replacement client.
      const requested = generation;
      return pendingReconnect.then(() => {
        if (requested === generation) return reconnect({ reauthenticate, previousClient });
      });
    }
    const requestedGeneration = generation;
    const operation = (async () => {
      if (pendingStart) await pendingStart;
      if (pendingStop || requestedGeneration !== generation) return;
      generation += 1;
      const current = generation;
      clearTimeout(retry);
      retry = undefined;
      online = false;
      const active = previousClient ?? client;
      client = undefined;
      onStatus({ state: 'connecting' });
      await releaseBrowser(active);
      if (reauthenticate) {
        try {
          await rm(authDir, { recursive: true, force: true });
        } catch (error) {
          logFailure(logger, 'whatsapp.session_reset', error, { account: slug });
          onStatus({ state: 'failed', error: 'Could not reset the linked session. Check app logs.' });
          throw error;
        }
      }
      if (current === generation) await beginConnect();
    })();
    pendingReconnect = operation.finally(() => { pendingReconnect = undefined; });
    return pendingReconnect;
  }

  function connectedClient() {
    if (!client || !online) throw new Error('WhatsApp account is disconnected.');
    return client;
  }

  function connectionErrorFacts(error) {
    const facts = classifyError(error)
    const detail = `${error?.name ?? ''} ${error?.message ?? error ?? ''}`
    if (!facts.retryable && (/^(?:TimeoutError|ProtocolError|TargetCloseError)$/.test(error?.name ?? '')
      || /target closed|browser is already running|ProcessSingleton|browser has disconnected|navigation timeout|timed? ?out|onQRChangedEvent.*already exists|net::ERR_(?:NAME_NOT_RESOLVED|INTERNET_DISCONNECTED|CONNECTION_RESET)/i.test(detail))) {
      if (error instanceof Error) error.retryable = true
      return { ...facts, retryable: true }
    }
    return facts
  }

  function track(task, operation, level = 'error') {
    let tracked;
    tracked = Promise.resolve(task).catch(error => {
      logFailure(logger, operation, error, { account: slug }, level);
      if (operation === 'whatsapp.message_event' || operation === 'whatsapp.contact_changed') {
        onStatus({ state: online ? 'connected' : 'disconnected',
          warning: 'A WhatsApp update could not be saved. Local chat data may be incomplete; check app logs.' });
      }
    }).finally(() => tasks.delete(tracked));
    tasks.add(tracked);
    return tracked;
  }

  function persist(operation, action) {
    return retryTransient(operation, action, {
      attempts: 3,
      delay: attempt => retryDelay(attempt, { baseMs: 100, maxMs: 1000 }),
      onRetry: ({ attempt, waitMs, error }) => logger.warn(JSON.stringify({ event: 'retry_scheduled',
        operation, account: slug, attempt, delay_ms: waitMs, code: classifyError(error).code,
        sqlite_code: classifyError(error).sqlite_code })),
    })
  }

  function scheduleReconnect(current, error) {
    if (current !== generation || retry) return;
    const facts = connectionErrorFacts(error);
    if (error && !facts.retryable) {
      onStatus({ state: 'failed', error: publicErrorMessage(error, 'WhatsApp could not start. Check app logs.') });
      return;
    }
    online = false;
    const attempt = ++attempts;
    const delay = retryDelay(attempt);
    record('retry', { attempt, delay_ms: delay }, 'warn');
    onStatus({ state: 'disconnected', warning: `Retrying in ${Math.ceil(delay / 1000)}s (attempt ${attempt}).` });
    retry = setTimeout(() => {
      retry = undefined;
      if (current !== generation || client) return;
      generation += 1;
      void beginConnect().catch(retryError => logFailure(logger, 'whatsapp.connect_retry', retryError, { account: slug }));
    }, delay);
    retry.unref();
  }

  function scheduleSnapshotRetry(active, current, error) {
    if (current !== generation || client !== active || !online) return;
    const facts = logFailure(logger, 'whatsapp.snapshot', error, { account: slug },
      classifyError(error).retryable ? 'warn' : 'error');
    onStatus({ state: 'connected', warning: facts.retryable && snapshotAttempts < 5
      ? 'Chat and contact refresh failed; retrying automatically.'
      : 'Chat and contact refresh failed. Use Refresh chats and contacts.' });
    if (!facts.retryable || snapshotAttempts >= 5 || snapshotRetryTimer) return;
    const attempt = ++snapshotAttempts;
    const delay = retryDelay(attempt, { baseMs: 2000, maxMs: 60_000 });
    logger.warn(JSON.stringify({ event: 'retry_scheduled', operation: 'whatsapp.snapshot', account: slug,
      attempt, delay_ms: delay, retryable: true }));
    snapshotRetryTimer = setTimeout(() => {
      snapshotRetryTimer = undefined;
      if (current !== generation || client !== active || !online) return;
      void track(syncSnapshot(active, current, true).then(() => {
        if (current !== generation || client !== active || !online) return;
        snapshotAttempts = 0;
        onStatus({ state: 'connected' });
      }).catch(nextError => scheduleSnapshotRetry(active, current, nextError)), 'whatsapp.snapshot_retry', 'warn');
    }, delay);
    snapshotRetryTimer.unref();
  }

  async function emitContact(contact) {
    const value = toContact(contact);
    if (!value) return;
    contactsById.set(value.id, contact);
    await persist('whatsapp.contact_persist', () => onContacts([value]));

    const id = normalizeId(contact.id);
    const number = typeof contact.number === 'string' ? contact.number.replace(/\D/g, '') : '';
    if (id.endsWith('@lid') && number) {
      const phoneId = `${number}@s.whatsapp.net`;
      await persist('whatsapp.alias_persist', () => onAliases([{ lid: id, pn: phoneId }]));
      contactsById.set(phoneId, contact);
    }
  }

  async function emitChat(chat, knownContact) {
    const id = normalizeId(chat?.id);
    if (!isChat(id)) return;
    let contact = knownContact ?? contactsById.get(id);
    if (!id.endsWith('@g.us') && typeof chat.getContact === 'function') {
      if (!contact) {
        try {
          contact = await chat.getContact();
          await emitContact(contact);
        } catch (error) {
          logFailure(logger, 'whatsapp.contact_lookup', error, { account: slug }, 'debug');
        }
      }
    }
    const value = toChat(chat, contact?.name || contact?.shortName || contact?.pushname);
    if (value) await persist('whatsapp.chat_persist', () => onChats([value]));
  }

  async function emitMessage(message, current) {
    if (current !== generation) return;
    const selfId = normalizeId(client?.info?.wid);
    const value = toMessage(message, selfId);
    if (!value) return;
    await persist('whatsapp.message_persist', async () => onMessages([value]));
    try {
      const chat = await message.getChat();
      if (current === generation) await emitChat(chat);
    } catch (error) {
      logFailure(logger, 'whatsapp.message_chat_lookup', error, { account: slug }, 'warn');
      if (current === generation) await persist('whatsapp.chat_activity_persist', () =>
        onChats([{ id: value.chatId, lastActivity: value.timestamp }]))
    }
    if (message.author && isPerson(value.senderId) && current === generation) {
      try {
        const contact = await client.getContactById(webId(value.senderId));
        if (current === generation) await emitContact(contact);
      } catch (error) {
        logFailure(logger, 'whatsapp.message_author_lookup', error, { account: slug }, 'debug');
      }
    }
  }

  function syncSnapshot(active, current, force = false) {
    const run = snapshotQueue.catch(() => {}).then(async () => {
      if (current !== generation || client !== active || !online) throw new Error('WhatsApp account is disconnected.')
      const ownerId = normalizeId(active.info?.wid)
      if (!force && isSnapshotFresh(ownerId)) {
        logEvent(logger, 'snapshot_cached', { account: slug, generation })
        return { skipped: true, chats: 0, contacts: 0 }
      }
      const [contacts, chats] = await Promise.all([active.getContacts(), active.getChats()]);
      if (current !== generation || client !== active) throw new Error('WhatsApp account disconnected during sync.')
      const contactRows = [];
      const aliasRows = [];
      for (const contact of contacts) {
        const value = toContact(contact);
        if (!value) continue;
        contactRows.push(value);
        contactsById.set(value.id, contact);
        const id = normalizeId(contact.id);
        const number = typeof contact.number === 'string' ? contact.number.replace(/\D/g, '') : '';
        if (id.endsWith('@lid') && number) {
          const phoneId = `${number}@s.whatsapp.net`;
          aliasRows.push({ lid: id, pn: phoneId });
          contactsById.set(phoneId, contact);
        }
      }
      const chatRows = chats.map(chat => {
        const contact = contactsById.get(normalizeId(chat?.id));
        return toChat(chat, contact?.name || contact?.shortName || contact?.pushname);
      }).filter(Boolean);
      if (contactRows.length) onContacts(contactRows);
      if (aliasRows.length) onAliases(aliasRows);
      if (chatRows.length) onChats(chatRows);
      markSnapshotSynced(ownerId);
      logEvent(logger, 'snapshot_complete', { account: slug, generation, chats: chats.length, contacts: contacts.length });
      return { skipped: false, chats: chats.length, contacts: contacts.length };
    });
    snapshotQueue = run.catch(() => {});
    return run;
  }

  async function connect(current) {
    let active;
    startedAt = performance.now();
    record('starting', { attempt: attempts + 1 });
    onStatus({ state: 'connecting' });
    try {
      if (!library) {
        const loaded = await loadLibrary();
        library = {
          ...(loaded.default && typeof loaded.default === 'object' ? loaded.default : {}),
          ...loaded,
        };
      }
      const missingExports = ['Client', 'LocalAuth', 'MessageMedia'].filter(name => !library[name]);
      if (missingExports.length) {
        throw new Error(`whatsapp-web.js is missing expected exports: ${missingExports.join(', ')}`);
      }
      await mkdir(sessionDir, { recursive: true, mode: 0o700 });
      if (current !== generation) return;

      // whatsapp-web.js 1.34.8 normally continues injecting into the logged-out
      // page after emitting disconnected. Our adapter already replaces that page.
      class AccountClient extends library.Client {
        _registerFramenavigatedHandler() {
          if (this._framenavigatedRegistered) return;
          this._framenavigatedRegistered = true;
          let nextNetworkLog = 0;
          this.pupPage.on('requestfailed', request => {
            if (client !== this || current !== generation || Date.now() < nextNetworkLog) return;
            const code = request.failure()?.errorText;
            if (!/^net::ERR_(NAME_NOT_RESOLVED|DNS_TIMED_OUT|INTERNET_DISCONNECTED|CONNECTION_RESET|CONNECTION_TIMED_OUT|NETWORK_CHANGED)$/.test(code)) return;
            if (URL.parse(request.url())?.hostname !== 'web.whatsapp.com') return;
            nextNetworkLog = Date.now() + 60_000;
            record('network_failure', { code }, 'warn');
          });
          this.pupPage.once('error', () => {
            if (client === this && current === generation) this.emit('disconnected', 'page crash');
          });
          this.pupBrowser?.once('disconnected', () => {
            if (client === this && current === generation) this.emit('disconnected', 'browser exit');
          });
          this.pupPage.on('framenavigated', frame => {
            if (client !== this || current !== generation || frame.parentFrame() !== null) return;
            if (frame.url().includes('post_logout=1') || this.lastLoggedOut) {
              this.emit('disconnected', 'LOGOUT');
              return;
            }
            void this.refreshPage().catch(error => {
              if (client !== this || current !== generation) return;
              logFailure(logger, 'whatsapp.navigation', error, { account: slug }, 'warn');
              this.emit('disconnected', 'navigation failed');
            });
          });
        }

        async refreshPage() {
          const loaded = await this.pupPage.evaluate(() => typeof window.WWebJS !== 'undefined');
          if (!loaded && client === this && current === generation) await this.inject();
        }
      }
      active = new AccountClient({
        authTimeoutMs: 90_000,
        authStrategy: new library.LocalAuth({
          clientId: 'whatsapp',
          dataPath: authDir,
        }),
        puppeteer: {
          headless: true,
          ...(process.env.PUPPETEER_EXECUTABLE_PATH
            ? { executablePath: process.env.PUPPETEER_EXECUTABLE_PATH }
            : {}),
          args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
        },
        takeoverOnConflict: true,
        takeoverTimeoutMs: 10_000,
      });
      client = active;

      // initialize() can hang, or resolve before WhatsApp emits ready.
      // Keep the deadline alive through either case, but never expire a QR awaiting a scan.
      const cancelled = Promise.withResolvers();
      let deadline;
      let waitingForReady = false;
      const isCurrent = () => client === active && current === generation;
      function cancel() {
        clearTimeout(deadline);
        cancelled.resolve();
        if (cancelStartup === cancel) cancelStartup = undefined;
      }
      cancelStartup = cancel;
      function watchStartup(phase) {
        clearTimeout(deadline);
        deadline = setTimeout(() => {
          if (!isCurrent() || online) return;
          record('startup_timeout', { stage: phase }, 'warn');
          active.emit('disconnected', 'startup timeout');
        }, 120_000);
        deadline.unref();
      }

      active.on('qr', qr => {
        if (!isCurrent() || online) return;
        clearTimeout(deadline);
        waitingForReady = false;
        if (recentEvents.at(-1)?.phase !== 'pairing') record('pairing');
        onStatus({ state: 'pairing', qr });
      });
      active.on('authenticated', () => {
        if (!isCurrent() || online) return;
        if (waitingForReady) return;
        waitingForReady = true;
        record('authenticated');
        watchStartup('waiting_for_ready');
        onStatus({ state: 'connecting', warning: 'Authenticated. Waiting for WhatsApp to finish loading.' });
      });
      active.on('change_state', state => {
        if (!isCurrent()) return;
        const known = ['CONNECTED', 'OPENING', 'PAIRING', 'CONFLICT', 'TIMEOUT', 'UNPAIRED',
          'UNPAIRED_IDLE', 'PROXYBLOCK', 'DEPRECATED_VERSION', 'UNLAUNCHED'];
        record('web_state', { state: known.includes(state) ? state : 'unknown' });
      });
      active.on('auth_failure', () => {
        if (client !== active || current !== generation) return;
        record('auth_failure', {}, 'warn');
        void reconnect({ reauthenticate: true, previousClient: active }).catch(error => {
          logFailure(logger, 'whatsapp.reconnect_after_auth_failure', error, { account: slug });
          if (current === generation) onStatus({ state: 'failed', error: publicErrorMessage(error) });
        });
      });
      active.on('ready', () => {
        if (client !== active || current !== generation) return;
        cancel();
        record('ready', { retries: attempts });
        attempts = 0;
        online = true;
        onStatus({ state: 'connected' });
        void track(syncSnapshot(active, current).then(() => { snapshotAttempts = 0 })
          .catch(error => scheduleSnapshotRetry(active, current, error)), 'whatsapp.snapshot', 'warn');
      });
      active.on('message_create', message => {
        if (client !== active || current !== generation) return;
        void track(emitMessage(message, current), 'whatsapp.message_event');
      });
      active.on('incoming_call', call => {
        if (client !== active || current !== generation || !call?.peerJid || call.isGroup) return;
        const peerId = normalizeId(call.peerJid);
        const timestamp = unixMillis(call.timestamp) ?? Date.now();
        const message = {
          id: `call-${String(call.id ?? timestamp)}`,
          chatId: peerId,
          senderId: call.outgoing ? normalizeId(active.info?.wid) : peerId,
          timestamp,
          fromMe: Boolean(call.outgoing),
          text: '',
          mediaType: 'call_log',
        };
        void track(persist('whatsapp.call_persist', () => onMessages([message])), 'whatsapp.call_event');
      });
      active.on('contact_changed', (_message, _oldId, newId) => {
        if (client !== active || current !== generation || !newId) return;
        void track(active.getContactById(newId).then(emitContact), 'whatsapp.contact_changed', 'warn');
      });
      active.on('disconnected', reason => {
        if (client !== active || current !== generation) return;
        cancel();
        const known = ['LOGOUT', 'NETWORK', 'CONFLICT', 'TIMEOUT', 'UNPAIRED', 'UNPAIRED_IDLE',
          'navigation failed', 'startup timeout', 'page crash', 'browser exit'];
        const reasonCode = known.includes(reason) ? reason : 'unknown';
        record('disconnected', { reason: reasonCode }, 'warn');
        clearTimeout(snapshotRetryTimer);
        snapshotRetryTimer = undefined;
        snapshotAttempts = 0;
        client = undefined;
        online = false;
        if (reason === 'LOGOUT') {
          logger.warn('WhatsApp Web session was logged out; requesting a new pairing QR');
          void reconnect({ reauthenticate: true, previousClient: active }).catch(error => {
            logFailure(logger, 'whatsapp.reconnect_after_logout', error, { account: slug });
          });
        } else {
          onStatus({ state: 'disconnected', warning: 'Closing the previous WhatsApp session before retrying.' });
          // A retry must not join the failed initialize() while it is still settling.
          void track(Promise.all([releaseBrowser(active), pendingStart]).then(() => scheduleReconnect(current)),
            'whatsapp.reconnect_after_disconnect');
        }
      });

      watchStartup('initializing');
      await Promise.race([active.initialize(), cancelled.promise]);
    } catch (error) {
      if (current === generation) {
        // A disconnect during initialize already owns cleanup and recovery.
        if (active && client !== active) return;
        cancelStartup?.();
        client = undefined;
        online = false;
        await releaseBrowser(active);
        if (current !== generation) return;
        const facts = connectionErrorFacts(error)
        record('startup_failed', { retryable: facts.retryable }, 'warn');
        logFailure(logger, 'whatsapp.startup', error, { account: slug })
        onStatus({ state: facts.retryable ? 'disconnected' : 'failed',
          error: publicErrorMessage(error, 'WhatsApp could not start. Check app logs.') });
        if (facts.retryable) scheduleReconnect(current, error);
      }
    }
  }

  function beginConnect() {
    if (pendingStart) return pendingStart;
    pendingStart = connect(generation).finally(() => { pendingStart = undefined; });
    return pendingStart;
  }

  async function stop() {
    if (pendingStop) return pendingStop;
    cancelStartup?.();
    generation += 1;
    clearTimeout(retry);
    retry = undefined;
    clearTimeout(snapshotRetryTimer);
    snapshotRetryTimer = undefined;
    online = false;
    const active = client;
    client = undefined;
    pendingStop = (async () => {
      const pendingResults = await Promise.allSettled([pendingReconnect, pendingStart].filter(Boolean))
      const pendingErrors = pendingResults.filter(result => result.status === 'rejected').map(result => result.reason)
      let destroyError
      try { await active?.destroy() } catch (error) {
        destroyError = error;
        logFailure(logger, 'whatsapp.browser_shutdown', error, { account: slug }, 'warn');
      }
      await Promise.allSettled([...tasks]);
      const errors = [...pendingErrors, ...(destroyError ? [destroyError] : [])]
      if (errors.length === 1) throw errors[0]
      if (errors.length > 1) throw new AggregateError(errors, 'WhatsApp shutdown had multiple failures')
    })().finally(() => { pendingStop = undefined; });
    return pendingStop;
  }

  return {
    async start() {
      if (pendingStop) await pendingStop;
      if (client || retry) return;
      await beginConnect();
    },
    reconnect,
    stop,
    connectionEvents: () => recentEvents.map(event => ({ ...event })),
    async chatDetails(chatId, requestId) {
      const active = connectedClient();
      const id = webId(chatId);
      if (chatId.endsWith('@g.us')) {
        const target = await active.getChatById(id);
        if (!target?.isGroup) throw new Error('Group unavailable');
        return {
          name: target.name ?? null,
          description: target.description ?? null,
          members: [...new Set((target.participants ?? []).map(member => authorId(member?.id ?? member)).filter(isPerson))],
        };
      }

      // A saved contact need not have a chat, and the chat may only exist under a LID.
      const context = { account: slug, requestId };
      let contact;
      try {
        contact = await active.getContactById(id);
      } catch (error) {
        logFailure(logger, 'whatsapp.contact_by_id', error, context, 'warn');
      }
      if (!contact) {
        const chat = await active.getChatById(id);
        contact = await chat?.getContact?.();
      }
      if (!contact) throw new Error('Live contact unavailable');
      if (unsupportedAbout.has(active)) return { about: null, aboutUnavailable: true };
      try {
        const about = await contact.getAbout();
        return { about: typeof about === 'string' && about ? about : null };
      } catch (error) {
        // Some WhatsApp Web builds removed the getStatus method used by getAbout().
        // Avoid repeating a known unsupported call until the browser is replaced.
        if (/getStatus is not a function/.test(error?.message ?? '')) unsupportedAbout.add(active);
        logFailure(logger, 'whatsapp.contact_about', error, context, 'warn');
        return { about: null, aboutUnavailable: true };
      }
    },
    async refreshSnapshot() {
      if (forcedSnapshot) return forcedSnapshot
      const active = connectedClient();
      clearTimeout(snapshotRetryTimer)
      snapshotRetryTimer = undefined
      const current = generation
      forcedSnapshot = (async () => {
        try {
          const result = await syncSnapshot(active, current, true)
          snapshotAttempts = 0
          onStatus({ state: 'connected' })
          return result
        } catch (error) {
          scheduleSnapshotRetry(active, current, error)
          throw error
        }
      })().finally(() => { forcedSnapshot = undefined })
      return forcedSnapshot
    },
    async downloadAttachment({ chatId, id, webId: serializedId, fromMe, senderId }) {
      const active = connectedClient()
      // Older rows predate storage of the full WhatsApp key, including group participant.
      const keys = serializedId ? [serializedId] : messageKeys({ chatId, id, fromMe, senderId })
      for (const key of keys) {
        const message = await active.getMessageById(key)
        if (active !== connectedClient()) throw new Error('Session changed')
        if (!message) continue
        if (messageChatId(message) !== chatId || message.id?.id !== id ||
            Boolean(message.fromMe) !== Boolean(fromMe) || !message.hasMedia ||
            message.isEphemeral || message.isViewOnce || message._data?.isViewOnce ||
            message._data?.isEphemeral) return null
        const media = await message.downloadMedia()
        if (active !== connectedClient()) throw new Error('Session changed')
        return media
      }
      return null
    },
    async sendMessage(chatId, { text, media, replySource, replyAddresses = [chatId], mentions = [], authorized = () => true }) {
      const active = connectedClient();
      let target = webId(chatId);
      let quotedMessageId;
      if (replySource) {
        for (const key of lookupKeys(replySource, replyAddresses)) {
          let quoted;
          try { quoted = await active.getMessageById(key); } catch { continue; }
          const remote = messageChatId(quoted);
          if (!replyAddresses.includes(remote) || quoted?.id?.id !== replySource.id ||
              (replySource.fromMe != null && Boolean(quoted.fromMe) !== Boolean(replySource.fromMe)) ||
              (chatId.endsWith('@g.us') && replySource.senderId && quoted.author &&
                authorId(quoted.author) !== authorId(replySource.senderId)) ||
              !quoted.id._serialized) continue;
          quotedMessageId = quoted.id._serialized;
          target = webId(remote);
          break;
        }
        if (!quotedMessageId) {
          const error = new Error('Reply target was not found in the requested chat.');
          error.publicMessage = 'Nothing was sent. The synced reply target is unavailable in WhatsApp.';
          throw error;
        }
      }
      const content = media
        ? new library.MessageMedia(media.mimeType, Buffer.from(media.data).toString('base64'))
        : text;
      const options = {
        ...(media && text ? { caption: text } : {}),
        ...(quotedMessageId ? { quotedMessageId, ignoreQuoteErrors: false } : {}),
        ...(mentions.length ? { mentions: mentions.map(webId) } : {}),
        ...(media?.type === 'ptt' ? { sendAudioAsVoice: true } : {}),
        ...(media?.type === 'document' ? { sendMediaAsDocument: true, filename: media.filename } : {}),
        ...(media?.type === 'sticker' ? { sendMediaAsSticker: true } : {}),
      };
      if (active !== connectedClient() || !authorized()) {
        const error = new Error('Session or chat permission changed before sending.');
        error.publicMessage = 'Nothing was sent. The session or chat permission changed.';
        throw error;
      }
      const sent = await active.sendMessage(target, content, Object.keys(options).length ? options : undefined);
      const id = sent?.id?.id ?? sent?.id?._serialized;
      if (!id) throw new Error('WhatsApp did not confirm the send.');
      return { id };
    },
    async sendPoll(chatId, { question, options, allowMultipleAnswers }) {
      const active = connectedClient();
      const poll = new library.Poll(question, options, { allowMultipleAnswers });
      const sent = await active.sendMessage(webId(chatId), poll);
      const id = sent?.id?.id ?? sent?.id?._serialized;
      if (!id) throw new Error('WhatsApp did not confirm the poll send.');
      return { id };
    },
    async sendEvent(chatId, { name, startTime, description, location, endTime }) {
      const active = connectedClient();
      const event = new library.ScheduledEvent(name, new Date(startTime), {
        description,
        location,
        endTime: endTime ? new Date(endTime) : undefined,
        callType: 'none',
      });
      const sent = await active.sendMessage(webId(chatId), event);
      const id = sent?.id?.id ?? sent?.id?._serialized;
      if (!id) throw new Error('WhatsApp did not confirm the event send.');
      return { id };
    },
    async respondToEvent(chatId, messageId, response) {
      const active = connectedClient();
      const message = await findMessageInChat(active, chatId, messageId)
      if (!message || message.type !== 'scheduled_event_creation') {
        throw new Error('Event message was not found in the requested chat.');
      }
      const confirmed = await active.sendResponseToScheduledEvent(response, message.id._serialized);
      if (!confirmed) throw new Error('WhatsApp did not confirm the event response.');
      return { id: messageId, response };
    },
    async votePoll(chatId, messageId, selectedOptions) {
      const active = connectedClient();
      const message = await findMessageInChat(active, chatId, messageId)
      if (!message || message.type !== 'poll_creation') {
        throw new Error('Poll message was not found in the requested chat.');
      }
      await message.vote(selectedOptions);
      return { id: messageId };
    },
    async getPollVotes(chatId, messageId) {
      const active = connectedClient();
      const message = await findMessageInChat(active, chatId, messageId)
      if (!message || message.type !== 'poll_creation') {
        throw new Error('Poll message was not found in the requested chat.');
      }
      return message.getPollVotes();
    },
    async reactToMessage(source, emoji, addresses, authorized, requestId) {
      const active = connectedClient()
      let attempts = 0
      let lookupErrors = 0
      let lastFailure
      let mismatches = 0
      const report = outcome => logEvent(logger, 'reaction_lookup', {
        request_id: requestId, outcome, attempts, lookup_errors: lookupErrors, mismatches,
        saved_key: Boolean(source.webId), alternate_addresses: addresses.length > 1,
        ...(lastFailure ? { last_failure: lastFailure } : {}),
      }, outcome === 'resolved' ? 'info' : 'warn')

      for (const key of lookupKeys(source, addresses)) {
        attempts++
        let message
        try {
          message = await active.getMessageById(key)
        } catch (error) {
          lastFailure = classifyError(error).retryable ? 'transient' : 'provider_error'
          lookupErrors++
          continue
        }
        if (!message) continue
        if (!addresses.includes(messageChatId(message)) || message.id?.id !== source.id ||
            (source.fromMe != null && Boolean(message.fromMe) !== Boolean(source.fromMe)) ||
            (source.chatId.endsWith('@g.us') && source.senderId && message.author &&
              authorId(message.author) !== source.senderId)) {
          mismatches++
          continue
        }
        if (active !== connectedClient() || !authorized()) {
          report('authorization_changed')
          throw new Error('Session or chat permission changed before reacting.')
        }
        report('resolved')
        // A failed write may have reached WhatsApp. Never retry it with a second key.
        try {
          await message.react(emoji)
        } catch (cause) {
          const error = new Error('WhatsApp did not confirm the reaction.', { cause })
          error.publicMessage = 'Check the reaction in WhatsApp before retrying. The update could not be confirmed.'
          throw error
        }
        return { id: source.id }
      }
      report(mismatches ? 'target_mismatch' : lookupErrors ? 'lookup_failed' : 'not_found')
      const error = new Error('Unable to resolve the reaction target.')
      error.publicMessage = 'WhatsApp could not locate the selected message. No reaction was sent.'
      throw error
    },
    async createGroup(subject, participantIds) {
      const active = connectedClient();
      const result = await active.createGroup(subject, participantIds.map(webId));
      if (typeof result === 'string' || !result?.gid) throw new Error('WhatsApp could not create the group.');
      const id = normalizeId(result.gid);
      let group;
      try { group = await active.getChatById(result.gid._serialized); } catch (error) {
        logFailure(logger, 'whatsapp.created_group_lookup', error, { account: slug }, 'warn');
      }
      if (id.endsWith('@g.us')) onChats([{ id, name: group?.name || subject }]);
      const memberIds = new Set((group?.participants ?? []).map(({ id: memberId }) => normalizeId(memberId)));
      const responses = result.participants ?? {};
      return {
        id,
        participants: participantIds.map(participantId => {
          const normalized = normalizeId(participantId);
          const response = responses[webId(participantId)];
          const code = typeof response === 'number' ? response : response?.statusCode ?? response?.code;
          return {
            id: participantId,
            status: memberIds.has(normalized) || code === 200 ? 'added' : 'unconfirmed',
          };
        }),
      };
    },
  };
}
