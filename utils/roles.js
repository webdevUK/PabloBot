import dotenv from "dotenv";
dotenv.config({ override: true });
import { extractPhoneNumber, isLID, getPNFromLID } from "./lid.js";

const normId = (v = "") => String(v).split("@")[0].split(":")[0].replace(/\D/g, "");

const getOwnerEntries = () => {
  if (!process.env.MY_NUMBER) {
    dotenv.config({ override: true });
  }
  return (process.env.MY_NUMBER ?? "")
    .split(",")
    .map((n) => normId(n))
    .filter(Boolean);
};

// MODERATORS: comma-separated phone numbers, "+91 98…" style is normalised to digits.
export const moderatorNumbers = (process.env.MODERATORS?.split(",") ?? [])
  .map((n) => n.replace(/\D/g, ""))
  .filter(Boolean);

export const isOwnerJid = (jid) => {
  if (!jid) return false;
  const target = normId(jid);
  if (!target) return false;
  const owners = getOwnerEntries();
  if (owners.includes(target)) return true;
  if (target.length >= 10) {
    const tail = target.slice(-10);
    return owners.some((o) => o.length >= 10 && o.slice(-10) === tail);
  }
  return false;
};

export const isOwner = async (sock, jid, altJid, msg) => {
  if (isOwnerJid(jid) || isOwnerJid(altJid)) return true;

  const senderNorm = normId(jid);
  const altNorm = normId(altJid);
  const meIds = [
    sock?.user?.id,
    sock?.user?.lid,
    sock?.authState?.creds?.me?.id,
    sock?.authState?.creds?.me?.lid,
  ];

  // Recognize the bot's own connected account (PN or LID) as owner
  if (
    meIds.some((id) => {
      const n = normId(id);
      return n && ((senderNorm && n === senderNorm) || (altNorm && n === altNorm));
    })
  ) {
    return true;
  }

  if (msg?.key?.fromMe && meIds.some((id) => isOwnerJid(id))) {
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
