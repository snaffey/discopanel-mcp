#!/usr/bin/env node
// MCP server for DiscoPanel (https://github.com/discohaus/discopanel).
// Talks to the DiscoPanel API (Connect protocol, JSON over POST) with an API token (Bearer).
//
// Environment variables (also read from a .env file next to this script):
//   DISCOPANEL_URL           Address of the panel, e.g. http://localhost:8080
//   DISCOPANEL_TOKEN         API token created on the Profile page (starts with dp_)
//   DISCOPANEL_PROXY_HEADER  (optional) extra header a reverse proxy asks for, as "Name: value"
//   DISCOPANEL_INSECURE_TLS  "1" to accept self-signed certificates (local network only)
//   DISCOPANEL_OPENAPI_URL   (optional) where to download the API schema from

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { parse as parseYaml } from "yaml";
import { readFileSync, writeFileSync, existsSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
// Variables set by the MCP client win over the ones in .env
if (existsSync(join(here, ".env"))) process.loadEnvFile(join(here, ".env"));

const BASE_URL = (process.env.DISCOPANEL_URL || "").trim().replace(/\/+$/, "");
const TOKEN = (process.env.DISCOPANEL_TOKEN || "").trim();
const [, PROXY_NAME, PROXY_VALUE] = (process.env.DISCOPANEL_PROXY_HEADER || "").match(/^\s*([\w-]+)\s*:\s*(.+?)\s*$/) || [];
const MAX_TEXT = 60_000;
const SLOW = 15 * 60_000; // starting or creating a server may pull a Docker image

if (process.env.DISCOPANEL_INSECURE_TLS === "1") {
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  console.error("[discopanel-mcp] Warning: TLS verification disabled (DISCOPANEL_INSECURE_TLS=1).");
}

// ---------- API schema (for endpoint search) ----------
// The schema belongs to the DiscoPanel project and is not shipped with this package:
// it is downloaded from the official docs site and cached for 7 days.
const SPEC_URL = process.env.DISCOPANEL_OPENAPI_URL || "https://docs.discopanel.app/schemav1.yaml";
const SPEC_CACHE = join(here, "openapi.cache.json");
const SPEC_MAX_AGE = 7 * 24 * 3600 * 1000;

let spec = null;
async function getSpec() {
  if (spec) return spec;
  const cached = existsSync(SPEC_CACHE);
  if (cached && Date.now() - statSync(SPEC_CACHE).mtimeMs < SPEC_MAX_AGE) {
    return (spec = JSON.parse(readFileSync(SPEC_CACHE, "utf8")));
  }
  try {
    const res = await fetch(SPEC_URL, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const doc = parseYaml(await res.text());
    if (!doc?.paths) throw new Error("not an OpenAPI document");
    spec = doc;
    try { writeFileSync(SPEC_CACHE, JSON.stringify(doc), "utf8"); } catch { /* read-only folder */ }
  } catch (err) {
    if (!cached) throw new Error(`Could not download the API schema from ${SPEC_URL}: ${err.message}`);
    spec = JSON.parse(readFileSync(SPEC_CACHE, "utf8")); // a stale cache beats nothing
  }
  return spec;
}

// ---------- HTTP client ----------
async function call(method, body = {}, timeoutMs = 60_000) {
  if (!BASE_URL) throw new Error("DISCOPANEL_URL is not set.");
  if (!TOKEN) throw new Error("DISCOPANEL_TOKEN is not set. Create an API token on your Profile page in DiscoPanel.");

  const url = `${BASE_URL}/discopanel.v1.${method}`;
  let res, text;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: {
        ...(PROXY_NAME && { [PROXY_NAME]: PROXY_VALUE }),
        Authorization: `Bearer ${TOKEN}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(body),
      redirect: "manual", // never forward the token to a login page
      signal: AbortSignal.timeout(timeoutMs),
    });
    text = await res.text();
  } catch (err) {
    if (err.name === "TimeoutError") {
      throw new Error(`No answer to ${method} after ${timeoutMs / 1000}s. It may still be running: check the state before repeating it.`);
    }
    throw new Error(`Could not connect to ${BASE_URL}: ${err?.cause?.code || err?.cause?.message || err.message}`);
  }

  if (res.status >= 300 && res.status < 400) {
    throw new Error(
      "The request was redirected, so a login page in front of DiscoPanel (e.g. Cosmos authentication) is blocking the API. Check DISCOPANEL_PROXY_HEADER, or point DISCOPANEL_URL at an address that reaches the panel directly."
    );
  }

  let data;
  try { data = JSON.parse(text); } catch { data = undefined; }

  if (!res.ok) {
    const hint =
      data?.code === "unauthenticated" || res.status === 401 ? " (invalid or expired token)" :
      data?.code === "permission_denied" || res.status === 403 ? " (the token's user lacks permission for this action)" : "";
    const msg = data ? [data.code, data.message].filter(Boolean).join(": ") : text;
    throw new Error(`DiscoPanel returned ${res.status}${hint}: ${String(msg).slice(0, 2000)}`);
  }
  if (data === undefined) throw new Error(`${BASE_URL} did not answer with JSON. Is DISCOPANEL_URL the address of DiscoPanel?`);
  return data;
}

// ---------- helpers ----------
function ok(value) {
  let text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  if (text.length > MAX_TEXT) {
    text = text.slice(0, MAX_TEXT) + `\n\n[… response truncated: ${text.length} characters in total]`;
  }
  return { content: [{ type: "text", text }] };
}

const run = (fn) => async (args) => {
  try {
    return ok(await fn(args || {}));
  } catch (err) {
    return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
  }
};

// Exact ID or name only, so an action never lands on a server that merely looks similar
function pick(list, wanted, kind) {
  const byId = list.find((x) => x.id === wanted);
  if (byId) return byId;
  const hits = list.filter((x) => (x.name || "").toLowerCase() === wanted.trim().toLowerCase());
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) throw new Error(`Several ${kind}s are called "${wanted}". Use the ID: ${hits.map((x) => x.id).join(", ")}`);
  throw new Error(`No ${kind} called "${wanted}". Available: ${list.map((x) => x.name).join(", ") || "none"}`);
}

const listServers = async (fullStats = false) => (await call("ServerService/ListServers", { fullStats })).servers || [];
const serverId = async (server) => pick(await listServers(), server, "server").id;
const listModules = async (body = {}) => (await call("ModuleService/ListModules", body)).modules || [];

const short = (value, prefix) => (value || "").replace(prefix, "").toLowerCase() || undefined;

function summarizeServer(s) {
  return {
    id: s.id,
    name: s.name,
    status: short(s.status, "SERVER_STATUS_"),
    loader: short(s.modLoader, "MOD_LOADER_"),
    mcVersion: s.mcVersion,
    players: `${s.playersOnline || 0}/${s.maxPlayers || 0}`,
    port: s.port,
    hostnames: s.proxyHostnames,
    memoryLimitMb: s.memory,
    cpuPercent: s.cpuPercent,
    tps: s.tps,
    autoStart: s.autoStart || false,
    modpackUpdate: s.modpackUpdateVersionName || undefined,
  };
}

const formatLogs = (r) =>
  (r.logs || []).map((l) => [l.timestamp, l.message].filter(Boolean).join(" ")).join("\n") || "No log lines.";

const SERVER = z.string().min(1).describe("Server name (exact) or ID");
const TAIL = z.number().int().min(1).max(5000).optional().describe("Number of lines (default 200)");
const LOADER = z.string().describe("vanilla, paper, purpur, folia, spigot, fabric, quilt, forge, neoforge, modrinth, auto_curseforge…");
const loaderEnum = (l) => l && "MOD_LOADER_" + l.trim().toUpperCase().replace(/^MOD_LOADER_/, "").replace(/[\s-]+/g, "_");

const server = new McpServer({ name: "discopanel", version: "1.0.0" });

const READ = { readOnlyHint: true, openWorldHint: true };
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
const DANGER = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };

const tool = (name, title, description, annotations, inputSchema, fn) =>
  server.registerTool(name, { title, description, inputSchema, annotations }, run(fn));

// ---------- servers ----------
tool("discopanel_status", "Panel status",
  "Overview of DiscoPanel: version, available update, logged-in user and Minecraft servers with their state.",
  READ, {},
  async () => {
    // Version and user are extras: a limited token may not be allowed to read them
    const [servers, version, me] = await Promise.all([
      listServers(),
      call("SupportService/GetVersionStatus").catch((e) => ({ error: e.message })),
      call("AuthService/GetCurrentUser").catch((e) => ({ error: e.message })),
    ]);
    return {
      version: version.error ? version : {
        current: version.currentVersion,
        latest: version.latestVersion,
        updateAvailable: version.updateAvailable || false,
      },
      user: me.error ? me : me.user?.username,
      servers: servers.map(summarizeServer),
    };
  });

tool("discopanel_list_servers", "List Minecraft servers",
  "List the Minecraft servers with state, version, players, port and memory.",
  READ, { stats: z.boolean().optional().describe("Refresh live state and usage (slower)") },
  async ({ stats }) => (await listServers(stats)).map(summarizeServer));

tool("discopanel_get_server", "Server details",
  "Full details of a Minecraft server: configuration, live usage, players, ports and modpack.",
  READ, { server: SERVER },
  async ({ server: s }) => {
    const { favicon, ...rest } = (await call("ServerService/GetServer", { id: await serverId(s) })).server || {};
    return rest;
  });

tool("discopanel_get_logs", "Server console log",
  "Read a Minecraft server's console, optionally only the lines containing some text.",
  READ, { server: SERVER, tail: TAIL, search: z.string().optional().describe("Only lines containing this text") },
  async ({ server: s, tail = 200, search }) => {
    const r = await call("ServerService/GetServerLogs", { id: await serverId(s), tail });
    if (search) r.logs = (r.logs || []).filter((l) => (l.message || "").toLowerCase().includes(search.toLowerCase()));
    return formatLogs(r);
  });

tool("discopanel_health_report", "Server health report",
  "DiscoPanel's own diagnosis of a server: performance, crashes, configuration and missing mod dependencies.",
  READ, { server: SERVER },
  async ({ server: s }) => call("ServerService/GetServerPerformanceReport", { id: await serverId(s) }));

tool("discopanel_manage_server", "Start, stop or restart a server",
  "Run an action on a Minecraft server: start, stop, restart or recreate (rebuilds the container; the world is kept). Stopping disconnects the players.",
  DANGER, { server: SERVER, action: z.enum(["start", "stop", "restart", "recreate"]) },
  async ({ server: s, action }) => {
    const method = { start: "StartServer", stop: "StopServer", restart: "RestartServer", recreate: "RecreateServer" }[action];
    return call(`ServerService/${method}`, { id: await serverId(s) }, SLOW);
  });

tool("discopanel_send_command", "Run a console command",
  "Run a command in a Minecraft server's console, without the leading slash (e.g. 'list', 'say hello', 'whitelist add Steve').",
  DANGER, { server: SERVER, command: z.string().min(1) },
  async ({ server: s, command }) => {
    const r = await call("ServerService/SendCommand", { id: await serverId(s), command: command.replace(/^\//, "") });
    if (!r.success) throw new Error(`The command failed: ${r.error || r.output || "no details"}`);
    return r.output || "Command sent (no output).";
  });

const serverFields = {
  description: z.string().optional(),
  mcVersion: z.string().optional().describe("Minecraft version, e.g. 1.21.4"),
  loader: LOADER.optional(),
  memoryMb: z.number().int().min(512).optional().describe("Container memory limit in MB"),
  maxPlayers: z.number().int().min(1).optional(),
  port: z.number().int().min(1).max(65535).optional().describe("Direct host port; leave out for servers using a proxy hostname"),
  autoStart: z.boolean().optional().describe("Start together with DiscoPanel"),
  modpackId: z.string().optional().describe("ID from discopanel_search_modpacks"),
  modpackVersionId: z.string().optional(),
};
const serverBody = ({ loader, memoryMb, ...rest }) => ({ ...rest, modLoader: loaderEnum(loader), memory: memoryMb });

tool("discopanel_create_server", "Create a Minecraft server",
  "Create a Minecraft server. Give a proxy hostname (players join by that name on the shared port) or a port of its own; with neither, the next free port is used.",
  WRITE,
  {
    name: z.string().min(1),
    ...serverFields,
    hostnames: z.array(z.string()).optional().describe("Proxy hostnames, e.g. ['survival.example.com']"),
    startNow: z.boolean().optional().describe("Start it right after creating it"),
  },
  async ({ hostnames, startNow, ...rest }) => {
    const body = { ...serverBody(rest), proxyHostnames: hostnames, startImmediately: startNow };
    if (!hostnames?.length && !body.port) body.port = (await call("ServerService/GetNextAvailablePort")).port;
    return summarizeServer((await call("ServerService/CreateServer", body, SLOW)).server || {});
  });

tool("discopanel_update_server", "Change a server",
  "Change a Minecraft server's settings; fields left out stay as they are, except that changing the memory resets custom JVM heap limits. Changing version, loader, memory, players, port or modpack recreates the container, and a different version or loader can damage an existing world: make a backup first.",
  DANGER, { server: SERVER, name: z.string().optional().describe("New name"), ...serverFields },
  async ({ server: s, ...rest }) =>
    summarizeServer((await call("ServerService/UpdateServer", { id: await serverId(s), ...serverBody(rest) }, SLOW)).server || {}));

tool("discopanel_delete_server", "Delete a server",
  "Permanently delete a Minecraft server AND its files, world included. This cannot be undone. 'confirmName' must repeat the server's exact name.",
  DANGER, { server: SERVER, confirmName: z.string().describe("The server's exact name, as confirmation") },
  async ({ server: s, confirmName }) => {
    const found = pick(await listServers(), s, "server");
    if (found.name !== confirmName) throw new Error(`Nothing deleted: confirmName does not match the name "${found.name}".`);
    await call("ServerService/DeleteServer", { id: found.id }, SLOW);
    return `Server "${found.name}" deleted.`;
  });

// ---------- settings and routing ----------
tool("discopanel_get_properties", "Server properties",
  "Read a server's settings (difficulty, whitelist, view distance, JVM…). By default only those with a value; passwords are hidden.",
  READ,
  {
    server: SERVER,
    filter: z.string().optional().describe("Text to look for in the key, label or description"),
    all: z.boolean().optional().describe("Include settings without a value"),
  },
  async ({ server: s, filter, all }) => {
    const { categories = [] } = await call("PropertiesService/GetServerProperties", { serverId: await serverId(s) });
    const f = filter?.toLowerCase();
    return categories
      .map((c) => ({
        category: c.name,
        properties: (c.properties || [])
          .filter((p) => (all || f || p.value) && (!f || [p.key, p.label, p.description].join(" ").toLowerCase().includes(f)))
          .map((p) => ({
            key: p.key,
            value: p.type === "password" && p.value ? "(hidden)" : p.value,
            default: p.defaultValue,
            type: p.type,
            options: p.options,
            description: p.description,
          })),
      }))
      .filter((c) => c.properties.length);
  });

tool("discopanel_update_properties", "Change server properties",
  "Change server settings by key (see discopanel_get_properties). Applying them may restart a running server.",
  DANGER,
  { server: SERVER, updates: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).describe("e.g. { \"difficulty\": \"hard\" }") },
  async ({ server: s, updates }) => {
    await call("PropertiesService/UpdateServerProperties", {
      serverId: await serverId(s),
      updates: Object.fromEntries(Object.entries(updates).map(([k, v]) => [k, String(v)])),
    }, SLOW);
    return `Updated: ${Object.keys(updates).join(", ")}`;
  });

tool("discopanel_get_routing", "Server address",
  "How players reach a server: proxy hostnames, listener and port.",
  READ, { server: SERVER },
  async ({ server: s }) => call("ProxyService/GetServerRouting", { serverId: await serverId(s) }));

// ---------- files ----------
tool("discopanel_list_files", "List server files",
  "List a folder inside a Minecraft server's data directory.",
  READ, { server: SERVER, path: z.string().optional().describe("Relative path, e.g. 'plugins' (default: root)") },
  async ({ server: s, path = "" }) => {
    const { files = [] } = await call("FileService/ListFiles", { serverId: await serverId(s), path });
    return files.map((f) => ({ path: f.path, type: f.isDir ? "folder" : "file", size: f.isDir ? undefined : Number(f.size || 0) }));
  });

tool("discopanel_read_file", "Read a server file",
  "Read a text file from a Minecraft server (configs, logs, crash reports). Config files can hold secrets.",
  READ, { server: SERVER, path: z.string().min(1).describe("Relative path, e.g. 'server.properties'") },
  async ({ server: s, path }) => {
    const { content = "" } = await call("FileService/GetFile", { serverId: await serverId(s), path });
    const bytes = Buffer.from(content, "base64");
    if (bytes.includes(0)) throw new Error(`${path} is a binary file (${bytes.length} bytes).`);
    return bytes.toString("utf8") || "(empty file)";
  });

tool("discopanel_write_file", "Write a server file",
  "Create a text file in a Minecraft server or replace its WHOLE content. Read it first and send the full text.",
  DANGER, { server: SERVER, path: z.string().min(1), content: z.string() },
  async ({ server: s, path, content }) => {
    await call("FileService/UpdateFile", { serverId: await serverId(s), path, content: Buffer.from(content, "utf8").toString("base64") });
    return `Saved ${path}.`;
  });

// ---------- mods, modpacks, modules ----------
tool("discopanel_list_mods", "List mods and plugins",
  "List the mods or plugins installed on a Minecraft server.",
  READ, { server: SERVER },
  async ({ server: s }) => {
    const { mods = [] } = await call("ModService/ListMods", { serverId: await serverId(s) });
    return mods.map((m) => ({ id: m.id, name: m.displayName, version: m.version, file: m.fileName, enabled: m.enabled || false }));
  });

tool("discopanel_search_modpacks", "Search modpacks",
  "Search modpacks on Modrinth or CurseForge. The IDs work in discopanel_create_server.",
  READ,
  {
    query: z.string(),
    gameVersion: z.string().optional().describe("e.g. 1.20.1"),
    loader: z.string().optional().describe("e.g. fabric, forge"),
    indexer: z.enum(["modrinth", "fuego"]).optional().describe("modrinth, or fuego for CurseForge"),
    page: z.number().int().min(1).optional(),
  },
  async ({ query, gameVersion, loader, indexer, page }) => {
    const r = await call("ModpackService/SearchModpacks", { query, gameVersion, modLoader: loader, indexer, page, pageSize: 20 });
    return {
      total: r.total || 0,
      modpacks: (r.modpacks || []).map((m) => ({
        id: m.id, name: m.name, indexer: m.indexer, summary: m.summary, mcVersion: m.mcVersion,
        recommendedRamMb: m.recommendedRam, downloads: m.downloadCount, url: m.websiteUrl,
      })),
    };
  });

tool("discopanel_list_modules", "List modules",
  "List modules (Doctor, Geyser, BlueMap…) with their state and addresses.",
  READ, {},
  async () => (await listModules({ fullStats: true })).map((m) => ({
    id: m.id, name: m.name, server: m.serverName, template: m.templateName,
    status: short(m.status, "MODULE_STATUS_"), urls: m.accessUrls,
  })));

tool("discopanel_get_module_logs", "Module log",
  "Read a module's log.",
  READ, { module: z.string().min(1).describe("Module name (exact) or ID"), tail: TAIL },
  async ({ module, tail = 200 }) =>
    formatLogs(await call("ModuleService/GetModuleLogs", { id: pick(await listModules(), module, "module").id, tail })));

tool("discopanel_manage_module", "Start, stop or restart a module",
  "Run an action on a module: start, stop, restart or recreate.",
  DANGER,
  { module: z.string().min(1).describe("Module name (exact) or ID"), action: z.enum(["start", "stop", "restart", "recreate"]) },
  async ({ module, action }) => {
    const method = { start: "StartModule", stop: "StopModule", restart: "RestartModule", recreate: "RecreateModule" }[action];
    return call(`ModuleService/${method}`, { id: pick(await listModules(), module, "module").id }, SLOW);
  });

// ---------- tasks and backups ----------
const listTasks = async (id) => (await call("TaskService/ListTasks", { serverId: id })).tasks || [];

tool("discopanel_list_tasks", "List scheduled tasks",
  "List a server's scheduled tasks (backups, restarts, commands) with their schedule and last run.",
  READ, { server: SERVER },
  async ({ server: s }) => (await listTasks(await serverId(s))).map(({ server: _, ...t }) => t));

tool("discopanel_run_task", "Run a task now",
  "Run one of a server's existing tasks immediately, for example its backup task.",
  DANGER, { server: SERVER, task: z.string().min(1).describe("Task name (exact) or ID") },
  async ({ server: s, task }) =>
    call("TaskService/TriggerTask", { id: pick(await listTasks(await serverId(s)), task, "task").id }));

tool("discopanel_list_backups", "List backups",
  "List a server's world backups, newest first.",
  READ, { server: SERVER },
  async ({ server: s }) => (await call("ServerService/ListBackups", { id: await serverId(s) })).backups || []);

tool("discopanel_restore_backup", "Restore a backup",
  "Restore a world backup onto a STOPPED server. This replaces the current world.",
  DANGER, { server: SERVER, fileName: z.string().min(1).describe("File name from discopanel_list_backups") },
  async ({ server: s, fileName }) => call("ServerService/RestoreBackup", { id: await serverId(s), fileName }, SLOW));

// ---------- everything else ----------
const refName = (schema) => schema?.$ref?.split("/").pop();

// Request definition plus the messages and enums it uses
function definitions(s, root) {
  const out = {};
  const queue = [root];
  while (queue.length && Object.keys(out).length < 25) {
    const name = queue.shift();
    if (!name || out[name]) continue;
    out[name] = s.components.schemas[name];
    for (const [, ref] of JSON.stringify(out[name] ?? {}).matchAll(/"\$ref":"#\/components\/schemas\/([^"]+)"/g)) queue.push(ref);
  }
  return out;
}

tool("discopanel_find_endpoints", "Search API endpoints",
  "Search the DiscoPanel API schema (about 150 methods: users, roles, proxy listeners, tasks, uploads, module templates, settings…). Use it before discopanel_api_request.",
  READ,
  {
    query: z.string().describe("Words to look for in the method or description (e.g. 'create task', 'proxy listener')"),
    details: z.boolean().optional().describe("Include the request body schema (first 5 results)"),
  },
  async ({ query, details }) => {
    const s = await getSpec();
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const out = [];
    for (const [path, ops] of Object.entries(s.paths)) {
      if (!path.startsWith("/discopanel.v1.") || !ops.post) continue;
      const method = path.replace("/discopanel.v1.", "");
      if (!words.every((w) => `${method} ${ops.post.description || ""}`.toLowerCase().includes(w))) continue;
      const item = { method, description: ops.post.description || ops.post.summary };
      if (details && out.length < 5) item.body = definitions(s, refName(ops.post.requestBody?.content?.["application/json"]?.schema));
      out.push(item);
    }
    return out.length ? out.slice(0, 60) : "No method found. Try other words.";
  });

tool("discopanel_api_request", "Raw DiscoPanel API request",
  "Call any DiscoPanel API method, e.g. method 'TaskService/CreateTask' with a JSON body in camelCase. Use discopanel_find_endpoints to discover methods and bodies. Methods here can change or delete anything the token is allowed to.",
  DANGER,
  {
    method: z.string().regex(/^[A-Za-z]+Service\/[A-Za-z]+$/, "Use the form Service/Method, e.g. ServerService/ListServers"),
    body: z.record(z.string(), z.any()).optional().describe("JSON request body"),
    timeoutSeconds: z.number().int().min(5).max(1800).optional(),
  },
  async ({ method, body, timeoutSeconds }) => call(method, body, (timeoutSeconds || 60) * 1000));

await server.connect(new StdioServerTransport());
console.error(`[discopanel-mcp] Ready. DiscoPanel: ${BASE_URL || "(DISCOPANEL_URL missing)"}`);
