import __dotenv from "dotenv"; __dotenv.config({ override: true }); // ESM hoists imports: load .env here so this module never sees it half-set
import { extractPhoneNumber, isLID, getPNFromLID } from "./lid.js";

const normId = (v = "") => String(v).split("@")[0].split(":")[0].replace(/\D/g, "");

// MODERATORS: comma-separated phone numbers, "+91 98…" style is normalised to digits.
export const moderatorNumbers = (process.env.MODERATORS?.split(",") ?? [])
  .map((n) => n.replace(/\D/g, ""))
  .filter(Boolean);

const ownerEntries = (process.env.MY_NUMBER ?? "")
  .split(",")
  .map((n) => normId(n))
  .filter(Boolean);

export const isOwnerJid = (jid) => {
  if (!jid) return false;
  return ownerEntries.includes(normId(jid));
};

export const isOwner = async (sock, jid, altJid, msg) => {
  if (isOwnerJid(jid) || isOwnerJid(altJid)) return true;

  // Same-account self-hosted bot: msg.key.fromMe is true and sock.user matches MY_NUMBER
  if (msg?.key?.fromMe && (isOwnerJid(sock?.user?.id) || isOwnerJid(sock?.user?.lid))) {
    return true;
  }

  // Resolve LID -> phone number in groups
  for (const j of [jid, altJid]) {
    if (j && isLID(j)) {
      try {
        const pn = await getPNFromLID(sock, j);
        if (pn && isOwnerJid(pn)) return true;
      } catch {
        /* no mapping known */
      }
    }
  }
  return false;
};

// Moderators are configured by PHONE number, but in LID chats the sender arrives as a LID.
// Try the alternate JID WhatsApp sends along (participantAlt/remoteJidAlt), then the LID->PN mapping.
export const isModeratorJid = async (sock, jid, altJid) => {
  for (const j of [jid, altJid]) {
    if (j && !isLID(j) && moderatorNumbers.includes(extractPhoneNumber(j))) return true;
  }
  if (isLID(jid)) {
    try {
      const pn = await getPNFromLID(sock, jid);
      if (pn && moderatorNumbers.includes(extractPhoneNumber(pn))) return true;
    } catch {
      /* no mapping known */
    }
  }
  return false;
};

// Owner or moderator: used to protect them from warn / remove / block.
export const isPrivileged = async (sock, jid, altJid, msg) =>
  (await isOwner(sock, jid, altJid, msg)) || (await isModeratorJid(sock, jid, altJid));
