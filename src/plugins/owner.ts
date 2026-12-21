import {
  jidNormalizedUser,
  type WAMessage
} from "@whiskeysockets/baileys";
import type { CommandHandler } from "./types.js";

const DENIED = `⛔ *J.A.R.V.I.S. SECURITY LOCK*\n━━━━━━━━━━━━━━━━━━━━━━\n> 🚫 Status: ACCESS DENIED\n> 👑 Required: Bot Owner Only\n━━━━━━━━━━━━━━━━━━━━━━`;

function isOwner(account: string | undefined, sender: string): boolean {
  if (!account) return false;
  try {
    return jidNormalizedUser(account) === jidNormalizedUser(sender);
  } catch {
    return false;
  }
}

function quotedMessage(message: WAMessage): WAMessage | undefined {
  const context =
    message.message?.extendedTextMessage?.contextInfo ??
    message.message?.imageMessage?.contextInfo ??
    message.message?.videoMessage?.contextInfo ??
    message.message?.documentMessage?.contextInfo;
  return context?.quotedMessage
    ? ({
        key: {
          remoteJid: message.key.remoteJid,
          id: context.stanzaId,
          participant: context.participant
        },
        message: context.quotedMessage
      } as WAMessage)
    : undefined;
}

export const jidCommand: CommandHandler = async ({ socket, message, jid, sender }) => {
  if (!isOwner(socket.user?.id, sender)) {
    await socket.sendMessage(jid, { text: DENIED }, { quoted: message });
    return;
  }

  const quoted = quotedMessage(message);
  const quotedParticipant = quoted?.key.participant;
  const lines = [
    "🆔 *J.A.R.V.I.S. JID DETAILS*",
    "",
    `> Chat JID: \`${jid}\``,
    `> Sender JID: \`${sender}\``,
    `> Bot Owner JID: \`${socket.user?.id ?? "Unavailable"}\``
  ];
  if (quoted?.key.id) lines.push(`> Quoted message ID: \`${quoted.key.id}\``);
  if (quotedParticipant) lines.push(`> Quoted participant: \`${quotedParticipant}\``);
  lines.push("", "> Channel/newsletter JIDs are shown as provided by WhatsApp.");
  const sent = await socket.sendMessage(jid, { text: lines.join("\n") }, { quoted: message });
  if (!sent?.key?.id) throw new Error("JID response was not accepted");
};

export const forwardCommand: CommandHandler = async ({ socket, message, jid, sender, args }) => {
  if (!isOwner(socket.user?.id, sender)) {
    await socket.sendMessage(jid, { text: DENIED }, { quoted: message });
    return;
  }

  const destination = args.join("").trim();
  const quoted = quotedMessage(message);
  if (!destination || !/^(\d{5,20}@(s\.whatsapp\.net|g\.us|newsletter))$/.test(destination)) {
    await socket.sendMessage(jid, { text: "Usage: reply to a message with `.forward <jid>`." }, { quoted: message });
    return;
  }
  if (!quoted?.message) {
    await socket.sendMessage(jid, { text: "❌ Please reply to the message you want to forward." }, { quoted: message });
    return;
  }

  try {
    const sent = await socket.sendMessage(destination, { forward: quoted });
    if (!sent?.key?.id) throw new Error("Forward was not accepted");
    await socket.sendMessage(jid, { text: `✅ Forward accepted for \`${destination}\`.` }, { quoted: message });
  } catch (error) {
    console.error("Owner forward failed:", error);
    await socket.sendMessage(jid, { text: `❌ Could not forward to \`${destination}\`.` }, { quoted: message });
  }
};

export const forward2Command: CommandHandler = async ({ socket, message, jid, sender, args }) => {
  if (!isOwner(socket.user?.id, sender)) {
    await socket.sendMessage(jid, { text: DENIED }, { quoted: message });
    return;
  }

  const destinations = [...new Set(args.join("").split(",").map(value => value.trim()).filter(Boolean))];
  const quoted = quotedMessage(message);
  if (!quoted?.message) {
    await socket.sendMessage(jid, { text: "❌ Please reply to the message you want to forward." }, { quoted: message });
    return;
  }
  if (destinations.length < 1 || destinations.length > 5 ||
      destinations.some(value => !/^(\d{5,20}@(s\.whatsapp\.net|g\.us|newsletter))$/.test(value))) {
    await socket.sendMessage(jid, { text: "Usage: `.forward2 <jid>,<jid>` (maximum 5 valid destinations)." }, { quoted: message });
    return;
  }

  const results: string[] = [];
  for (const destination of destinations) {
    try {
      const sent = await socket.sendMessage(destination, { forward: quoted });
      if (!sent?.key?.id) throw new Error("No message ID");
      results.push(`✅ ${destination}`);
    } catch (error) {
      console.error("Owner multi-forward failed:", destination, error);
      results.push(`❌ ${destination}`);
    }
  }
  await socket.sendMessage(jid, { text: `*Forward results*\n${results.join("\n")}` }, { quoted: message });
};

export const ownerCommand: CommandHandler = async ({ socket, message, jid }) => {
  const ownerJid = socket.user?.id;
  if (!ownerJid) throw new Error("Paired WhatsApp owner JID is unavailable");

  const normalized = jidNormalizedUser(ownerJid);
  const number = normalized.split("@")[0] ?? normalized;
  const displayName = (socket.user?.name || "J.A.R.V.I.S. Bot Owner")
    .replace(/[\r\n]/g, " ")
    .slice(0, 80);

  const vcard = [
    "BEGIN:VCARD",
    "VERSION:3.0",
    `FN:${displayName}`,
    `TEL;type=CELL;type=VOICE;waid=${number}:+${number}`,
    "END:VCARD"
  ].join("\n");

  const sent = await socket.sendMessage(jid, {
    contacts: {
      displayName,
      contacts: [{ vcard }]
    }
  }, { quoted: message });

  if (!sent?.key?.id) throw new Error("Owner contact card was not accepted");
};
