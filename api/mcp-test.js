// ADMIN ONLY. /api/mcp-test?key=YOUR_ADMIN_KEY
// Tries a few MCP endpoint / protocol-version combinations with the saved token and reports what Canva answers.
const { getAccessToken } = require("../lib/canva");

module.exports = async (req, res) => {
  if (!process.env.ADMIN_KEY || req.query.key !== process.env.ADMIN_KEY) return res.status(401).json({ error: "Unauthorized" });
  try {
    // What Canva publishes about its sign-in for this MCP address (no token needed)
    const meta = {};
    for (const [name, u] of [
      ["protectedResource", "https://api.canva.com/.well-known/oauth-protected-resource/connect/v1/mcp"],
      ["authServer", "https://www.canva.com/.well-known/oauth-authorization-server"]
    ]) {
      try { const r = await fetch(u); meta[name] = { status: r.status, body: (await r.text()).slice(0, 1200) }; }
      catch (e) { meta[name] = { error: String(e.message || e) }; }
    }
    const token = await getAccessToken();
    const urls = ["https://api.canva.com/connect/v1/mcp", "https://mcp.canva.com/mcp"];
    const versions = ["2025-06-18", "2025-03-26", "2024-11-05"];
    const results = [];
    for (const url of urls) {
      for (const v of versions) {
        const entry = { url, protocolVersion: v };
        try {
          const r = await fetch(url, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json, text/event-stream",
              Authorization: "Bearer " + token
            },
            body: JSON.stringify({
              jsonrpc: "2.0", id: 1, method: "initialize",
              params: { protocolVersion: v, capabilities: {}, clientInfo: { name: "scripten-canva", version: "0.1" } }
            })
          });
          entry.status = r.status;
          entry.contentType = r.headers.get("content-type");
          entry.wwwAuthenticate = r.headers.get("www-authenticate");
          entry.body = (await r.text()).slice(0, 300);
        } catch (e) { entry.error = String(e.message || e); }
        results.push(entry);
      }
    }
    res.json({ meta, results });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
};
