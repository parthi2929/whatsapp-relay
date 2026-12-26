const DEFAULT_ACK_TIMEOUT_MS = 15_000;

export const MESSAGE_STATUS = Object.freeze({
  ERROR: 0,
  PENDING: 1,
  SERVER_ACK: 2,
  DELIVERY_ACK: 3,
  READ: 4,
  PLAYED: 5
});

function ordinalSuffix(day) {
  if (day >= 11 && day <= 13) {
    return "th";
  }

  switch (day % 10) {
    case 1:
      return "st";
    case 2:
      return "nd";
    case 3:
      return "rd";
    default:
      return "th";
  }
}

function formatUtcDate(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return String(value ?? "unknown time");
  }

  const day = date.getUTCDate();
  const month = date.toLocaleString("en-GB", {
    month: "short",
    timeZone: "UTC"
  });
  const year = date.getUTCFullYear();
  const rawHour = date.getUTCHours();
  const hour = rawHour % 12 || 12;
  const minute = String(date.getUTCMinutes()).padStart(2, "0");
  const period = rawHour >= 12 ? "PM" : "AM";
  return `${day}${ordinalSuffix(day)} ${month} ${year} ${hour}:${minute} ${period} UTC`;
}

function sendError(message, { code, retryable = false, details = null } = {}) {
  const error = new Error(message);
  error.code = code;
  error.retryable = retryable;
  error.details = details;
  return error;
}

export function statusLabel(status) {
  switch (Number(status)) {
    case MESSAGE_STATUS.ERROR:
      return "error";
    case MESSAGE_STATUS.PENDING:
      return "pending";
    case MESSAGE_STATUS.SERVER_ACK:
      return "server_ack";
    case MESSAGE_STATUS.DELIVERY_ACK:
      return "delivery_ack";
    case MESSAGE_STATUS.READ:
      return "read";
    case MESSAGE_STATUS.PLAYED:
      return "played";
    default:
      return `status_${status}`;
  }
}

export async function assertCompanionSendAllowed(socket) {
  if (typeof socket?.fetchAccountReachoutTimelock !== "function") {
    return null;
  }

  const restriction = await socket.fetchAccountReachoutTimelock();
  if (!restriction?.isActive) {
    return restriction ?? null;
  }

  const enforcementType = restriction.enforcementType ?? "unknown";
  const endsAt = restriction.timeEnforcementEnds
    ? formatUtcDate(restriction.timeEnforcementEnds)
    : "an unspecified time";
  throw sendError(
    `WhatsApp linked-device sending is restricted until ${endsAt} (${enforcementType}). The account session is authenticated. WhatsApp is rejecting companion-device sends. Use the phone app during this restriction or retry after it ends.`,
    {
      code: "ERR_WHATSAPP_COMPANION_RESTRICTED",
      retryable: false,
      details: restriction
    }
  );
}

function extractFailureDetails(update = {}) {
  const parameters = Array.isArray(update.messageStubParameters)
    ? update.messageStubParameters.filter((value) => value !== undefined && value !== null)
    : [];
  const stubType = update.messageStubType ?? null;
  return {
    parameters,
    stubType
  };
}

export async function sendMessageWithAck(
  socket,
  chatId,
  content,
  { timeoutMs = DEFAULT_ACK_TIMEOUT_MS, preflight = true, onLateAck } = {}
) {
  if (preflight) await assertCompanionSendAllowed(socket);
  if (!socket?.ev?.on || !socket.ev.off) {
    throw sendError("WhatsApp socket event tracking is unavailable.", {
      code: "ERR_WHATSAPP_ACK_TRACKING_UNAVAILABLE"
    });
  }

  // Baileys can emit a server ack before sendMessage returns its generated ID.
  // Never count a local echo, pending status, or a receipt for another message.
  const early = new Map();
  let messageId, timer, lateTimer, resolveAck, settled = false;
  const receipt = new Promise(resolve => { resolveAck = resolve; });
  const ws = socket.ws?.on && socket.ws?.off ? socket.ws : null;
  const cleanup = () => {
    clearTimeout(timer);
    clearTimeout(lateTimer);
    socket.ev.off("messages.update", updates);
    ws?.off("CB:ack,class:message", serverAck);
  };
  function observe(id, update) {
    if (settled || !id || update?.status == null) return;
    const status = Number(update.status);
    if (!Number.isInteger(status) || status < MESSAGE_STATUS.ERROR ||
        status === MESSAGE_STATUS.PENDING || status > MESSAGE_STATUS.PLAYED) return;
    if (!messageId) {
      const prev = early.get(id);
      if (!prev || status === MESSAGE_STATUS.ERROR || (prev.status !== MESSAGE_STATUS.ERROR && status > prev.status)) {
        early.set(id, { ...update, status });
      }
      return;
    }
    if (id !== messageId) return;
    settled = true;
    cleanup();
    const result = { messageId, status, statusLabel: statusLabel(status) };
    if (lateTimer) {
      Promise.resolve().then(() => onLateAck(result)).catch(error => {
        console.warn("Could not save late WhatsApp acknowledgement", error.code);
      });
    } else {
      resolveAck({ ...result, ...extractFailureDetails(update) });
    }
  }
  function updates(items = []) {
    for (const { key, update } of items) {
      if (key?.fromMe !== false) observe(key?.id, update);
    }
  }
  function serverAck(node) {
    const a = node?.attrs;
    if (node?.tag !== "ack" || a?.class !== "message") return;
    observe(a.id, a.error
      ? { status: MESSAGE_STATUS.ERROR, messageStubParameters: [a.error] }
      : { status: MESSAGE_STATUS.SERVER_ACK });
  }

  socket.ev.on("messages.update", updates);
  ws?.on("CB:ack,class:message", serverAck);
  try {
    const sent = await socket.sendMessage(chatId, content);
    messageId = sent?.key?.id;
    if (!messageId) {
      throw sendError("WhatsApp returned no message ID. Check the phone before resending.", {
        code: "ERR_WHATSAPP_MESSAGE_ID_MISSING"
      });
    }
  } catch (error) {
    cleanup();
    // A disconnect after dispatch can mean WhatsApp already accepted the message.
    // The controller must never automatically replay an ambiguous send.
    throw Object.assign(error instanceof Error ? error : new Error(String(error)), { retryable: false });
  }

  // Pacing and media uploads are outside the acknowledgement window.
  timer = setTimeout(() => {
    if (onLateAck) {
      lateTimer = setTimeout(cleanup, 120_000);
      lateTimer.unref();
    } else {
      cleanup();
    }
    resolveAck(null);
  }, timeoutMs);
  observe(messageId, early.get(messageId));
  early.clear();
  const result = await receipt;
  if (!result) {
    throw sendError(
      'WhatsApp confirmation pending for ' + messageId + '. Check the original send before resending.',
      { code: "ERR_WHATSAPP_ACK_TIMEOUT", details: { messageId, timeoutMs } }
    );
  }
  if (result.status === MESSAGE_STATUS.ERROR) {
    const reason = result.parameters.join(" | ");
    throw sendError('WhatsApp rejected message ' + messageId + (reason ? '. ' + reason : '.'), {
      code: "ERR_WHATSAPP_SEND_REJECTED", details: result
    });
  }
  return { messageId, status: result.status, statusLabel: result.statusLabel };
}
