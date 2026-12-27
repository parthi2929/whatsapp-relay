import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync, unlinkSync } from "node:fs";
import path from "node:path";

import { MESSAGE_STATUS, assertCompanionSendAllowed, sendMessageWithAck, statusLabel } from "./send-message.mjs";

const TEN_MINUTES = 600_000;
const DAY = 86_400_000;
// Delivery and read receipts can arrive days after the send.
const RETENTION = 7 * DAY;
const lastSweep = new Map();

// Sweep at most once per account per hour during normal use. Skip files
// that another process is updating. A stale outbox item cannot recreate a receipt.
function prune(dir, now) {
  if (now - (lastSweep.get(dir) ?? 0) < 3_600_000) return;
  lastSweep.set(dir, now);
  const folder = path.join(dir, "send-receipts");
  for (const name of readdirSync(folder)) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const file = path.join(folder, name);
    try {
      if (now - read(file)?.created < RETENTION) continue;
      change(dir, name.slice(0, 64), current => {
        if (current && now - current.created >= RETENTION) unlinkSync(file);
      });
    } catch {
      // A concurrent writer or a damaged record must not block other sends.
    }
  }
}

// Keep a small receipt per distinct request. Never write message text or phone
// numbers here. The runtime already isolates accounts in separate directories.
function receiptFile(dir, key) {
  if (key.length !== 64 || !/^[a-f0-9]{64}$/.test(key)) throw new Error("Invalid WhatsApp receipt key.");
  return path.join(dir, "send-receipts", key + ".json");
}

function read(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

// Serialize the short read/replace operation across MCP processes and the
// controller. Never hold a filesystem lock over a network operation.
function change(dir, key, update) {
  const file = receiptFile(dir, key);
  mkdirSync(path.dirname(file), { recursive: true });
  const lock = file + ".lock";
  try {
    writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    throw new Error("Another send owns this receipt. Check its status before trying again.");
  }
  try {
    const current = read(file);
    const next = update(current);
    if (!next) return current;
    const tmp = file + "." + randomUUID() + ".tmp";
    writeFileSync(tmp, JSON.stringify(next), { flag: "wx", mode: 0o600 });
    renameSync(tmp, file);
    return next;
  } finally {
    unlinkSync(lock);
  }
}

// Keep the current send at the original deduplication key. After the window
// closes, earlier attempts remain independently addressable for late receipts.
function historyFile(dir, id) {
  return receiptFile(dir, createHash("sha256").update(id).digest("hex"));
}

function expired(record, now = Date.now()) {
  return !record || now - record.created >= RETENTION;
}

export function readReceipt(dir, id) {
  const current = read(receiptFile(dir, id.split(".")[0]));
  const result = current?.id === id ? current : read(historyFile(dir, id));
  if (result?.id !== id || expired(result)) throw new Error("Unknown or expired receipt for this account.");
  return result;
}

export function reserveText(dir, recipient, text, repeatId = "", now = Date.now()) {
  const key = createHash("sha256").update(JSON.stringify([recipient, text.trim(), repeatId])).digest("hex");
  let duplicate = true;
  const receipt = change(dir, key, previous => {
    if (previous) {
      const confirmed = previous.status === "sent";
      const ttl = confirmed && !repeatId ? TEN_MINUTES : DAY;
      const start = confirmed ? previous.confirmedAt ?? previous.created : previous.created;
      if (previous.status !== "failed" && now - start < ttl) return;
      if (previous.messages.length && !expired(previous, now)) {
        renameSync(receiptFile(dir, key), historyFile(dir, previous.id));
      }
    }
    duplicate = false;
    return { id: key + "." + randomUUID(), created: now, status: "queued", messages: [] };
  });
  prune(dir, now);
  return { receipt, duplicate };
}

function transition(dir, id, update) {
  return change(dir, id.split(".")[0], current => {
    if (current?.id !== id || expired(current)) {
      throw Object.assign(new Error("Stale WhatsApp send request."), { retryable: false });
    }
    return update(current);
  });
}

// A later server ack must not replace a delivery or read status.
function strongest(previous, next) {
  return (previous?.status ?? 0) > (next.status ?? 0) ? previous : next;
}

// Runs for the whole connection, so it also saves receipts that WhatsApp
// queued while the relay was offline. Returns the number of updated messages.
export function recordStatusUpdates(dir, items = []) {
  const changes = new Map();
  for (const { key, update } of items) {
    const status = Number(update?.status);
    if (key?.fromMe !== true || !key.id || !Number.isInteger(status) ||
        status < MESSAGE_STATUS.DELIVERY_ACK || status > MESSAGE_STATUS.PLAYED) continue;
    if (status > (changes.get(key.id) ?? 0)) changes.set(key.id, status);
  }
  if (!changes.size) return 0;
  let names;
  try {
    names = readdirSync(path.join(dir, "send-receipts"));
  } catch (error) {
    if (error.code === "ENOENT") return 0;
    throw error;
  }
  const newer = m => m && changes.has(m.messageId) && changes.get(m.messageId) > (m.status ?? 0);
  let count = 0;
  for (const name of names) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    try {
      const candidate = read(path.join(dir, "send-receipts", name));
      if (expired(candidate) || !candidate.messages.some(newer)) continue;
      change(dir, name.slice(0, 64), current => {
        if (expired(current) || !current.messages.some(newer)) return;
        const messages = current.messages.map(m => {
          if (!newer(m)) return m;
          count += 1;
          const status = changes.get(m.messageId);
          return { ...m, status, statusLabel: statusLabel(status) };
        });
        const complete = messages.length === current.parts &&
          messages.every(m => m?.status >= MESSAGE_STATUS.SERVER_ACK);
        if (complete && current.status !== "sent") {
          return { ...current, status: "sent", confirmedAt: Date.now(), messages };
        }
        return { ...current, messages };
      });
    } catch (error) {
      console.warn("Could not save a WhatsApp delivery receipt", error.code ?? error.message);
    }
  }
  return count;
}

