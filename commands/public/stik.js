import { downloadMediaMessage, prepareWAMessageMedia } from "baileys";
import { randomBytes } from "crypto";
import fs from "fs";
import path from "path";

const STORE_ROOT = path.resolve(process.cwd(), "data", "stik_reacts");
const VALID_SLOTS = new Set(["1", "2", "3", "4", "5"]);
const ownMessageIds = new Set();

const trackOwnId = (id) => {
  if (!id) return;
  ownMessageIds.add(id);
  if (ownMessageIds.size > 2000) {
    const oldest = ownMessageIds.values().next().value;
    ownMessageIds.delete(oldest);
  }
};

const cleanId = (jid = "") =>
  String(jid).split("@")[0].split(":")[0].replace(/[^a-zA-Z0-9_-]/g, "");

const getUserDir = (senderJid, fallbackJid) => {
  const id = cleanId(senderJid) || cleanId(fallbackJid) || "default";
  const dir = path.join(STORE_ROOT, id);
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

const handler = async (sock, msg, from, args, msgInfoObj) => {
  const { senderJid, sendMessageWTyping, extendedMessageOriginal, command } = msgInfoObj;
  const p = process.env.PREFIX || "+";

  if (msg?.key?.fromMe && msg?.key?.id) {
    trackOwnId(msg.key.id);
  }

  const innerMsg = unwrapMessage(msg.message);
  const rawText =
    innerMsg?.extendedTextMessage?.text ||
    innerMsg?.conversation ||
    "";
  const invoked = (command || rawText.trim().slice(1).split(/\s+/)[0] || "").toLowerCase();
  const ctx = extractContextInfo(msg, extendedMessageOriginal);
  const userDir = getUserDir(senderJid, from);

  // Triggered by +1, +2, +3, +4, +5 -> react to any quoted message/sticker/media with saved sticker
  if (VALID_SLOTS.has(invoked)) {
    if (!ctx?.stanzaId) {
      return sendMessageWTyping(
        from,
        { text: `❌ Reply to any message with *${p}${invoked}* to react with sticker slot ${invoked}.` },
        { quoted: msg }
      );
    }

    const webpPath = path.join(userDir, `slot_${invoked}.webp`);
    const metaPath = path.join(userDir, `slot_${invoked}.json`);

    if (!fs.existsSync(webpPath)) {
      return sendMessageWTyping(
        from,
        { text: `❌ Slot *${invoked}* is empty. Reply to a sticker with *${p}stik ${invoked}* first.` },
        { quoted: msg }
      );
    }

    try {
      const webpBuffer = fs.readFileSync(webpPath);
      const meta = fs.existsSync(metaPath)
        ? JSON.parse(fs.readFileSync(metaPath, "utf8"))
        : {};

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

      const sent = await sock.relayMessage(
        targetChat,
        {
          messageContextInfo: {
            messageSecret: randomBytes(32),
            messageAssociation: {
              associationType: 11, // STICKER_ANNOTATION
              parentMessageKey,
            },
          },
          stickerMessage,
        },
        {}
      );
      if (typeof sent === "string") trackOwnId(sent);
    } catch (err) {
      console.error("[STIK REACT ERR]", err);
      return sendMessageWTyping(
        from,
        { text: "❌ Failed to send sticker reaction." },
        { quoted: msg }
      );
    }
    return;
  }

  // Triggered by +stik
  const sub = (args[0] || "").toLowerCase();

  // +stik (no args) or +stik list -> show saved slots
  if (!sub || sub === "list") {
    const lines = ["1", "2", "3", "4", "5"].map((n) => {
      const exists = fs.existsSync(path.join(userDir, `slot_${n}.webp`));
      return `• Slot *${n}*: ${exists ? "✅ Saved" : "— Empty"}`;
    });
    return sendMessageWTyping(
      from,
      {
        text: `*Your Reaction Stickers*\n${lines.join("\n")}\n\n*Save / Override:* Reply to a sticker with *${p}stik [1-5]*\n*React:* Reply to anything with *${p}1*–*${p}5*`,
      },
      { quoted: msg }
    );
  }

  // +stik [1-5] -> save or override quoted sticker in slot
  if (!VALID_SLOTS.has(sub)) {
    return sendMessageWTyping(
      from,
      { text: `❌ Pick a slot from 1 to 5. Example: reply to a sticker with *${p}stik 1*` },
      { quoted: msg }
    );
  }

  const quoted = unwrapMessage(ctx?.quotedMessage);
  const quotedSticker = quoted?.stickerMessage;

  if (!quotedSticker) {
    return sendMessageWTyping(
      from,
      { text: `❌ Reply to a *sticker* with *${p}stik ${sub}* to save it.` },
      { quoted: msg }
    );
  }

  try {
    const fakeMsg = {
      key: {
        remoteJid: ctx.remoteJid || from,
        id: ctx.stanzaId,
        participant: ctx.participant,
      },
      message: { stickerMessage: quotedSticker },
    };

    const buffer = await downloadMediaMessage(fakeMsg, "buffer", {});
    if (!buffer || buffer.length === 0) {
      return sendMessageWTyping(
        from,
        { text: "❌ Couldn't download that sticker. Try again." },
        { quoted: msg }
      );
    }

    const webpPath = path.join(userDir, `slot_${sub}.webp`);
    const metaPath = path.join(userDir, `slot_${sub}.json`);
    const hadExisting = fs.existsSync(webpPath) || fs.existsSync(metaPath);

    // Delete old sticker files before writing the new one
    if (fs.existsSync(webpPath)) fs.unlinkSync(webpPath);
    if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath);

    const isAnimated =
      Boolean(quotedSticker.isAnimated) || buffer.includes(Buffer.from("ANIM"));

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

    return sendMessageWTyping(
      from,
      {
        text: hadExisting
          ? `✅ Replaced old sticker in slot *${sub}*! Reply to anything with *${p}${sub}* to react with it.`
          : `✅ Saved to slot *${sub}*! Reply to anything with *${p}${sub}* to react with it.`,
      },
      { quoted: msg }
    );
  } catch (err) {
    console.error("[STIK SAVE ERR]", err);
    return sendMessageWTyping(
      from,
      { text: "❌ Failed to save sticker. Make sure it's a valid sticker reply." },
      { quoted: msg }
    );
  }
};

export default () => ({
  cmd: ["stik", "1", "2", "3", "4", "5"],
  desc: "Save/override up to 5 stickers (+stik 1-5) and react to anything with them (+1 to +5).",
  usage: "stik [1-5 | list] | 1 | 2 | 3 | 4 | 5",
  handler,
});
