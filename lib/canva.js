// Shared helpers: token storage (Upstash Redis), auto-refresh, and a tiny MCP client.
const AUTH_URL = "https://www.canva.com/api/oauth/authorize";
const TOKEN_URL = "https://api.canva.com/rest/v1/oauth/token";
const MCP_URL = process.env.CANVA_MCP_URL || "https://api.canva.com/connect/v1/mcp";
const DEFAULT_SCOPES = "design:content:read design:content:write design:meta:read design:meta:write asset:read asset:write folder:read folder:write brandtemplate:meta:read brandtemplate:content:read comment:read comment:write";
// Set CANVA_SCOPES in Vercel to override. Use the value "none" to send no scope at all (MCP-only apps).
const SCOPES = process.env.CANVA_SCOPES === "none" ? "" : (process.env.CANVA_SCOPES || DEFAULT_SCOPES);

const RURL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const RTOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function redis(...cmd) {
  if (!RURL || !RTOKEN) throw new Error("Redis env vars are missing (connect Upstash Redis in Vercel Storage).");
  const r = await fetch(RURL, {
    method: "POST",
    headers: { Authorization: "Bearer " + RTOKEN, "Content-Type": "application/json" },
    body: JSON.stringify(cmd)
  });
  const j = await r.json();
  if (!r.ok || j.error) throw new Error("Redis: " + (j.error || r.status));
  return j.result;
}

const basic = () => "Basic " + Buffer.from(
  process.env.CANVA_CLIENT_ID + ":" + process.env.CANVA_CLIENT_SECRET).toString("base64");

async function tokenRequest(params) {
  const r = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { Authorization: basic(), "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params)
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error("Canva token error: " + (j.error_description || j.error || r.status));
  return j;
}

async function saveTokens(t) {
  const stored = {
    access_token: t.access_token,
    refresh_token: t.refresh_token,
    expires_at: Date.now() + (t.expires_in || 14400) * 1000
  };
  await redis("SET", "canva:tokens", JSON.stringify(stored));
  return stored;
}

const loadTokens = async () => JSON.parse((await redis("GET", "canva:tokens")) || "null");

// Returns a valid access token, refreshing it if needed.
// Refresh tokens are single-use, so the new pair is saved BEFORE it is used,
// and a lock makes sure only one refresh runs at a time.
async function getAccessToken() {
  let t = await loadTokens();
  if (!t) throw new Error("NOT_CONNECTED: admin must open /api/login once.");
  if (Date.now() < t.expires_at - 60000) return t.access_token;

  const gotLock = await redis("SET", "canva:lock", "1", "NX", "EX", "20");
  if (gotLock === "OK") {
    try {
      const fresh = await tokenRequest({ grant_type: "refresh_token", refresh_token: t.refresh_token });
      t = await saveTokens(fresh);
      return t.access_token;
    } catch (e) {
      throw new Error("RECONNECT_NEEDED: refresh failed (" + e.message + "). Admin must open /api/login again.");
    } finally { await redis("DEL", "canva:lock"); }
  }
  for (let i = 0; i < 12; i++) {           // another request is refreshing; wait for it
    await sleep(1000);
    t = await loadTokens();
    if (t && Date.now() < t.expires_at - 60000) return t.access_token;
  }
  throw new Error("Token refresh is taking too long, retry.");
}

// ---- MCP client (Streamable HTTP, JSON-RPC) ----
async function mcpSession() {
  const token = await getAccessToken();
  let sid = null, nextId = 1;

  async function rpc(method, params, notify) {
    const body = { jsonrpc: "2.0", method, params };
    const id = notify ? undefined : nextId++;
    if (!notify) body.id = id;
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: "Bearer " + token
    };
    if (sid) headers["Mcp-Session-Id"] = sid;
    const res = await fetch(MCP_URL, { method: "POST", headers, body: JSON.stringify(body) });
    const s = res.headers.get("Mcp-Session-Id"); if (s) sid = s;
    if (notify) return null;
    const text = await res.text();
    if (!res.ok) throw new Error(`MCP ${method} HTTP ${res.status}: ${text.slice(0, 300)}`);
    let msg = null;
    if ((res.headers.get("Content-Type") || "").includes("text/event-stream")) {
      for (const line of text.split("\n")) {
        if (!line.startsWith("data:")) continue;
        try { const j = JSON.parse(line.slice(5).trim()); if (j.id === id) msg = j; } catch {}
      }
    } else { try { msg = JSON.parse(text); } catch {} }
    if (!msg) throw new Error("MCP: empty response for " + method);
    if (msg.error) throw new Error("MCP " + method + ": " + (msg.error.message || JSON.stringify(msg.error)));
    return msg.result;
  }

  await rpc("initialize", { protocolVersion: process.env.CANVA_MCP_PROTOCOL || "2025-03-26", capabilities: {}, clientInfo: { name: "scripten-canva", version: "0.1" } });
  await rpc("notifications/initialized", {}, true);
  const tools = (await rpc("tools/list", {})).tools || [];
  const find = frag => tools.find(t => t.name === frag) ||
    tools.find(t => t.name.replace(/_/g, "-").toLowerCase().includes(frag));

  async function call(frag, args) {
    const t = find(frag);
    if (!t) throw new Error(`Tool "${frag}" not found. Available: ${tools.map(x => x.name).join(", ")}`);
    const r = await rpc("tools/call", { name: t.name, arguments: args });
    if (r.isError) throw new Error((r.content || []).map(c => c.text).join(" ") || "Tool error");
    return r;
  }
  return { call, tools, find };
}

// ---- result parsing ----
function payloads(result) {
  const out = [];
  if (result.structuredContent) out.push(result.structuredContent);
  for (const c of result.content || []) {
    if (c.type === "text") { try { out.push(JSON.parse(c.text)); } catch { out.push({ _text: c.text }); } }
  }
  return out;
}
function walk(o, fn) {
  if (Array.isArray(o)) o.forEach(x => walk(x, fn));
  else if (o && typeof o === "object") { fn(o); Object.values(o).forEach(v => walk(v, fn)); }
}
function urlsIn(o) {
  const urls = [];
  const scan = v => {
    if (typeof v === "string") (v.match(/https?:\/\/[^\s"')<>]+/g) || []).forEach(u => urls.push(u));
    else if (v && typeof v === "object") Object.values(v).forEach(scan);
  };
  scan(o);
  return [...new Set(urls)];
}
function firstKey(parts, key) {
  let found = null;
  parts.forEach(p => walk(p, o => { if (found == null && o[key] != null) found = o[key]; }));
  return found;
}

module.exports = { AUTH_URL, SCOPES, redis, tokenRequest, saveTokens, loadTokens, getAccessToken, mcpSession, payloads, walk, urlsIn, firstKey };
