import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { sendMessageWithAck } from "./send-message.mjs";
import { recordStatusUpdates, isDelivered, refreshReceipt, reserveText, dispatchText, readReceipt, describeReceipt, isNewPhoneChat } from "./send-receipts.mjs";

const jid = "19995550123@s.whatsapp.net";
const ackEvent = "CB:ack,class:message";
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "relay-ack-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const socket = {
    ev: new EventEmitter(), ws: new EventEmitter(), count: 0,
    ack(id, extra) {
      this.ws.emit(ackEvent, { tag: "ack", attrs: { id, class: "message", ...extra } });
    },
    update(id, status, fromMe = true) {
      this.ev.emit("messages.update", [{ key: { id, fromMe }, update: { status } }]);
    },
    async sendMessage() {
      const id = "msg" + ++this.count;
      this.ack(id);
      return { key: { id } };
    }
  };
  const runtime = { paths: { accountDir: dir }, ensureConnected: async () => socket };
  const reserve = (text = "hello") => reserveText(dir, jid, text);
  const payload = (receiptId = reserve().receipt.id) => ({ receiptId, chatId: jid });
  return { dir, runtime, socket, reserve, payload };
}

test("early raw message ack survives pacing and upload time beyond timeout", async t => {
  const { socket } = fixture(t);
  socket.sendMessage = async () => {
    await wait(25);
    socket.ack("one");
    return { key: { id: "one" } };
  };
  const result = await sendMessageWithAck(socket, jid, { text: "hi" }, { timeoutMs: 5 });
  assert.equal(result.statusLabel, "server_ack");
  assert.equal(socket.ev.listenerCount("messages.update"), 0);
  assert.equal(socket.ws.listenerCount(ackEvent), 0);
});

test("receipt fallback works without raw socket and preserves the strongest early receipt", async t => {
  const { socket } = fixture(t);
  delete socket.ws;
  socket.sendMessage = async () => {
    socket.update("one", 3);
    socket.update("one", 2);
    return { key: { id: "one" } };
  };
  assert.equal((await sendMessageWithAck(socket, jid, {})).statusLabel, "delivery_ack");
});

test("ignore echoes, pending, unrelated, wrong class and incoming events, then reconcile late ack", async t => {
  const { socket } = fixture(t);
  socket.sendMessage = async () => {
    socket.ev.emit("messages.upsert", { messages: [{ key: { id: "one", fromMe: true } }] });
    socket.ack("other");
    socket.ack("one", { class: "receipt" });
    socket.update("one", 3, false);
    socket.update("one", 1);
    return { key: { id: "one" } };
  };
  let late;
  await assert.rejects(sendMessageWithAck(socket, jid, {}, {
    timeoutMs: 5, onLateAck: result => { late = result; }
  }), { code: "ERR_WHATSAPP_ACK_TIMEOUT", retryable: false });
  socket.ack("one");
  await wait(0);
  assert.equal(late.statusLabel, "server_ack");
  assert.equal(socket.ws.listenerCount(ackEvent), 0);
});

test("a server rejection or transport failure never triggers controller replay", async t => {
  const { socket } = fixture(t);
  socket.sendMessage = async () => {
    socket.ack("one", { error: "463" });
    return { key: { id: "one" } };
  };
  await assert.rejects(sendMessageWithAck(socket, jid, {}), { code: "ERR_WHATSAPP_SEND_REJECTED", retryable: false });
  socket.sendMessage = async () => { throw new Error("transport closed"); };
  await assert.rejects(sendMessageWithAck(socket, jid, {}), { retryable: false });
  assert.equal(socket.ev.listenerCount("messages.update"), 0);
  assert.equal(socket.ws.listenerCount(ackEvent), 0);
});

test("concurrent MCP attempts and replay after reopening the account send only once", async t => {
  const { dir, socket, runtime, reserve, payload } = fixture(t);
  const job = payload();
  assert.equal(reserve().duplicate, true);
  await Promise.all([dispatchText(runtime, job, ["hello"]), dispatchText(runtime, job, ["hello"])]);
  const reopened = { ...runtime, paths: { accountDir: dir } };
  const previous = await dispatchText(reopened, job, ["hello"]);
  assert.equal(previous.status, "sent");
  assert.equal(socket.count, 1);
  assert.equal(reserve().receipt.messages[0].messageId, "msg1");
  assert.match(describeReceipt(previous, true), /Duplicate blocked/);
  const folder = join(dir, "send-receipts");
  for (const file of readdirSync(folder)) {
    assert.doesNotMatch(readFileSync(join(folder, file), "utf8"), /hello|19995550123/);
  }
  assert.equal(reserveText(dir, jid, "hello", "", Date.now() + 601000).duplicate, false);
  await assert.rejects(dispatchText(runtime, job, ["hello"]), /Stale/);
  assert.equal(socket.count, 1);
});

