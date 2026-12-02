import { downloadMediaMessage, prepareWAMessageMedia } from "baileys";
import { randomBytes } from "crypto";
import fs from "fs";
import path from "path";

const STORE_ROOT = path.resolve(process.cwd(), "data", "stik_reacts");
const VALID_SLOTS = new Set(["1", "2", "3", "4", "5"]);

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
  if (m.ephemeralMessage?.message) return unwrapMessage(m.ephemeralMessage.message);
  if (m.viewOnceMessage?.message) return unwrapMessage(m.viewOnceMessage.message);
  if (m.viewOnceMessageV2?.message) return unwrapMessage(m.viewOnceMessageV2.message);
  if (m.viewOnceMessageV2Extension?.message) return unwrapMessage(m.viewOnceMessageV2Extension.message);
  return m;
};

const handler = async (sock, msg, from, args, msgInfoObj) => {
  const { senderJid, sendMessageWTyping, extendedMessageOriginal, command } = msgInfoObj;
  const p = process.env.PREFIX || "+";

  const rawText =
    msg.message?.extendedTextMessage?.text ||
    msg.message?.conversation ||
    "";
  const invoked = (command || rawText.trim().slice(1).split(/\s+/)[0] || "").toLowerCase();
  const ctx = extendedMessageOriginal || msg.message?.extendedTextMessage?.contextInfo;
  const userDir = getUserDir(senderJid, from);

  // Triggered by +1, +2, +3, +4, +5 -> react to quoted message with saved sticker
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

      const botIds = new Set([cleanId(sock.user?.id), cleanId(sock.user?.lid)].filter(Boolean));
      const isGroup = from.endsWith("@g.us");
      const isQuotedFromMe = ctx.participant
        ? botIds.has(cleanId(ctx.participant))
        : botIds.has(cleanId(from));

      const parentMessageKey = {
        remoteJid: from,
        id: ctx.stanzaId,
        fromMe: isQuotedFromMe,
        ...(isGroup && ctx.participant ? { participant: ctx.participant } : {}),
      };

      await sock.relayMessage(
        from,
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
        text: `*Your Reaction Stickers*\n${lines.join("\n")}\n\n*Save:* Reply to a sticker with *${p}stik [1-5]*\n*React:* Reply to a message with *${p}1*–*${p}5*\n*Clear:* *${p}stik del [1-5]*`,
      },
      { quoted: msg }
    );
  }

  // +stik del [1-5]
  if (sub === "del" || sub === "delete" || sub === "clear") {
    const slot = args[1];
    if (!VALID_SLOTS.has(slot)) {
      return sendMessageWTyping(
        from,
        { text: `❌ Usage: *${p}stik del [1-5]*` },
        { quoted: msg }
      );
    }
    const webpPath = path.join(userDir, `slot_${slot}.webp`);
    const metaPath = path.join(userDir, `slot_${slot}.json`);
    if (fs.existsSync(webpPath)) fs.unlinkSync(webpPath);
    if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath);
    return sendMessageWTyping(
      from,
      { text: `🗑️ Cleared sticker slot *${slot}*.` },
      { quoted: msg }
    );
  }

  // +stik [1-5] -> save quoted sticker to slot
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
        remoteJid: from,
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

    const isAnimated =
      Boolean(quotedSticker.isAnimated) || buffer.includes(Buffer.from("ANIM"));

    fs.writeFileSync(path.join(userDir, `slot_${sub}.webp`), buffer);
    fs.writeFileSync(
      path.join(userDir, `slot_${sub}.json`),
      JSON.stringify({
        isAnimated,
        width: quotedSticker.width || 512,
        height: quotedSticker.height || 512,
        mimetype: quotedSticker.mimetype || "image/webp",
      })
    );

    return sendMessageWTyping(
      from,
      { text: `✅ Saved to slot *${sub}*! Reply to any message with *${p}${sub}* to react with it.` },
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
  desc: "Save up to 5 stickers (+stik 1-5) and react to any message with them (+1 to +5).",
  usage: "stik [1-5 | list | del 1-5] | 1 | 2 | 3 | 4 | 5",
  handler,
});
