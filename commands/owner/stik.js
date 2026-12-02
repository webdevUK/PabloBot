import { downloadMediaMessage, prepareWAMessageMedia } from "baileys";
import { randomBytes } from "crypto";
import fs from "fs";
import path from "path";

const STORE_ROOT = path.resolve(process.cwd(), "data", "stik_reacts");
const VALID_SLOTS = new Set(["1", "2", "3", "4", "5"]);
const mediaCache = new Map();
const ownMessageIds = new Set();

const trackOwnId = (id) => {
  if (!id) return;
  ownMessageIds.add(id);
  if (ownMessageIds.size > 2000) {
    ownMessageIds.delete(ownMessageIds.values().next().value);
  }
};

const normUser = (jid = "") => {
  const digits = String(jid).split("@")[0].split(":")[0].replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : digits || "default";
};

const cleanId = (jid = "") =>
  String(jid).split("@")[0].split(":")[0].replace(/[^a-zA-Z0-9_-]/g, "");

const getUserDir = (userId) => {
  const dir = path.join(STORE_ROOT, userId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

const unwrapMessage = (m) => {
  if (!m) return null;
  if (m.deviceSentMessage?.message) return unwrapMessage(m.deviceSentMessage.message);
  if (m.ephemeralMessage?.message) return unwrapMessage(m.ephemeralMessage.message);
  if (m.viewOnceMessage?.message) return unwrapMessage(m.viewOnceMessage.message);
  if (m.viewOnceMessageV2?.message) return unwrapMessage(m.viewOnceMessageV2.message);
  if (m.viewOnceMessageV2Extension?.message) return unwrapMessage(m.viewOnceMessageV2Extension.message);
  if (m.documentWithCaptionMessage?.message) return unwrapMessage(m.documentWithCaptionMessage.message);
  if (m.editedMessage?.message) return unwrapMessage(m.editedMessage.message);
  if (m.associatedChildMessage?.message) return unwrapMessage(m.associatedChildMessage.message);
  if (m.lottieStickerMessage?.message) return unwrapMessage(m.lottieStickerMessage.message);
  return m;
};

const extractContextInfo = (rawMsg, extendedMessageOriginal) => {
  if (extendedMessageOriginal?.stanzaId) return extendedMessageOriginal;
  const inner = unwrapMessage(rawMsg?.message);
  if (!inner || typeof inner !== "object") return extendedMessageOriginal || null;
  for (const val of Object.values(inner)) {
    if (val && typeof val === "object" && val.contextInfo?.stanzaId) {
      return val.contextInfo;
    }
  }
  return extendedMessageOriginal || inner?.extendedTextMessage?.contextInfo || null;
};

const getUploadedSticker = async (sock, userId, slot, webpPath, metaPath) => {
  const key = `${userId}:${slot}`;
  const cached = mediaCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.stickerMessage;
  }

  const webpBuffer = fs.readFileSync(webpPath);
  const meta = fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, "utf8")) : {};
  const uploaded = await prepareWAMessageMedia(
    { sticker: webpBuffer },
    { upload: sock.waUploadToServer }
  );

  const stickerMessage = {
    ...uploaded.stickerMessage,
    mimetype: meta.mimetype || "image/webp",
    isAnimated: Boolean(meta.isAnimated),
    width: meta.width || 512,
    height: meta.height || 512,
  };

  mediaCache.set(key, {
    stickerMessage,
    expiresAt: Date.now() + 12 * 60 * 60 * 1000,
  });
  return stickerMessage;
};

