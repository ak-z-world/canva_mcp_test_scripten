// POST /api/generate  header: x-api-key   body: { prompt, designType, format, debug }
const { mcpSession, payloads, walk, urlsIn, firstKey } = require("../lib/canva");

module.exports = async (req, res) => {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  if (!process.env.APP_API_KEY || req.headers["x-api-key"] !== process.env.APP_API_KEY)
    return res.status(401).json({ error: "Wrong or missing access key" });

  const { prompt, designType = "poster", format = "png", debug = false } = req.body || {};
  if (!prompt) return res.status(400).json({ error: "prompt is required" });
  const trace = [];
  try {
    const mcp = await mcpSession();

    const gProps = mcp.find("generate-design")?.inputSchema?.properties || {};
    const gArgs = { [gProps.prompt && !gProps.query ? "prompt" : "query"]: prompt };
    if (designType) gArgs.design_type = designType;
    const g = await mcp.call("generate-design", gArgs);
    trace.push({ tool: "generate-design", result: g });

    const gParts = payloads(g);
    const jobId = firstKey(gParts, "job_id");
    const cands = [];
    gParts.forEach(p => walk(p, o => { if (o.candidate_id) cands.push(o); }));
    if (!cands.length) throw new Error("No design candidates returned (see trace).");
    const c = cands[0];

    let designId = c.design_id || null;
    if (!designId) {
      const d = await mcp.call("create-design-from-candidate", { job_id: c.job_id || jobId, candidate_id: c.candidate_id });
      trace.push({ tool: "create-design-from-candidate", result: d });
      const dParts = payloads(d);
      designId = firstKey(dParts, "design_id") || firstKey(dParts, "id");
    }
    if (!designId) throw new Error("No design ID returned (see trace).");

    const e = await mcp.call("export-design", { design_id: designId, format: { type: format } });
    trace.push({ tool: "export-design", result: e });
    const urls = urlsIn(payloads(e));
    if (!urls.length) throw new Error("Export returned no download URL (see trace).");

    res.json({ ok: true, designId, format, urls, ...(debug ? { trace } : {}) });
  } catch (err) {
    const msg = String(err.message || err);
    const status = /NOT_CONNECTED|RECONNECT_NEEDED/.test(msg) ? 503 : 500;
    res.status(status).json({ ok: false, error: msg, trace });
  }
};
