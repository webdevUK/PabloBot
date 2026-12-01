import dotenv from "dotenv";
dotenv.config({ override: true });
import { group } from "../../db/groupData.js";

const handler = async (sock, msg, from, args, msgInfoObj) => {
  const { isGroup, sendMessageWTyping, command } = msgInfoObj;
  if (!isGroup) return sendMessageWTyping(from, { text: "❌ This command can only be used in groups." }, { quoted: msg });
  const isActivating = command === "activate";
  try {
    await group.updateOne({ _id: from }, { $set: { isBotOn: isActivating } }, { upsert: true });
    if (isActivating) {
      await sendMessageWTyping(from, { text: "✅ *BOT ACTIVATED*\n\nI will now respond to all commands in this group." }, { quoted: msg });
    } else {
      await sendMessageWTyping(from, { text: "🛑 *BOT DEACTIVATED*\n\nI will ignore commands in this group until activated again." }, { quoted: msg });
    }
  } catch (err) {
    await sendMessageWTyping(from, { text: `❌ Database error: ${err.message}` }, { quoted: msg });
  }
};
export default () => ({ cmd: ["activate", "deactivate"], desc: "Turn the bot on or off in this group", usage: "activate | deactivate", handler });