const handler = async (sock, msg, from, args, msgInfoObj) => {
  const { senderJid, extendedMessageOriginal, command } = msgInfoObj;

  if (msg?.key?.fromMe && msg?.key?.id) {
    trackOwnId(msg.key.id);
  }

  const innerMsg = unwrapMessage(msg.message);
  const rawText = innerMsg?.extendedTextMessage?.text || innerMsg?.conversation || "";
  const invoked = (command || rawText.trim().slice(1).split(/\s+/)[0] || "").toLowerCase();
  const ctx = extractContextInfo(msg, extendedMessageOriginal);

  const userId = msg?.key?.fromMe
    ? normUser(process.env.MY_NUMBER || sock.user?.id || senderJid)
    : normUser(msg?.key?.participantAlt || msg?.key?.remoteJidAlt || senderJid);
  const userDir = getUserDir(userId);

  if (VALID_SLOTS.has(invoked)) {
    if (!ctx?.stanzaId) return;

    const webpPath = path.join(userDir, `slot_${invoked}.webp`);
    const metaPath = path.join(userDir, `slot_${invoked}.json`);
    if (!fs.existsSync(webpPath)) return;

    try {
      const stickerMessage = await getUploadedSticker(sock, userId, invoked, webpPath, metaPath);

      const botIds = new Set(
        [
          cleanId(sock.user?.id),
          cleanId(sock.user?.lid),
          cleanId(sock.authState?.creds?.me?.id),
          cleanId(sock.authState?.creds?.me?.lid),
        ].filter(Boolean)
      );

      const targetChat = ctx.remoteJid || from;
      const isGroup = targetChat.endsWith("@g.us");
      const isQuotedFromMe = ctx.participant
        ? botIds.has(cleanId(ctx.participant)) || ownMessageIds.has(ctx.stanzaId)
        : botIds.has(cleanId(targetChat)) || ownMessageIds.has(ctx.stanzaId);

      const parentMessageKey = {
        remoteJid: targetChat,
        id: ctx.stanzaId,
        fromMe: isQuotedFromMe,
        ...(isGroup && ctx.participant ? { participant: ctx.participant } : {}),
      };

      const quotedInner = unwrapMessage(ctx?.quotedMessage);
      const isQuotedSticker = Boolean(quotedInner?.stickerMessage);

      // WhatsApp's UI doesn't render sticker-reaction overlays on top of stickers,
      // so send a quoted sticker reply instead when targeting a sticker message.
      if (isQuotedSticker) {
        const sent = await sock.relayMessage(
          targetChat,
          {
            stickerMessage: {
              ...stickerMessage,
              contextInfo: {
                stanzaId: ctx.stanzaId,
                participant: isGroup ? ctx.participant : undefined,
                quotedMessage: ctx.quotedMessage,
              },
            },
          },
          {}
        );
        if (typeof sent === "string") trackOwnId(sent);
      } else {
        const sent = await sock.relayMessage(
          targetChat,
          {
            messageContextInfo: {
              messageSecret: randomBytes(32),
              messageAssociation: {
                associationType: 11,
                parentMessageKey,
              },
            },
            stickerMessage,
          },
          {}
        );
        if (typeof sent === "string") trackOwnId(sent);
      }
    } catch (err) {
      mediaCache.delete(`${userId}:${invoked}`);
      console.error("[STIK REACT ERR]", err);
    }
    return;
  }

  const slot = (args[0] || "").trim();
  if (!VALID_SLOTS.has(slot)) return;

  const quoted = unwrapMessage(ctx?.quotedMessage);
  const quotedSticker = quoted?.stickerMessage;
  if (!quotedSticker || !ctx?.stanzaId) return;

  try {
    const buffer = await downloadMediaMessage(
      {
        key: {
          remoteJid: ctx.remoteJid || from,
          id: ctx.stanzaId,
          participant: ctx.participant,
        },
        message: { stickerMessage: quotedSticker },
      },
      "buffer",
      {}
    );
    if (!buffer || buffer.length === 0) return;

    const webpPath = path.join(userDir, `slot_${slot}.webp`);
    const metaPath = path.join(userDir, `slot_${slot}.json`);

    if (fs.existsSync(webpPath)) fs.unlinkSync(webpPath);
    if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath);
    mediaCache.delete(`${userId}:${slot}`);

    const isAnimated = Boolean(quotedSticker.isAnimated) || buffer.includes(Buffer.from("ANIM"));

    fs.writeFileSync(webpPath, buffer);
    fs.writeFileSync(
      metaPath,
      JSON.stringify({
        isAnimated,
        width: quotedSticker.width || 512,
        height: quotedSticker.height || 512,
        mimetype: quotedSticker.mimetype || "image/webp",
      })
    );

    getUploadedSticker(sock, userId, slot, webpPath, metaPath).catch(() => {});
  } catch (err) {
    console.error("[STIK SAVE ERR]", err);
  }
};

export default () => ({
  cmd: ["stik", "1", "2", "3", "4", "5"],
  desc: "Save up to 5 reaction stickers (+stik 1-5) and react to any message with +1 to +5.",
  usage: "stik <1-5> (reply to a sticker) | 1..5 (reply to any message)",
  handler,
});
