import assert from "node:assert/strict";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("MCP first contact, receipt lookup and retry in a fresh process use one offline send", async t => {
  // Keep dependency resolution local and never load account data from the installed plugin.
  const source = fileURLToPath(new URL(".", import.meta.url));
  const root = await mkdtemp(path.join(source, "..", ".receipt-test-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  await cp(source, path.join(root, "scripts"), { recursive: true, filter: file => !file.endsWith(".test.mjs") });
  await writeFile(path.join(root, "start.mjs"), [
    'import { WhatsAppRuntime } from "./scripts/runtime.mjs";',
    'import { EventEmitter } from "node:events";',
    'import { existsSync, writeFileSync } from "node:fs";',
    'WhatsAppRuntime.prototype.start = () => { throw Error("Real connections disabled"); };',
    'import { recordStatusUpdates } from "./scripts/send-receipts.mjs";',
    'let refreshCount = 0;',
    'WhatsAppRuntime.prototype.ensureConnected = async function () {',
    '  const status = ++refreshCount === 1 ? 3 : 4;',
    '  if (existsSync("dispatch")) {',
    '    const updates = [{key:{id:"fake1",fromMe:true},update:{status}}];',
    '    setTimeout(() => recordStatusUpdates(this.paths.accountDir, updates), 850).unref();',
    '  }',
    '  return {',
    '  ev: new EventEmitter(), ws: new EventEmitter(),',
    '  onWhatsApp: async jid => [{ jid, exists: true }],',
    '  sendMessage: async function () {',
    '    writeFileSync("dispatch", "one", {flag:"wx"});',
    '    this.ws.emit("CB:ack,class:message", {tag:"ack",attrs:{id:"fake1",class:"message"}});',
    '    return { key: { id:"fake1" } };',
    '  }',
    '  };',
    '};',
    'await import("./scripts/mcp-server.mjs");'
  ].join("\n"));

  async function connect() {
    const client = new Client({ name: "offline-test", version: "1" });
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: ["start.mjs"], cwd: root,
      env: { HOME: root, CODEX_HOME: root, USERPROFILE: root }
    }));
    return client;
  }
  const input = { name: "whatsapp_send_message", arguments: { chatId: "19995550123@s.whatsapp.net", text: "test" } };
  const first = await connect();
  let receiptId;
  try {
    const response = await first.callTool(input);
    const output = response.content[0].text;
    assert.match(output, /fake1 \(server_ack\)/);
    receiptId = output.match(/receipt: (\S+)/)[1];
  } finally {
    await first.close();
  }
  const next = await connect();
  try {
    const status = await next.callTool({ name: "whatsapp_send_status", arguments: { receiptId } });
    assert.match(status.content[0].text, /status: sent/);
    const duplicate = await next.callTool(input);
    assert.match(duplicate.content[0].text, /Duplicate blocked/);
    assert.match(duplicate.content[0].text, /fake1/);
    const refresh = () => next.callTool({ name: "whatsapp_send_status", arguments: { receiptId, refresh: true } });
    assert.match((await refresh()).content[0].text, /fake1 \(delivery_ack\)/);
    assert.match((await refresh()).content[0].text, /fake1 \(read\)/);
  } finally {
    await next.close();
  }
});
