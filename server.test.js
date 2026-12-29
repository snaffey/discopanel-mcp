// Runs the real MCP server against a fake DiscoPanel that rejects any request
// whose method, field names, types or enum values are not in the official API schema.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { parse } from "yaml";

const SPEC_URL = "https://docs.discopanel.app/schemav1.yaml";
const TOKEN = "dp_test";
let spec, http, client, base;
let gate = false; // simulates a login page in front of the panel
const seen = [];
const problems = [];

const b64 = (s) => Buffer.from(s).toString("base64");
const S = { id: "s1", name: "Survival", status: "SERVER_STATUS_RUNNING", modLoader: "MOD_LOADER_PAPER", mcVersion: "1.21.4", maxPlayers: 20, port: 25566, favicon: "x".repeat(500) };
const replies = {
  "ServerService/ListServers": { servers: [S, { id: "s2", name: "Dup" }, { id: "s3", name: "dup" }] },
  "ServerService/GetServer": { server: S },
  "ServerService/CreateServer": { server: S },
  "ServerService/UpdateServer": { server: S },
  "ServerService/GetNextAvailablePort": { port: 25570 },
  "ServerService/GetServerLogs": { logs: [{ message: "Done!" }, { message: "Steve joined" }] },
  "ServerService/SendCommand": { success: true, output: "ok" },
  "SupportService/GetVersionStatus": { currentVersion: "v3.0.1" },
  "AuthService/GetCurrentUser": { user: { username: "admin" } },
  "PropertiesService/GetServerProperties": { categories: [{ name: "A", properties: [
    { key: "difficulty", value: "hard", type: "select" }, { key: "rconPassword", value: "s3cret", type: "password" }, { key: "empty" }] }] },
  "FileService/ListFiles": { files: [{ path: "a.txt", size: "3" }] },
  "FileService/GetFile": { content: b64("olá") },
  "ModuleService/ListModules": { modules: [{ id: "m1", name: "Doctor", status: "MODULE_STATUS_RUNNING" }] },
  "TaskService/ListTasks": { tasks: [{ id: "t1", name: "Backup", server: S }] },
};

function check(schema, value, where) {
  if (schema?.$ref) schema = spec.components.schemas[schema.$ref.split("/").pop()];
  if (!schema) return;
  if (schema.enum && !schema.enum.includes(value)) problems.push(`${where}: ${value} is not in the enum`);
  if (schema.properties && value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (!schema.properties[k]) problems.push(`${where}.${k}: unknown field`);
      else check(schema.properties[k], v, `${where}.${k}`);
    }
  }
  const type = Array.isArray(value) ? "array" : Number.isInteger(value) ? "integer" : typeof value;
  const types = [schema.type].flat();
  if (schema.type && !types.includes(type)) problems.push(`${where}: ${type}, expected ${types}`);
  if (type === "array") value.forEach((v) => check(schema.items, v, `${where}[]`));
}