test("account, recipient, text and intentional repeats have independent receipts", t => {
  const { dir, reserve } = fixture(t);
  const second = fixture(t);
  const first = reserve();
  assert.equal(second.reserve().duplicate, false);
  assert.equal(reserve("other").duplicate, false);
  assert.equal(reserveText(dir, "other", "hello").duplicate, false);
  assert.equal(reserveText(dir, jid, "hello", "repeat1").duplicate, false);
  assert.equal(reserveText(dir, jid, "hello", "repeat1").duplicate, true);
  assert.throws(() => readReceipt(second.dir, first.receipt.id));
  assert.throws(() => readReceipt(dir, "../../x"));
});

test("an ambiguous error on part two preserves the first ID and blocks further attempts", async t => {
  const { runtime, socket, reserve, payload } = fixture(t);
  const job = payload();
  const original = socket.sendMessage.bind(socket);
  socket.sendMessage = async () => {
    if (socket.count) throw new Error("offline");
    return original();
  };
  await assert.rejects(dispatchText(runtime, job, ["part1", "part2"]), { retryable: false });
  assert.equal(reserve().duplicate, true);
  const result = await dispatchText(runtime, job, ["part1", "part2"]);
  assert.equal(result.status, "unconfirmed");
  assert.equal(result.messages[0].messageId, "msg1");
  assert.equal(socket.count, 1);
});

test("verify an uncached phone recipient before dispatch and preserve restriction checks", async t => {
  const { runtime, socket, reserve, payload } = fixture(t);
  assert.equal(isNewPhoneChat(jid), true);
  for (const value of ["name", "123", "19995550123@lid", "123456789@g.us"]) {
    assert.equal(isNewPhoneChat(value), false);
  }
  const attempt = () => dispatchText(runtime, { ...payload(), newPhoneChat: true }, ["hello"]);
  socket.onWhatsApp = async () => [{ jid: "other", exists: true }];
  await assert.rejects(attempt(), /exact WhatsApp number/);
  socket.onWhatsApp = async () => [{ jid, exists: true }];
  socket.fetchAccountReachoutTimelock = async () => ({ isActive: true });
  await assert.rejects(attempt(), { code: "ERR_WHATSAPP_COMPANION_RESTRICTED" });
  assert.equal(socket.count, 0);
  socket.fetchAccountReachoutTimelock = async () => null;
  assert.equal((await attempt()).status, "sent");
  assert.equal(reserve().duplicate, true);
  assert.equal(socket.count, 1);
});

test("a late receipt updates the original record while a duplicate stays blocked", async t => {
  const { dir, runtime, socket, reserve, payload } = fixture(t);
  const job = payload();
  socket.sendMessage = async () => ({ key: { id: "late" } });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = assert.rejects(dispatchText(runtime, job, ["hello"]), {
    code: "ERR_WHATSAPP_ACK_TIMEOUT", retryable: false
  });
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(15001);
  await result;
  assert.equal(readReceipt(dir, job.receiptId).status, "unconfirmed");
  assert.equal(reserve().duplicate, true);
  socket.update("late", 3);
  await new Promise(resolve => setImmediate(resolve));
  const saved = readReceipt(dir, job.receiptId);
  assert.equal(saved.status, "sent");
  assert.equal(saved.messages[0].statusLabel, "delivery_ack");
  assert.equal(socket.ev.listenerCount("messages.update"), 0);
});

test("old receipts expire on subsequent use without releasing a fresh reservation", t => {
  const { dir, reserve } = fixture(t);
  const first = reserve();
  const next = reserveText(dir, jid, "second", "", Date.now() + 7 * 86_400_000 + 1);
  assert.throws(() => readReceipt(dir, first.receipt.id), /expired/);
  assert.equal(readReceipt(dir, next.receipt.id).status, "queued");
});

test("delivery and read receipts after the server ack update the saved receipt, also after a restart", async t => {
  const { dir, runtime, payload } = fixture(t);
  const job = payload();
  await dispatchText(runtime, job, ["hello"]);
  const push = (status, id = "msg1", fromMe = true) => recordStatusUpdates(dir, [{ key: { id, fromMe }, update: { status } }]);
  const label = () => readReceipt(dir, job.receiptId).messages[0].statusLabel;
  assert.equal(label(), "server_ack");
  assert.equal(push(3, "other"), 0);
  assert.equal(push(3, "msg1", false), 0);
  assert.equal(isDelivered(readReceipt(dir, job.receiptId)), false);
  assert.equal(push(3), 1);
  assert.equal(label(), "delivery_ack");
  assert.equal(push(4), 1);
  assert.equal(push(3), 0);
  assert.equal(label(), "read");
  assert.match(describeReceipt(readReceipt(dir, job.receiptId)), /confirmed delivery/);
});

