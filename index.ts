import OAuthProvider, { type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { McpAgent } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import * as acorn from "acorn";

interface Env {
  OAUTH_PROVIDER: OAuthHelpers;
  OAUTH_KV: KVNamespace;
  MCP_OBJECT: DurableObjectNamespace;
  BB_BASE_URL?: string; // default https://api.bots.business
  BB_AUTH_HEADER?: string; // default "Authorization"
  BB_AUTH_SCHEME?: string; // default "Bearer"; "" = send the raw key
  DOCS_BASE_URL?: string; // default https://help.bots.business
}
type Props = { apiKey: string };

// =====================================================================
// Bots.Business HTTP helpers (the API key comes from the connected user)
// =====================================================================
function bbFetch(
  env: Env,
  apiKey: string,
  method: string,
  path: string,
  query?: Record<string, unknown>,
  body?: unknown
) {
  const base = (env.BB_BASE_URL ?? "https://api.bots.business").replace(/\/$/, "");
  const url = new URL(base + path);
  for (const [k, v] of Object.entries(query ?? {})) {
    if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  }
  const headers: Record<string, string> = { Accept: "application/json" };
  const scheme = env.BB_AUTH_SCHEME ?? "Bearer";
  headers[env.BB_AUTH_HEADER ?? "Authorization"] = scheme ? `${scheme} ${apiKey}` : apiKey;
  const init: RequestInit = { method, headers };
  if (body !== undefined && method !== "GET" && method !== "DELETE") {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  return fetch(url.toString(), init);
}

const reply = (text: string, isError = false) => ({
  isError,
  content: [{ type: "text" as const, text }],
});

async function bb(
  env: Env,
  apiKey: string,
  method: string,
  path: string,
  query?: Record<string, unknown>,
  body?: unknown
) {
  const r = await bbFetch(env, apiKey, method, path, query, body);
  let t = await r.text();
  if (t.length > 50000) t = t.slice(0, 50000) + "\n…[truncated]";
  const hint =
    r.status === 404 || r.status === 405
      ? "\n(This path may differ from the real API. Use bb_request with the exact /v2 path from dev.bots.business.)"
      : "";
  return reply(`HTTP ${r.status}\n${t}${hint}`, !r.ok);
}

async function bbJson(
  env: Env,
  apiKey: string,
  method: string,
  path: string,
  query?: Record<string, unknown>,
  body?: unknown
) {
  const r = await bbFetch(env, apiKey, method, path, query, body);
  const text = await r.text();
  let json: any = text;
  try {
    json = JSON.parse(text);
  } catch {}
  return { ok: r.ok, status: r.status, json, text };
}

// The exact response shapes are not documented on the overview page, so be tolerant.
const toArray = (j: any): any[] =>
  Array.isArray(j) ? j
  : Array.isArray(j?.data) ? j.data
  : Array.isArray(j?.commands) ? j.commands
  : Array.isArray(j?.items) ? j.items
  : [];
const unwrap = (j: any) =>
  j && typeof j === "object" && !Array.isArray(j) && j.data && typeof j.data === "object" ? j.data : j;
const nameOf = (c: any): string | undefined => c?.command ?? c?.name;

async function mapPool<T, R>(items: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += n) {
    out.push(...(await Promise.all(items.slice(i, i + n).map(fn))));
  }
  return out;
}

// =====================================================================
// Code validation (BJS is JavaScript-based, so a JS parser catches syntax errors)
// =====================================================================
function validateCode(code: string): string | null {
  try {
    acorn.parse(code, {
      ecmaVersion: "latest",
      sourceType: "script",
      allowReturnOutsideFunction: true,
      allowAwaitOutsideFunction: true,
    });
    return null;
  } catch (e: any) {
    return String(e?.message ?? e); // acorn includes (line:column)
  }
}

// =====================================================================
// Docs helpers
// =====================================================================
async function docsFetch(env: Env, path: string): Promise<{ ok: boolean; text: string }> {
  const base = new URL(env.DOCS_BASE_URL ?? "https://help.bots.business");
  const u = new URL(path, base);
  if (u.host !== base.host) throw new Error("Only the configured docs host is allowed");
  const r = await fetch(u.toString(), { headers: { Accept: "text/markdown, text/html" } });
  let t = await r.text();
  if ((r.headers.get("content-type") ?? "").includes("html")) {
    t = t
      .replace(/<script[\s\S]*?<\/script>/gi, "")
      .replace(/<style[\s\S]*?<\/style>/gi, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s{2,}/g, " ")
      .trim();
  }
  if (t.length > 40000) t = t.slice(0, 40000) + "\n…[truncated]";
  return { ok: r.ok, text: t };
}

// =====================================================================
// Tool table: simple REST wrappers
//  verified = path is stated in the public docs overview; others follow REST naming
//  danger   = requires confirm=true
// =====================================================================
type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
interface Def {
  name: string;
  desc: string;
  method: Method;
  path: string;
  params?: Record<string, z.ZodTypeAny>;
  danger?: boolean;
  verified?: boolean;
}

const num = (d: string) => z.union([z.number(), z.string()]).describe(d);
const id = num("Bot ID");
const data = z
  .record(z.any())
  .optional()
  .describe("JSON body fields exactly as in the Bots.Business docs for this endpoint");
const page = z.number().optional().describe("Page number");

const TOOLS: Def[] = [
  // Account & plans
  { name: "get_user_details", desc: "Get current user details", method: "GET", path: "/v2/user" },
  { name: "get_payment_plan", desc: "Get current payment plan and limits", method: "GET", path: "/v2/user/payment_plan", verified: true },
  { name: "get_iteration_usage", desc: "Get iteration usage", method: "GET", path: "/v2/user/iterations" },
  { name: "toggle_ads", desc: "Turn ads ON/OFF to raise iteration limits", method: "POST", path: "/v2/user/iterations/toggle_ads", params: { data }, verified: true },
  { name: "get_linked_telegram_accounts", desc: "List linked Telegram accounts", method: "GET", path: "/v2/user/telegram_accounts" },
  { name: "get_cloud_plans", desc: "List cloud hosting plans", method: "GET", path: "/v2/clouds", verified: true },

  // Bots
  { name: "list_bots", desc: "List your bots", method: "GET", path: "/v2/bots", params: { page } },
  { name: "get_bot", desc: "Get one bot's details and running state", method: "GET", path: "/v2/bots/{id}", params: { id } },
  { name: "create_bot", desc: "Create a bot (e.g. name and BotFather token)", method: "POST", path: "/v2/bots", params: { data } },
  { name: "edit_bot", desc: "Edit a bot", method: "PUT", path: "/v2/bots/{id}", params: { id, data } },
  { name: "rename_bot", desc: "Change a bot's display name", method: "PUT", path: "/v2/bots/{id}", params: { id, name: z.string() } },
  { name: "delete_bot", desc: "Delete a bot permanently", method: "DELETE", path: "/v2/bots/{id}", params: { id }, danger: true },
  { name: "start_bot", desc: "Start a bot", method: "POST", path: "/v2/bots/{id}/start", params: { id } },
  { name: "stop_bot", desc: "Stop a bot", method: "POST", path: "/v2/bots/{id}/stop", params: { id } },
  { name: "clone_bot", desc: "Copy a whole bot into a new one", method: "POST", path: "/v2/bots/{id}/copy", params: { id, data } },
  { name: "start_csv_import", desc: "Start CSV import for a bot", method: "POST", path: "/v2/bots/{id}/csv_import_tasks", params: { id, data } },
  { name: "get_csv_import_status", desc: "CSV import task status", method: "GET", path: "/v2/bots/{id}/csv_import_tasks/{task_id}", params: { id, task_id: num("Task ID") } },
  { name: "git_export", desc: "Export bot to Git", method: "POST", path: "/v2/bots/{id}/git_export_tasks", params: { id, data }, verified: true },
  { name: "git_import", desc: "Import bot from Git (overwrites bot code)", method: "POST", path: "/v2/bots/{id}/git_import_tasks", params: { id, data }, danger: true, verified: true },
  { name: "get_installed_libraries", desc: "List libraries installed in a bot", method: "GET", path: "/v2/bots/{id}/libs", params: { id } },
  { name: "install_library", desc: "Install a library into a bot", method: "POST", path: "/v2/bots/{id}/libs", params: { id, data } },
  { name: "uninstall_library", desc: "Uninstall a library from a bot", method: "DELETE", path: "/v2/bots/{id}/libs/{lib_id}", params: { id, lib_id: num("Library ID") }, danger: true },
  { name: "get_errors", desc: "Recent runtime errors of a bot (command, message, line)", method: "GET", path: "/v2/bots/{id}/error_logs", params: { id, page } },
  { name: "clear_error_logs", desc: "Clear bot error logs", method: "DELETE", path: "/v2/bots/{id}/error_logs", params: { id }, danger: true },

  // Commands & folders
  { name: "list_commands", desc: "List commands of a bot", method: "GET", path: "/v2/bots/{id}/commands", params: { id, page } },
  { name: "get_command", desc: "Get one command with its source code", method: "GET", path: "/v2/bots/{id}/commands/{command_id}", params: { id, command_id: num("Command ID") } },
  { name: "save_command", desc: "Create a command. Code is syntax-checked first and refused if invalid", method: "POST", path: "/v2/bots/{id}/commands", params: { id, data } },
  { name: "update_command", desc: "Update a command. Code is syntax-checked first. Read the current code before changing it", method: "PUT", path: "/v2/bots/{id}/commands/{command_id}", params: { id, command_id: num("Command ID"), data } },
  { name: "delete_command", desc: "Delete a command", method: "DELETE", path: "/v2/bots/{id}/commands/{command_id}", params: { id, command_id: num("Command ID") }, danger: true },
  { name: "list_folders", desc: "List command folders", method: "GET", path: "/v2/bots/{id}/folders", params: { id } },
  { name: "create_folder", desc: "Create a command folder", method: "POST", path: "/v2/bots/{id}/folders", params: { id, data } },
  { name: "delete_folder", desc: "Delete a command folder", method: "DELETE", path: "/v2/bots/{id}/folders/{folder_id}", params: { id, folder_id: num("Folder ID") }, danger: true },

  // Broadcast
  { name: "get_broadcast_tasks", desc: "List broadcast tasks (progress/status)", method: "GET", path: "/v2/bots/{id}/broadcaster_tasks", params: { id, page }, verified: true },
  { name: "delete_broadcast_task", desc: "Delete a broadcast task", method: "DELETE", path: "/v2/bots/{id}/broadcaster_tasks/{task_id}", params: { id, task_id: num("Task ID") }, danger: true },
  { name: "pause_broadcast_task", desc: "Pause a broadcast task", method: "POST", path: "/v2/bots/{id}/broadcaster_tasks/{task_id}/pause", params: { id, task_id: num("Task ID") } },
  { name: "resume_broadcast_task", desc: "Resume a broadcast task", method: "POST", path: "/v2/bots/{id}/broadcaster_tasks/{task_id}/resume", params: { id, task_id: num("Task ID") } },

  // Chats
  { name: "get_chats", desc: "List private/group chats of a bot", method: "GET", path: "/v2/bots/{id}/chats", params: { id, page }, verified: true },
  { name: "block_chat", desc: "Block a chat", method: "POST", path: "/v2/bots/{id}/chats/{chat_id}/block", params: { id, chat_id: num("Chat ID") } },
  { name: "unblock_chat", desc: "Unblock a chat", method: "POST", path: "/v2/bots/{id}/chats/{chat_id}/unblock", params: { id, chat_id: num("Chat ID") } },

  // Properties
  { name: "get_properties", desc: "List bot properties", method: "GET", path: "/v2/bots/{id}/properties", params: { id, page } },
  { name: "delete_property", desc: "Delete a bot property", method: "DELETE", path: "/v2/bots/{id}/properties/{property_id}", params: { id, property_id: num("Property ID") }, danger: true },

  // Libraries, admin panel, store
  { name: "get_libraries", desc: "List available libraries", method: "GET", path: "/v2/libs" },
  { name: "get_admin_panels", desc: "List admin panels of a bot", method: "GET", path: "/v2/bots/{id}/admin_panels", params: { id } },
  { name: "update_admin_panel_values", desc: "Update admin panel values", method: "PUT", path: "/v2/bots/{id}/admin_panels", params: { id, data } },
  { name: "get_store_bots", desc: "List demo store collections/bots", method: "GET", path: "/v2/store/collections", verified: true },
  { name: "install_demo_bot", desc: "Install a demo bot from the store", method: "POST", path: "/v2/store/bots/{demo_id}/install", params: { demo_id: num("Demo bot ID"), data } },
];

// =====================================================================
// MCP agent
// =====================================================================
export class BBMcp extends McpAgent<Env, unknown, Props> {
  server = new McpServer({ name: "bots-business", version: "2.0.0" });

  async init() {
    const tool = (name: string, desc: string, shape: any, fn: (a: any) => Promise<any>) =>
      (this.server as any).tool(name, desc, shape, async (a: any) => {
        if (!this.props?.apiKey) return reply("Not connected: no Bots.Business API key.", true);
        return fn(a);
      });
    const key = () => this.props!.apiKey;

    // ---- generic REST wrappers ----
    for (const d of TOOLS) {
      const shape: Record<string, z.ZodTypeAny> = { ...(d.params ?? {}) };
      if (d.danger) {
        shape.confirm = z.boolean().describe("Must be true. Ask the user to confirm first.");
      }
      const desc =
        (d.danger ? "[DESTRUCTIVE] " : "") +
        d.desc +
        ` (${d.method} ${d.path}${d.verified ? "" : ", path unverified"})`;

      tool(d.name, desc, shape, async (args) => {
        if (d.danger && args.confirm !== true) {
          return reply("Refused: destructive action. Ask the user, then call again with confirm=true.", true);
        }
        const rest = { ...args };
        delete rest.confirm;
        let path = d.path;
        for (const m of d.path.matchAll(/\{(\w+)\}/g)) {
          path = path.replace(m[0], encodeURIComponent(String(rest[m[1]])));
          delete rest[m[1]];
        }
        const { data: extra, ...others } = rest;

        if ((d.name === "save_command" || d.name === "update_command") && typeof extra?.code === "string") {
          const err = validateCode(extra.code);
          if (err) return reply(`Not saved. The code has a syntax error: ${err}`, true);
        }
        if (d.method === "GET" || d.method === "DELETE") {
          return bb(this.env, key(), d.method, path, { ...(extra ?? {}), ...others });
        }
        return bb(this.env, key(), d.method, path, undefined, { ...(extra ?? {}), ...others });
      });
    }

    // ---- validate ----
    tool(
      "validate_code",
      "Syntax-check BJS/JavaScript command code before saving",
      { code: z.string() },
      async ({ code }) => {
        const err = validateCode(code);
        return err ? reply(`Syntax error: ${err}`, true) : reply("OK: no syntax errors found (runtime errors are not checked).");
      }
    );

    // ---- stats ----
    tool(
      "get_bot_stats",
      "Bot details, command count (first page) and first page of chats",
      { id },
      async ({ id }) => {
        const k = key();
        const [b, c, ch] = await Promise.all([
          bbJson(this.env, k, "GET", `/v2/bots/${encodeURIComponent(String(id))}`),
          bbJson(this.env, k, "GET", `/v2/bots/${encodeURIComponent(String(id))}/commands`),
          bbJson(this.env, k, "GET", `/v2/bots/${encodeURIComponent(String(id))}/chats`),
        ]);
        return reply(
          JSON.stringify(
            { bot: unwrap(b.json), commands_on_first_page: toArray(c.json).length, chats_first_page: ch.json },
            null,
            2
          )
        );
      }
    );

    // ---- export whole bot as JSON ----
    tool(
      "export_commands",
      "Export a bot's commands WITH full details/code as JSON in one call. Use offset/limit for big bots",
      {
        id,
        offset: z.number().optional().describe("Start index (default 0)"),
        limit: z.number().optional().describe("How many commands (default 40, max 45)"),
      },
      async ({ id, offset, limit }) => {
        const k = key();
        const bid = encodeURIComponent(String(id));
        const list = await bbJson(this.env, k, "GET", `/v2/bots/${bid}/commands`);
        if (!list.ok) return reply(`HTTP ${list.status}\n${list.text}`, true);
        const all = toArray(list.json);
        const start = offset ?? 0;
        const slice = all.slice(start, start + Math.min(limit ?? 40, 45));
        const full = await mapPool(slice, 5, async (c) => {
          if (c?.id === undefined) return c;
          const d = await bbJson(this.env, k, "GET", `/v2/bots/${bid}/commands/${encodeURIComponent(String(c.id))}`);
          return d.ok ? unwrap(d.json) : { ...c, _error: `detail HTTP ${d.status}` };
        });
        return reply(
          JSON.stringify({ total_on_page: all.length, offset: start, returned: full.length, commands: full }, null, 2)
        );
      }
    );

    // ---- import commands (additive; all code validated first) ----
    tool(
      "import_commands",
      "Create or update many commands at once from the JSON export_commands returns. Matches by id, then by name. All code is syntax-checked first; if any fails, nothing is saved",
      {
        id,
        commands: z.array(z.record(z.any())).max(45),
        dry_run: z.boolean().optional().describe("Only validate and report what would happen"),
      },
      async ({ id, commands, dry_run }) => {
        const k = key();
        const bid = encodeURIComponent(String(id));

        const errors: string[] = [];
        commands.forEach((c: any, i: number) => {
          if (typeof c.code === "string") {
            const e = validateCode(c.code);
            if (e) errors.push(`#${i} ${nameOf(c) ?? ""}: ${e}`);
          }
        });
        if (errors.length) return reply(`Nothing saved. Syntax errors:\n${errors.join("\n")}`, true);

        const list = await bbJson(this.env, k, "GET", `/v2/bots/${bid}/commands`);
        if (!list.ok) return reply(`HTTP ${list.status}\n${list.text}`, true);
        const existing = toArray(list.json);
        const byId = new Map(existing.map((c) => [String(c.id), c]));
        const byName = new Map(existing.map((c) => [String(nameOf(c)), c]));

        const results: string[] = [];
        for (const c of commands as any[]) {
          const match = (c.id !== undefined && byId.get(String(c.id))) || byName.get(String(nameOf(c)));
          const { id: _drop, ...body } = c;
          const label = nameOf(c) ?? `id ${c.id}`;
          if (dry_run) {
            results.push(`${match ? "UPDATE" : "CREATE"} ${label}`);
            continue;
          }
          const r = match
            ? await bbJson(this.env, k, "PUT", `/v2/bots/${bid}/commands/${encodeURIComponent(String(match.id))}`, undefined, body)
            : await bbJson(this.env, k, "POST", `/v2/bots/${bid}/commands`, undefined, body);
          results.push(`${match ? "UPDATE" : "CREATE"} ${label}: HTTP ${r.status}${r.ok ? "" : " " + r.text.slice(0, 300)}`);
        }
        return reply(results.join("\n"));
      }
    );

    // ---- docs ----
    tool("list_docs", "List documentation pages (from the docs site's llms.txt)", {}, async () => {
      const r = await docsFetch(this.env, "/llms.txt");
      return reply(r.ok ? r.text : "llms.txt not available. Use get_doc with a page path.", !r.ok);
    });
    tool("search_docs", "Search documentation page titles/links", { query: z.string() }, async ({ query }) => {
      const r = await docsFetch(this.env, "/llms.txt");
      if (!r.ok) return reply("Index not available. Use get_doc with a page path.", true);
      const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
      const hits = r.text.split("\n").filter((l) => terms.some((t) => l.toLowerCase().includes(t)));
      return reply(hits.slice(0, 30).join("\n") || "No matches.");
    });
    tool("get_doc", "Fetch one documentation page by path or URL on the docs site", { path: z.string() }, async ({ path }) => {
      const md = path.endsWith(".md") ? path : `${path}.md`;
      let r = await docsFetch(this.env, md).catch(() => null);
      if (!r || !r.ok) r = await docsFetch(this.env, path);
      return reply(r.text, !r.ok);
    });

    // ---- escape hatch ----
    tool(
      "bb_request",
      "Call any Bots.Business API v2 endpoint directly (path must start with /v2/)",
      {
        method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
        path: z.string().describe("e.g. /v2/bots/123/commands"),
        query: z.record(z.any()).optional(),
        body: z.any().optional(),
      },
      async ({ method, path, query, body }) => {
        if (!path.startsWith("/v2/") || path.includes("..") || path.includes("//") || path.includes("://")) {
          return reply("path must start with /v2/ and be a plain path", true);
        }
        return bb(this.env, key(), method, path, query, body);
      }
    );
  }
}

// =====================================================================
// OAuth "Connect" page: user pastes their Bots.Business API key
// =====================================================================
const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

function connectPage(clientName: string, search: string, error?: string) {
  const html = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect Bots.Business</title>
<style>
body{font-family:system-ui,sans-serif;max-width:420px;margin:12vh auto;padding:0 16px;color:#111}
input,button{width:100%;padding:12px;font-size:16px;margin-top:10px;box-sizing:border-box}
button{background:#196eff;color:#fff;border:0;border-radius:8px}
.err{color:#b00020}.hint{color:#555;font-size:14px}
@media(prefers-color-scheme:dark){body{background:#111;color:#eee}input{background:#222;color:#eee;border:1px solid #444}.hint{color:#aaa}}
</style></head><body>
<h2>Connect Bots.Business</h2>
<p><b>${esc(clientName)}</b> wants to manage your Bots.Business bots.</p>
${error ? `<p class="err">${esc(error)}</p>` : ""}
<form method="POST" action="/authorize${esc(search)}">
<input name="api_key" type="password" placeholder="Paste your Bots.Business API key" autocomplete="off" required>
<button type="submit">Connect</button>
</form>
<p class="hint">The key is stored encrypted and used only for your bots. Never share it.</p>
</body></html>`;
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

async function sha256(s: string) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const authHandler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/") return new Response("bb-mcp running");
    if (url.pathname !== "/authorize") return new Response("Not found", { status: 404 });

    const oauthReq = await env.OAUTH_PROVIDER.parseAuthRequest(request);
    const client = await env.OAUTH_PROVIDER.lookupClient(oauthReq.clientId);
    if (!client) return new Response("Unknown client", { status: 400 });
    const clientName = (client as any).clientName ?? "An MCP client";

    if (request.method === "GET") return connectPage(clientName, url.search);

    if (request.method === "POST") {
      const form = await request.formData();
      const apiKey = String(form.get("api_key") ?? "").trim();
      if (!apiKey) return connectPage(clientName, url.search, "Please paste your API key.");

      // Verify the key with a documented endpoint; reject only on explicit auth failure.
      const probe = await bbFetch(env, apiKey, "GET", "/v2/user/payment_plan").catch(() => null);
      if (probe && (probe.status === 401 || probe.status === 403)) {
        return connectPage(clientName, url.search, "That API key was not recognised.");
      }

      const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
        request: oauthReq,
        userId: await sha256(apiKey),
        metadata: { service: "bots.business" },
        scope: oauthReq.scope,
        props: { apiKey } satisfies Props,
      });
      return Response.redirect(redirectTo, 302);
    }
    return new Response("Method not allowed", { status: 405 });
  },
};

export default new OAuthProvider({
  apiHandlers: { "/mcp": BBMcp.serve("/mcp") },
  defaultHandler: authHandler as any,
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/token",
  clientRegistrationEndpoint: "/register",
});
