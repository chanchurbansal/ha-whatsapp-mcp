import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

const mediaTypes = new Set(['image', 'video', 'audio', 'document', 'sticker', 'ptt']);

function errorDetails(error) {
  const details = error instanceof Error ? error.stack || `${error.name}: ${error.message}` : String(error);
  return details.slice(0, 6000);
}

function serialized(value) {
  if (typeof value === 'string') return value;
  return value?._serialized ?? value?.id?._serialized ?? '';
}

function normalizeId(value) {
  return serialized(value).replace(/@c\.us$/, '@s.whatsapp.net');
}

function webId(value) {
  return normalizeId(value).replace(/@s\.whatsapp\.net$/, '@c.us');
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
  const senderId = message.author ? normalizeId(message.author)
    : message.fromMe ? selfId : from;
  return {
    id,
    chatId,
    senderId: isPerson(senderId) ? senderId : chatId,
    timestamp,
    fromMe: Boolean(message.fromMe),
    text: typeof message.body === 'string' ? message.body : '',
    ...(type ? { mediaType: type === 'ptt' ? 'audio' : type } : {}),
  };
}

export function createWhatsAppAdapter({
  sessionDir, onStatus, onChats, onContacts, onMessages, onAliases,
  isSnapshotFresh = () => false, markSnapshotSynced = () => {}, logger = console,
  loadLibrary = () => import('whatsapp-web.js'),
}) {
  let library;
  let client;
  let pendingStart;
  let pendingStop;
  let pendingReconnect;
  let retry;
  let generation = 0;
  let attempts = 0;
  let online = false;
  let requiresRelink = false;
  let snapshotQueue = Promise.resolve();
  const contactsById = new Map();
  const authDir = join(sessionDir, 'webjs-auth');

  function reconnect({ reauthenticate = false, previousClient } = {}) {
    if (pendingStop) return Promise.resolve();
    if (pendingReconnect) return pendingReconnect;
    const requestedGeneration = generation;
    const operation = (async () => {
      if (pendingStart) await pendingStart;
      if (pendingStop || requestedGeneration !== generation) return;
      generation += 1;
      const current = generation;
      clearTimeout(retry);
      retry = undefined;
      online = false;
      requiresRelink = false;
      const active = previousClient ?? client;
      client = undefined;
      onStatus({ state: 'connecting' });
      try {
        await active?.destroy();
      } catch {
        logger.warn('WhatsApp Web browser cleanup failed during reconnect');
      }
      if (reauthenticate) await rm(authDir, { recursive: true, force: true });
      if (current === generation) await beginConnect();
    })();
    pendingReconnect = operation.finally(() => { pendingReconnect = undefined; });
    return pendingReconnect;
  }

  function connectedClient() {
    if (!client || !online) throw new Error('WhatsApp account is disconnected.');
    return client;
  }

  function scheduleReconnect(current, reason) {
    if (current !== generation || requiresRelink || retry) return;
    online = false;
    onStatus({ state: 'disconnected' });
    const delay = Math.min(60_000, 1000 * 2 ** Math.min(attempts++, 6));
    logger.warn(`WhatsApp Web disconnected; reconnecting in ${delay}ms (${String(reason || 'unknown')})`);
    retry = setTimeout(() => {
      retry = undefined;
      beginConnect();
    }, delay);
    retry.unref();
  }

  async function emitContact(contact) {
    const value = toContact(contact);
    if (!value) return;
    contactsById.set(value.id, contact);
    onContacts([value]);

    const id = normalizeId(contact.id);
    const number = typeof contact.number === 'string' ? contact.number.replace(/\D/g, '') : '';
    if (id.endsWith('@lid') && number) {
      const phoneId = `${number}@s.whatsapp.net`;
      onAliases([{ lid: id, pn: phoneId }]);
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
        } catch {
          // Keep the chat visible even when WhatsApp Web cannot resolve its contact model.
        }
      }
    }
    const value = toChat(chat, contact?.name || contact?.shortName || contact?.pushname);
    if (value) onChats([value]);
  }

  async function emitMessage(message, current) {
    if (current !== generation) return;
    const selfId = normalizeId(client?.info?.wid);
    const value = toMessage(message, selfId);
    if (!value) return;
    onMessages([value]);
    try {
      const chat = await message.getChat();
      if (current === generation) await emitChat(chat);
    } catch {
      onChats([{ id: value.chatId }]);
    }
    if (message.author) {
      try { await emitContact(await client.getContactById(webId(message.author))); } catch { /* optional metadata */ }
    }
  }

  function syncSnapshot(active, current, force = false) {
    const run = snapshotQueue.catch(() => {}).then(async () => {
      if (current !== generation || client !== active || !online) throw new Error('WhatsApp account is disconnected.')
      const ownerId = normalizeId(active.info?.wid)
      if (!force && isSnapshotFresh(ownerId)) {
        logger.info('WhatsApp Web skipped full chat and contact sync; the account snapshot is less than 24 hours old')
        return { skipped: true, chats: 0, contacts: 0 }
      }
      const [contacts, chats] = await Promise.all([active.getContacts(), active.getChats()]);
      if (current !== generation || client !== active) throw new Error('WhatsApp account disconnected during sync.')
      for (const contact of contacts) await emitContact(contact);
      for (const chat of chats) await emitChat(chat, contactsById.get(normalizeId(chat?.id)));
      markSnapshotSynced(ownerId);
      logger.info(`WhatsApp Web synced ${chats.length} chat(s) and ${contacts.length} contact(s)`);
      return { skipped: false, chats: chats.length, contacts: contacts.length };
    });
    snapshotQueue = run.catch(() => {});
    return run;
  }

  async function connect(current) {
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
      logger.info(`Starting WhatsApp Web with Chromium at ${process.env.PUPPETEER_EXECUTABLE_PATH || 'Puppeteer default path'}`);
      const active = new library.Client({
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

      active.on('qr', qr => {
        if (client === active && current === generation) onStatus({ state: 'pairing', qr });
      });
      active.on('authenticated', () => {
        if (client === active && current === generation) onStatus({ state: 'connecting' });
      });
      active.on('auth_failure', () => {
        if (client !== active || current !== generation) return;
        logger.warn('WhatsApp Web session needs reauthentication; requesting a new pairing QR');
        void reconnect({ reauthenticate: true, previousClient: active }).catch(() => {
          if (current === generation) onStatus({ state: 'failed' });
        });
      });
      active.on('ready', () => {
        if (client !== active || current !== generation) return;
        attempts = 0;
        online = true;
        onStatus({ state: 'connected' });
        void syncSnapshot(active, current).catch(() => {
          logger.error('WhatsApp Web chat and contact sync failed');
        });
      });
      active.on('message_create', message => {
        void emitMessage(message, current).catch(() => logger.error('WhatsApp Web message sync failed'));
      });
      active.on('contact_changed', (_message, _oldId, newId) => {
        if (client !== active || current !== generation || !newId) return;
        void active.getContactById(newId).then(emitContact).catch(() => {});
      });
      active.on('disconnected', reason => {
        if (client !== active || current !== generation) return;
        client = undefined;
        online = false;
        if (reason === 'LOGOUT') {
          logger.warn('WhatsApp Web session was logged out; requesting a new pairing QR');
          void reconnect({ reauthenticate: true, previousClient: active }).catch(() => {
            if (current === generation) onStatus({ state: 'failed' });
          });
        } else {
          onStatus({ state: 'connecting' });
          logger.warn(`WhatsApp Web disconnected (${String(reason || 'unknown')}); requesting a fresh pairing QR`);
          void reconnect({ reauthenticate: true, previousClient: active }).catch(() => {
            if (current === generation) onStatus({ state: 'failed' });
          });
        }
      });

      await active.initialize();
    } catch (error) {
      if (current === generation) {
        client = undefined;
        online = false;
        logger.error(`WhatsApp Web startup failed: ${errorDetails(error)}`);
        onStatus({ state: 'failed' });
        scheduleReconnect(current, 'initialization failed');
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
    generation += 1;
    clearTimeout(retry);
    retry = undefined;
    online = false;
    const active = client;
    client = undefined;
    pendingStop = (async () => {
      await pendingReconnect;
      await pendingStart;
      await active?.destroy();
    })().finally(() => { pendingStop = undefined; });
    return pendingStop;
  }

  return {
    async start() {
      if (pendingStop) await pendingStop;
      if (client || retry || requiresRelink) return;
      await beginConnect();
    },
    reconnect,
    stop,
    async chatDetails(chatId) {
      const active = connectedClient();
      const target = await active.getChatById(webId(chatId));
      if (target?.isGroup) {
        return {
          name: target.name ?? null,
          description: target.description ?? null,
          members: (target.participants ?? []).map(({ id }) => normalizeId(id)).filter(isPerson),
        };
      }
      const contact = await target.getContact();
      const about = await contact.getAbout();
      return { about: typeof about === 'string' && about ? about : null };
    },
    async refreshSnapshot() {
      const active = connectedClient();
      return syncSnapshot(active, generation, true);
    },
    async sendMessage(chatId, { text, media }) {
      const active = connectedClient();
      const target = webId(chatId);
      const content = media
        ? new library.MessageMedia(media.mimeType, Buffer.from(media.data).toString('base64'))
        : text;
      const sent = await active.sendMessage(target, content, media && text ? { caption: text } : undefined);
      const id = sent?.id?.id ?? sent?.id?._serialized;
      if (!id) throw new Error('WhatsApp did not confirm the send.');
      return { id };
    },
    async createGroup(subject, participantIds) {
      const active = connectedClient();
      const result = await active.createGroup(subject, participantIds.map(webId));
      if (typeof result === 'string' || !result?.gid) throw new Error('WhatsApp could not create the group.');
      const id = normalizeId(result.gid);
      let group;
      try { group = await active.getChatById(result.gid._serialized); } catch { /* group may still exist */ }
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