export function isDelivered(record) {
  return record.status === "sent" && record.messages.length > 0 &&
    record.messages.every(m => m.status >= MESSAGE_STATUS.DELIVERY_ACK);
}

// A refresh seeks the next confirmation. A saved delivery may still gain a
// read receipt. The connection and polling share one 15-second budget.
export async function refreshReceipt(dir, id, connect) {
  let record = readReceipt(dir, id);
  const target = isDelivered(record) ? MESSAGE_STATUS.READ : MESSAGE_STATUS.DELIVERY_ACK;
  const reached = () => isDelivered(record) && record.messages.every(m => m.status >= target);
  const terminal = () => ["failed", "rejected"].includes(record.status) || reached();
  if (terminal()) return describeReceipt(record);

  const deadline = Date.now() + 15_000;
  let timer;
  try {
    await Promise.race([
      connect(),
      new Promise(resolve => { timer = setTimeout(resolve, 15_000); })
    ]);
  } catch {
    return describeReceipt(readReceipt(dir, id)) + "\nRefresh failed. Showing the saved status.";
  } finally {
    clearTimeout(timer);
  }
  for (;;) {
    record = readReceipt(dir, id);
    if (terminal()) return describeReceipt(record);
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise(resolve => setTimeout(resolve, Math.min(500, remaining)));
  }
  return describeReceipt(record) + "\nNo further confirmation within 15 seconds.";
}

export function cancelBeforeDispatch(dir, id) {
  return transition(dir, id, current => current.status === "queued" ? { ...current, status: "failed" } : null);
}

export function describeReceipt(record, duplicate = false) {
  return [
    duplicate ? "Duplicate blocked. No new message sent." : "",
    "receipt: " + record.id, "status: " + record.status,
    ...record.messages.map(m => "message_id: " + m.messageId + " (" + m.statusLabel + ")"),
    isDelivered(record) ? "WhatsApp confirmed delivery of all parts."
      : record.status === "sent" ? "WhatsApp accepted all parts. Only delivery_ack or higher confirms delivery."
      : record.status === "failed" ? "Stopped before dispatch."
      : "Check whatsapp_send_status or the phone before any further send."
  ].filter(Boolean).join("\n");
}

// Only an explicit international phone JID can start a new conversation.
// A name or ambiguous match must still go through normal chat resolution.
export function isNewPhoneChat(chatId) {
  return typeof chatId === "string" && /^[1-9]\d{6,14}@s\.whatsapp\.net$/.test(chatId);
}

export async function dispatchText(runtime, { receiptId, chatId, newPhoneChat }, parts, remember = () => {}) {
  const dir = runtime.paths.accountDir;
  let claimed = false;
  const record = transition(dir, receiptId, current => {
    if (current.status !== "queued") return;
    claimed = true;
    return { ...current, status: "sending", parts: parts.length };
  });
  if (!claimed) return record;

  let dispatched = false;
  function save(index, message) {
    return transition(dir, receiptId, current => {
      const messages = [...current.messages];
      messages[index] = strongest(messages[index], message);
      const status = messages[index].statusLabel === "error" ? "rejected"
        : messages.length === parts.length ? "sent"
        : current.status === "unconfirmed" ? "partial" : "sending";
      if (status === "sent" && current.status !== "sent") {
        return { ...current, status, confirmedAt: Date.now(), messages };
      }
      return { ...current, status, messages };
    });
  }
  try {
    const socket = await runtime.ensureConnected();
    await assertCompanionSendAllowed(socket);
    if (newPhoneChat) {
      const hits = await socket.onWhatsApp(chatId);
      if (!hits?.some(hit => hit.exists === true && hit.jid === chatId)) {
        throw new Error("Could not verify this exact WhatsApp number.");
      }
    }
    for (const [index, text] of parts.entries()) {
      dispatched = true;
      const sent = await sendMessageWithAck(socket, chatId, { text }, {
        preflight: false, onLateAck: result => save(index, result)
      });
      save(index, sent);
      remember(sent.messageId);
    }
    return readReceipt(dir, receiptId);
  } catch (error) {
    // No automatic retries after dispatch, even if a later part failed.
    const rejected = error.code === "ERR_WHATSAPP_SEND_REJECTED";
    const messageId = error.details?.messageId;
    const result = transition(dir, receiptId, current => ({
      ...current,
      status: !dispatched ? "failed" : rejected ? "rejected" : "unconfirmed",
      messages: messageId ? [...current.messages, { messageId, statusLabel: rejected ? "error" : "unconfirmed" }] : current.messages
    }));
    throw Object.assign(new Error(error.message + "\n" + describeReceipt(result)), { retryable: false, code: error.code });
  }
}
