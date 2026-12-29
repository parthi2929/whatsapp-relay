import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { recordStatusUpdates } from "./send-receipts.mjs";

const input = { name: "whatsapp_send_message", arguments: { chatId: "19995550123@s.whatsapp.net", text: "test" } };

async function sandbox(t) {
  // Keep dependency resolution local and never load account data from the installed plugin.
  const source = fileURLToPath(new URL(".", import.meta.url));
  const root = await mkdtemp(path.join(source, "..", ".receipt-test-"));
  const children = [];
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode === null) {
        const exited = new Promise(resolve => child.once("exit", resolve));
        child.kill();
        await exited;
      }
    }
    await rm(root, { force: true, recursive: true, maxRetries: 5 });
  });
  await cp(source, path.join(root, "scripts"), { recursive: true, filter: file => !file.endsWith(".test.mjs") });
  // Any connection attempt by the MCP process leaves a marker file.
  await writeFile(path.join(root, "start.mjs"), [
    'import { writeFileSync } from "node:fs";',
    'import { WhatsAppRuntime } from "./scripts/runtime.mjs";',
    'const refuse = () => { writeFileSync("direct-connection", "one"); throw Error("Real connections disabled"); };',
    'WhatsAppRuntime.prototype.start = refuse;',
    'WhatsAppRuntime.prototype.ensureConnected = refuse;',
    'await import("./scripts/mcp-server.mjs");'
  ].join("\n"));
  // Stands in for the relay manager: takes queued sends and uses a fake socket.
  await writeFile(path.join(root, "manager.mjs"), [
    'import { EventEmitter } from "node:events";',
    'import { writeFileSync } from "node:fs";',
    'import { drainControllerCommands } from "./scripts/controller-outbox.mjs";',
    'import { getAccountPaths } from "./scripts/paths.mjs";',
    'import { dispatchText } from "./scripts/send-receipts.mjs";',
    'const ws = new EventEmitter();',
    'const socket = {',
    '  ev: new EventEmitter(), ws,',
    '  onWhatsApp: async jid => [{ jid, exists: true }],',
    '  sendMessage: async () => {',
    '    writeFileSync("dispatch", "one", { flag: "wx" });',
    '    ws.emit("CB:ack,class:message", { tag: "ack", attrs: { id: "fake1", class: "message" } });',
    '    return { key: { id: "fake1" } };',
    '  }',
    '};',
    'for (;;) {',
    '  await drainControllerCommands(({ payload }) => dispatchText(',
    '    { paths: getAccountPaths(payload.accountId), ensureConnected: async () => socket }, payload, [payload.text]',
    '  ));',
    '  await new Promise(resolve => setTimeout(resolve, 100));',
    '}'
  ].join("\n"));

  const env = { HOME: root, CODEX_HOME: root, USERPROFILE: root };
  const has = name => existsSync(path.join(root, name));
  return {
    root,
    has,
    queued: () => has("data/controller-outbox") ? readdirSync(path.join(root, "data/controller-outbox")) : [],
    startManager({ enabled = true } = {}) {
      const child = spawn(process.execPath, ["manager.mjs"], { cwd: root, env: { ...process.env, ...env }, stdio: "ignore" });
      children.push(child);
      mkdirSync(path.join(root, "data"), { recursive: true });
      writeFileSync(path.join(root, "data/controller-config.json"), JSON.stringify({ enabled }));
      writeFileSync(path.join(root, "data/controller-state.json"), JSON.stringify({ process: { pid: child.pid, status: "running" }, sessions: {} }));
    },
    async connect() {
      const client = new Client({ name: "offline-test", version: "1" });
      await client.connect(new StdioClientTransport({
        command: process.execPath, args: ["start.mjs"], cwd: root, env
      }));
      return client;
    }
  };
}

const call = async (client, name, args) => {
  const result = await client.callTool({ name, arguments: args });
  return { text: result.content[0].text, isError: result.isError };
};

test("MCP first contact, receipt lookup and retry in a fresh process use one queued send", async t => {
  const box = await sandbox(t);
  box.startManager();
  const first = await box.connect();
  let receiptId;
  try {
    const sent = await call(first, input.name, input.arguments);
    assert.equal(sent.isError, false, sent.text);
    receiptId = sent.text.match(/receipt: (\S+)/)[1];
  } finally {
    await first.close();
  }
  const next = await box.connect();
  try {
    const status = refresh => call(next, "whatsapp_send_status", { receiptId, refresh });
    let saved;
    for (let i = 0; i < 100 && !/status: sent/.test(saved?.text); i += 1) {
      await delay(100);
      saved = await status(false);
    }
    assert.match(saved.text, /fake1 \(server_ack\)/);
    const duplicate = await call(next, input.name, input.arguments);
    assert.match(duplicate.text, /Duplicate blocked/);
    assert.match(duplicate.text, /fake1/);

    const accountDir = path.join(box.root, "data", "accounts", "personal");
    const tick = value => setTimeout(() => recordStatusUpdates(accountDir, [
      { key: { id: "fake1", fromMe: true }, update: { status: value } }
    ]), 850);
    tick(3);
    assert.match((await status(true)).text, /fake1 \(delivery_ack\)/);
    tick(4);
    assert.match((await status(true)).text, /fake1 \(read\)/);
  } finally {
    await next.close();
  }
  assert.equal(readFileSync(path.join(box.root, "dispatch"), "utf8"), "one");
  assert.equal(box.has("direct-connection"), false);
});

test("MCP send, history sync and refresh stop without a connection when the relay is off", async t => {
  const box = await sandbox(t);
  const client = await box.connect();
  try {
    const calls = [
      [input.name, input.arguments],
      ["whatsapp_sync_history", { chatId: input.arguments.chatId }],
    ];
    for (const [name, args] of calls) {
      assert.deepEqual(await call(client, name, args), { text: "WhatsApp relay is off. Start it first.", isError: true });
    }
    assert.deepEqual(box.queued().filter(name => name.endsWith(".json")), []);
    assert.equal(box.has("data/accounts/personal/send-receipts"), false);

    // The blocked send left no receipt, so the same text goes out once the relay runs.
    box.startManager({ enabled: false });
    const sent = await call(client, input.name, input.arguments);
    assert.equal(sent.isError, false, sent.text);
    assert.doesNotMatch(sent.text, /Duplicate blocked/);
    const receiptId = sent.text.match(/receipt: (\S+)/)[1];
    const history = await call(client, "whatsapp_sync_history", { chatId: input.arguments.chatId });
    assert.match(history.text, /relay manager owns/);

    writeFileSync(path.join(box.root, "data/controller-state.json"), JSON.stringify({ process: {}, sessions: {} }));
    const refresh = await call(client, "whatsapp_send_status", { receiptId, refresh: true });
    assert.deepEqual(refresh, { text: "WhatsApp relay is off. Start it first.", isError: true });
    const saved = await call(client, "whatsapp_send_status", { receiptId });
    assert.equal(saved.isError, false, saved.text);
  } finally {
    await client.close();
  }
  assert.equal(box.has("direct-connection"), false);
});