test("a delivery receipt resolves an unconfirmed send and ignores accounts without receipts", async t => {
  const { dir, runtime, socket, payload } = fixture(t);
  const update = [{ key: { id: "late", fromMe: true }, update: { status: 3 } }];
  assert.equal(recordStatusUpdates(dir, update), 0);
  const job = payload();
  socket.sendMessage = async () => ({ key: { id: "late" } });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = assert.rejects(dispatchText(runtime, job, ["hello"]), { code: "ERR_WHATSAPP_ACK_TIMEOUT" });
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(15001);
  await result;
  assert.equal(recordStatusUpdates(dir, update), 1);
  socket.ack("late");
  await new Promise(resolve => setImmediate(resolve));
  const saved = readReceipt(dir, job.receiptId);
  assert.equal(saved.status, "sent");
  assert.equal(saved.messages[0].statusLabel, "delivery_ack");
});

test("a repeat after the duplicate window retains the old ID and its later read receipt", async t => {
  const { dir, runtime, payload, socket } = fixture(t);
  const first = payload();
  await dispatchText(runtime, first, ["hello"]);
  const next = reserveText(dir, jid, "hello", "", Date.now() + 601000);
  assert.equal(next.duplicate, false);
  await dispatchText(runtime, payload(next.receipt.id), ["hello"]);
  assert.equal(recordStatusUpdates(dir, [{ key: { id: "msg1", fromMe: true }, update: { status: 4 } }]), 1);
  assert.equal(readReceipt(dir, first.receiptId).messages[0].statusLabel, "read");
  assert.equal(readReceipt(dir, next.receipt.id).messages[0].statusLabel, "server_ack");
  await assert.rejects(dispatchText(runtime, first, ["hello"]), { retryable: false });
  assert.equal(socket.count, 2);
});

test("receipt lookup enforces seven days even if no subsequent send triggers pruning", t => {
  const { dir, reserve } = fixture(t);
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const { receipt } = reserve();
  t.mock.timers.tick(7 * 86400000 - 1);
  assert.equal(readReceipt(dir, receipt.id).id, receipt.id);
  t.mock.timers.tick(1);
  assert.throws(() => readReceipt(dir, receipt.id), /expired/);
});

test("the confirmed duplicate window starts at confirmation even after a long queue", async t => {
  const { dir, runtime, payload, reserve } = fixture(t);
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const job = payload();
  t.mock.timers.tick(700000);
  await dispatchText(runtime, job, ["hello"]);
  assert.equal(reserve().duplicate, true);
  assert.equal(reserveText(dir, jid, "hello", "", Date.now() + 600000).duplicate, false);
});

test("refresh caps a stalled connection at 15 seconds and never resends", async t => {
  const { dir, runtime, socket, payload } = fixture(t);
  const job = payload();
  await dispatchText(runtime, job, ["hello"]);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const result = refreshReceipt(dir, job.receiptId, () => new Promise(() => {}));
  t.mock.timers.tick(15000);
  assert.match(await result, /No further confirmation within 15 seconds/);
  assert.equal(socket.count, 1);
});

test("refresh preserves a saved result on connection failure and skips already read messages", async t => {
  const { dir, runtime, payload } = fixture(t);
  const job = payload();
  await dispatchText(runtime, job, ["hello"]);
  let calls = 0;
  const offline = async () => { calls++; throw new Error("offline"); };
  const result = await refreshReceipt(dir, job.receiptId, offline);
  assert.match(result, /server_ack/);
  assert.match(result, /Refresh failed/);
  recordStatusUpdates(dir, [{ key: { id: "msg1", fromMe: true }, update: { status: 4 } }]);
  assert.match(await refreshReceipt(dir, job.receiptId, offline), /msg1 \(read\)/);
  assert.equal(calls, 1);
});

test("an uncertain dispatch stays protected for a day while the earlier receipt stays readable", async t => {
  const { dir, runtime, socket, payload } = fixture(t);
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
  const job = payload();
  socket.sendMessage = async () => ({ key: { id: "first" } });
  const pending = assert.rejects(dispatchText(runtime, job, ["hello"]), { code: "ERR_WHATSAPP_ACK_TIMEOUT" });
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(15001);
  await pending;
  assert.equal(reserveText(dir, jid, "hello", "", start + 86400000 - 1).duplicate, true);
  assert.equal(reserveText(dir, jid, "hello", "", start + 86400000).duplicate, false);
  assert.equal(readReceipt(dir, job.receiptId).status, "unconfirmed");
});
