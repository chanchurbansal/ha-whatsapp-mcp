import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { openWhatsAppAuth } from './whatsapp-auth.mjs';

// Protocol traces can contain QR secrets, message bodies, and phone numbers.
const protocolLogger = {
  level: 'silent',
  child: () => protocolLogger,
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
  fatal() {},
};

const mediaTypes = ['image', 'video', 'audio', 'document', 'sticker'];

function describeContent(message) {
  if (!message) return null;
  if (message.documentWithCaptionMessage) {
    return describeContent(message.documentWithCaptionMessage.message);
  }
  if (message.ephemeralMessage || message.viewOnceMessage || message.viewOnceMessageV2
    || message.viewOnceMessageV2Extension || message.extendedTextMessage?.contextInfo?.expiration) {
    return null;
  }
  const text = message.conversation ?? message.extendedTextMessage?.text;
  if (typeof text === 'string') return { text };
  for (const type of mediaTypes) {
    const media = message[type + 'Message'];
    if (media && !media.viewOnce && !media.contextInfo?.expiration) {
      return { text: media.caption ?? '', mediaType: type };
    }
  }
  return null;
}

export function createWhatsAppAdapter({
  sessionDir, onStatus, onChats, onContacts, onMessages, onAliases, logger = console,
  loadLibrary = () => import('baileys'),
}) {
  let library;
  let auth;
  let socket;
  let pendingStart;
  let pendingStop;
  let retry;
  let generation = 0;
  let attempts = 0;
  let online = false;
  let requiresRelink = false;

  async function stop() {
    if (pendingStop) return pendingStop;
    generation += 1;
    clearTimeout(retry);
    retry = undefined;
    online = false;
    const active = socket;
    socket = undefined;
    pendingStop = (async () => {
      try {
        await pendingStart;
        await active?.end(undefined);
      } finally {
        auth?.close();
        auth = undefined;
      }
    })().finally(() => { pendingStop = undefined; });
    return pendingStop;
  }

  function jid(value) {
    if (typeof value !== 'string') return '';
    return library.jidNormalizedUser(value).replace(/@hosted$/, '@s.whatsapp.net')
      .replace(/@hosted\.lid$/, '@lid');
  }

  function person(id) {
    return /@(?:lid|s\.whatsapp\.net)$/.test(id);
  }

  function chat(id) {
    return person(id) || id.endsWith('@g.us');
  }

  function emitAliases(pairs) {
    const mappings = [];
    for (const [first, second] of pairs) {
      const left = jid(first);
      const right = jid(second);
      if (left.endsWith('@lid') && right.endsWith('@s.whatsapp.net')) {
        mappings.push({ lid: left, pn: right });
      } else if (right.endsWith('@lid') && left.endsWith('@s.whatsapp.net')) {
        mappings.push({ lid: right, pn: left });
      }
    }
    if (mappings.length) onAliases(mappings);
  }

  function emitContacts(contacts) {
    emitAliases(contacts.flatMap(({ id, lid, phoneNumber }) => [[id, phoneNumber], [id, lid]]));
    const normalized = contacts.flatMap(({ id, name, verifiedName, notify }) => {
      const contactId = jid(id);
      return person(contactId) ? [{ id: contactId, name: notify || verifiedName, savedName: name }] : [];
    });
    if (normalized.length) onContacts(normalized);
  }

  function emitChats(chats) {
    const normalized = chats.flatMap(({ id, name, subject, displayName, conversationTimestamp, lastMessageRecvTimestamp }) => {
      const chatId = jid(id);
      if (!chat(chatId)) return [];
      const lastActivity = Number(conversationTimestamp ?? lastMessageRecvTimestamp) * 1000;
      return [{ id: chatId, name: subject || name || displayName,
        ...(Number.isSafeInteger(lastActivity) && lastActivity > 0 ? { lastActivity } : {}) }];
    });
    if (normalized.length) onChats(normalized);
  }

  function emitMessages(messages) {
    const aliases = [];
    const results = [];
    for (const { key, message, messageTimestamp } of messages) {
      if (!key?.id) continue;
      const chatId = jid(key.remoteJid);
      if (!chat(chatId)) continue;
      aliases.push([key.remoteJid, key.remoteJidAlt], [key.participant, key.participantAlt]);
      const content = describeContent(message);
      if (!content) continue;
      const timestamp = Number(messageTimestamp) * 1000;
      if (!Number.isSafeInteger(timestamp) || timestamp <= 0) continue;
      const senderId = jid(key.participant || (key.fromMe ? socket?.user?.id : chatId));
      results.push({ id: key.id, chatId, senderId, timestamp, fromMe: Boolean(key.fromMe), ...content });
    }
    emitAliases(aliases);
    if (results.length) {
      emitChats(results.map(({ chatId }) => ({ id: chatId })));
      onMessages(results);
    }
  }

  async function connect(currentGeneration) {
    onStatus({ state: 'connecting' });
    try {
      library ??= await loadLibrary();
      await mkdir(sessionDir, { recursive: true, mode: 0o700 });
      if (currentGeneration !== generation) return;
      auth ??= openWhatsAppAuth(join(sessionDir, 'credentials.sqlite3'), library);
      const active = library.makeWASocket({
        auth: auth.state,
        // WhatsApp closes the desktop-profile handshake before issuing a pairing QR.
        browser: library.Browsers.ubuntu('Chrome'),
        logger: protocolLogger,
        markOnlineOnConnect: false,
        syncFullHistory: true,
        shouldSyncHistoryMessage: ({ syncType }) => library.PROCESSABLE_HISTORY_TYPES.includes(syncType),
      });
      socket = active;
      const listen = (event, handler) => active.ev.on(event, (value) => {
        if (socket !== active || generation !== currentGeneration) return;
        try {
          handler(value);
        } catch {
          logger.error(`WhatsApp adapter could not process ${event}`);
          onStatus({ state: 'failed' });
          void stop().catch(() => logger.error('WhatsApp adapter shutdown failed'));
        }
      });

      listen('creds.update', (update) => {
        auth.saveCreds(update);
        if (update.me) emitAliases([[update.me.id, update.me.lid], [update.me.lid, update.me.phoneNumber]]);
      });
      listen('lid-mapping.update', ({ lid, pn }) => emitAliases([[lid, pn]]));
      listen('messaging-history.set', ({ chats, contacts, messages, lidPnMappings = [] }) => {
        emitAliases(lidPnMappings.map(({ lid, pn }) => [lid, pn]));
        emitContacts(contacts);
        emitChats(chats);
        emitMessages(messages);
      });
      for (const event of ['chats.upsert', 'chats.update', 'groups.upsert', 'groups.update']) {
        listen(event, emitChats);
      }
      for (const event of ['contacts.upsert', 'contacts.update']) listen(event, emitContacts);
      listen('messages.upsert', ({ messages }) => emitMessages(messages));

      listen('connection.update', ({ connection, qr, lastDisconnect }) => {
        if (qr) onStatus({ state: 'pairing', qr });
        if (connection === 'open') {
          attempts = 0;
          online = true;
          onStatus({ state: 'connected' });
        }
        if (connection !== 'close') return;
        online = false;
        socket = undefined;
        const code = lastDisconnect?.error?.output?.statusCode;
        const reason = library.DisconnectReason;
        if ([reason.loggedOut, reason.forbidden, reason.multideviceMismatch, reason.badSession].includes(code)) {
          requiresRelink = true;
          onStatus({ state: 'logged_out' });
        } else if (code === reason.connectionReplaced) {
          onStatus({ state: 'disconnected' });
        } else {
          onStatus({ state: 'disconnected' });
          const delay = code === reason.restartRequired ? 0 : Math.min(60_000, 1000 * 2 ** Math.min(attempts++, 6));
          retry = setTimeout(() => {
            retry = undefined;
            beginConnect();
          }, delay);
          retry.unref();
        }
      });
    } catch {
      if (currentGeneration === generation) {
        logger.error('WhatsApp adapter connection setup failed');
        onStatus({ state: 'failed' });
      }
    }
  }

  function beginConnect() {
    if (pendingStart) return pendingStart;
    pendingStart = connect(generation).finally(() => { pendingStart = undefined; });
    return pendingStart;
  }

  function connectedSocket() {
    if (!socket || !online) throw new Error('WhatsApp account is disconnected.');
    return socket;
  }

  return {
    async start() {
      if (pendingStop) await pendingStop;
      if (socket || retry || requiresRelink) return;
      await beginConnect();
    },
    stop,
    async chatDetails(chatId) {
      const active = connectedSocket();
      if (chatId.endsWith('@g.us')) {
        const group = await active.groupMetadata(chatId);
        emitAliases(group.participants.map(({ id, lid, phoneNumber }) => [lid ?? id, phoneNumber ?? id]));
        return {
          name: group.subject ?? null,
          description: group.desc ?? null,
          members: group.participants.map(member => jid(member.id)).filter(person),
        };
      }
      const result = await active.fetchStatus(chatId);
      const status = result?.[0]?.status?.status;
      return { about: typeof status === 'string' && status ? status : null };
    },
    async sendMessage(chatId, { text, media }) {
      const active = connectedSocket();
      const content = media
        ? {
          [media.type]: media.data,
          mimetype: media.mimeType,
          jpegThumbnail: null,
          ...(text ? { caption: text } : {}),
        }
        : { text, linkPreview: null };
      const sent = await active.sendMessage(chatId, content);
      if (!sent?.key?.id) throw new Error('WhatsApp did not confirm the send.');
      return { id: sent.key.id };
    },
    async createGroup(subject, participantIds) {
      const active = connectedSocket();
      const group = await active.groupCreate(subject, participantIds);
      emitChats([{ id: group.id, name: group.subject || subject }]);
      // Creation can return candidates that did not join. Check actual membership separately.
      let members = [];
      try {
        const metadata = await active.groupMetadata(group.id);
        members = metadata.participants;
      } catch {
        // The group exists even if its membership cannot be verified.
      }
      const memberIds = new Set(members.flatMap(({ id, lid, phoneNumber }) => [id, lid, phoneNumber].map(jid)));
      return {
        id: group.id,
        participants: participantIds.map((id) => ({ id, status: memberIds.has(jid(id)) ? 'added' : 'unconfirmed' })),
      };
    },
  };
}