before(async () => {
  spec = parse(await (await fetch(SPEC_URL)).text());
  http = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const send = (status, data, headers = {}) => { res.writeHead(status, { "Content-Type": "application/json", ...headers }); res.end(JSON.stringify(data)); };
      if (gate && req.headers["x-key"] !== "k1") return send(302, {}, { Location: "https://login.example.com" });
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { code: "unauthenticated", message: "no" });
      const method = req.url.replace("/discopanel.v1.", "");
      const body = JSON.parse(raw);
      seen.push({ method, body });
      const op = spec.paths[req.url]?.post;
      if (!op) { problems.push(`${method}: not in the schema`); return send(404, { code: "unimplemented", message: method }); }
      check(op.requestBody?.content["application/json"].schema, body, method);
      send(200, replies[method] || {});
    });
  });
  await new Promise((r) => http.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${http.address().port}`;
  client = await connect(TOKEN);
});
after(async () => { await client?.close(); http?.close(); });

async function connect(token, extra = {}) {
  const c = new Client({ name: "test", version: "1" });
  await c.connect(new StdioClientTransport({
    command: process.execPath, args: [new URL("./server.js", import.meta.url).pathname.replace(/^\/([A-Z]:)/, "$1")],
    env: { ...process.env, DISCOPANEL_URL: base, DISCOPANEL_TOKEN: token, DISCOPANEL_PROXY_HEADER: "", ...extra }, stderr: "ignore",
  }));
  return c;
}
const use = async (name, args = {}, c = client) => {
  const r = await c.callTool({ name, arguments: args });
  return { error: !!r.isError, text: r.content[0].text };
};
const last = (method) => seen.filter((x) => x.method === method).at(-1)?.body;
const s = { server: "survival" };

const calls = {
  discopanel_status: {}, discopanel_list_servers: { stats: true }, discopanel_get_server: s, discopanel_get_logs: s,
  discopanel_health_report: s, discopanel_manage_server: { ...s, action: "restart" },
  discopanel_send_command: { ...s, command: "/list" },
  discopanel_create_server: { name: "New", mcVersion: "1.21.4", loader: "neoforge", memoryMb: 4096, maxPlayers: 10, autoStart: true, startNow: false, description: "d", modpackId: "p", modpackVersionId: "v" },
  discopanel_update_server: { ...s, name: "X", loader: "auto curseforge", memoryMb: 2048 },
  discopanel_delete_server: { ...s, confirmName: "Survival" },
  discopanel_get_properties: s, discopanel_update_properties: { ...s, updates: { difficulty: "easy", pvp: true, n: 3 } },
  discopanel_get_routing: s, discopanel_list_files: s, discopanel_read_file: { ...s, path: "a.txt" },
  discopanel_write_file: { ...s, path: "a.txt", content: "olá" }, discopanel_list_mods: s,
  discopanel_search_modpacks: { query: "cobblemon", gameVersion: "1.21.1", loader: "fabric", indexer: "modrinth", page: 1 },
  discopanel_list_modules: {}, discopanel_get_module_logs: { module: "doctor" },
  discopanel_manage_module: { module: "Doctor", action: "recreate" }, discopanel_list_tasks: s,
  discopanel_run_task: { ...s, task: "backup" }, discopanel_list_backups: s,
  discopanel_restore_backup: { ...s, fileName: "w.tar.gz" },
  discopanel_find_endpoints: { query: "create task", details: true },
  discopanel_api_request: { method: "UserService/ListUsers" },
};

test("every tool works and only sends requests the API schema accepts", async () => {
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), Object.keys(calls).sort());
  for (const [name, args] of Object.entries(calls)) {
    const r = await use(name, args);
    assert.equal(r.error, false, `${name}: ${r.text}`);
  }
  for (const action of ["start", "stop", "restart", "recreate"]) {
    await use("discopanel_manage_server", { ...s, action });
    await use("discopanel_manage_module", { module: "Doctor", action });
  }
  assert.deepEqual(problems, []);
});

test("values are converted correctly", async () => {
  assert.equal(last("ServerService/SendCommand").command, "list");
  assert.equal(last("ServerService/CreateServer").port, 25570);
  assert.equal(last("ServerService/CreateServer").modLoader, "MOD_LOADER_NEOFORGE");
  assert.equal(last("ServerService/UpdateServer").modLoader, "MOD_LOADER_AUTO_CURSEFORGE");
  assert.deepEqual(last("PropertiesService/UpdateServerProperties").updates, { difficulty: "easy", pvp: "true", n: "3" });
  assert.equal(last("FileService/UpdateFile").content, b64("olá"));
  assert.equal((await use("discopanel_read_file", { ...s, path: "a.txt" })).text, "olá");
  assert.doesNotMatch((await use("discopanel_get_logs", { ...s, search: "steve" })).text, /Done/);
  assert.match((await use("discopanel_find_endpoints", { query: "create task", details: true })).text, /TASK_TYPE_BACKUP/);
});

test("passwords are hidden", async () => {
  const { text } = await use("discopanel_get_properties", s);
  assert.doesNotMatch(text, /s3cret/);
  assert.match(text, /hard/);
});

test("mistakes never reach the wrong server", async () => {
  const count = () => seen.filter((x) => x.method === "ServerService/DeleteServer").length;
  const n = count();
  assert.match((await use("discopanel_delete_server", { ...s, confirmName: "survival" })).text, /Nothing deleted/);
  assert.match((await use("discopanel_delete_server", { server: "Surv", confirmName: "Surv" })).text, /No server called/);
  assert.match((await use("discopanel_delete_server", { server: "Dup", confirmName: "Dup" })).text, /Several servers/);
  assert.equal(count(), n);
  assert.equal((await use("discopanel_api_request", { method: "../x" }).catch(() => ({ error: true }))).error, true);
});

test("bad token, missing token and login pages give clear errors", async () => {
  for (const [token, expected] of [["dp_wrong", /invalid or expired token/], [" ", /DISCOPANEL_TOKEN is not set/]]) {
    const c = await connect(token);
    assert.match((await use("discopanel_list_servers", {}, c)).text, expected);
    await c.close();
  }
  gate = true;
  assert.match((await use("discopanel_list_servers")).text, /login page/);
  const c = await connect(TOKEN, { DISCOPANEL_PROXY_HEADER: "X-Key: k1" });
  assert.equal((await use("discopanel_list_servers", {}, c)).error, false);
  await c.close();
  gate = false;
});
