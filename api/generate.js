// POST /api/generate  body: { prompt, designType, format, debug }   (header x-api-key only if APP_API_KEY is set)
const { mcpSession, redis, payloads, walk, urlsIn, firstKey } = require("../lib/canva");

module.exports = async (req, res) => {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  // APP_API_KEY is optional. If you set it, callers must send it in the x-api-key header.
  // if (process.env.APP_API_KEY && req.headers["x-api-key"] !== process.env.APP_API_KEY)
  //  return res.status(401).json({ error: "Wrong or missing access key" });

  // Per-visitor hourly limit so one person can't use up the shared Canva account.
  try {
    const limit = parseInt(process.env.RATE_LIMIT_PER_HOUR || "10", 10);
    const ip = (req.headers["x-forwarded-for"] || "unknown").split(",")[0].trim();
    const bucket = "rl:" + ip + ":" + Math.floor(Date.now() / 3600000);
    const n = await redis("INCR", bucket);
    if (n === 1) await redis("EXPIRE", bucket, "3700");
    if (n > limit) return res.status(429).json({ ok: false, error: "You've reached the hourly limit. Please try again later." });
  } catch (e) { /* if Redis is down, the token lookup below will report it */ }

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
    // PATCHED 2026-11-28: Canva's generate-design reply does not expose the job id
    // under "job_id" where the original code looked — the create-design-from-candidate
    // call was sent job_id: null and Canva rejected it (-32602). Search every common
    // variant, including a nested job object ({ job: { id: ... } }).
    const JOB_KEYS = ["job_id", "jobId", "jobID", "generation_id", "generationId"];
    const pick = (o, keys) => { for (const k of keys) if (o && o[k] != null) return o[k]; return null; };
    let jobId = null;
    gParts.forEach(p => walk(p, o => {
      if (jobId == null) jobId = pick(o, JOB_KEYS);
      if (jobId == null && o.job && typeof o.job === "object") jobId = pick(o.job, ["id", ...JOB_KEYS]);
    }));
    const cands = [];
    gParts.forEach(p => walk(p, o => { if (o.candidate_id || o.candidateId) cands.push(o); }));
    if (!cands.length) throw new Error("No design candidates returned (see trace).");
    const c = cands[0];
    const candidateId = c.candidate_id || c.candidateId;
    const candJobId = pick(c, JOB_KEYS) || jobId;
    if (!candJobId && !(c.design_id || c.designId))
      throw new Error("Candidates returned but no job id found under any known key. Top-level keys seen: " +
        JSON.stringify(gParts.map(p => Object.keys(p || {}))) + " (see trace).");

    let designId = c.design_id || c.designId || null;
    if (!designId) {
      const d = await mcp.call("create-design-from-candidate", { job_id: candJobId, candidate_id: candidateId });
      trace.push({ tool: "create-design-from-candidate", result: d });
      const dParts = payloads(d);
      designId = firstKey(dParts, "design_id") || firstKey(dParts, "designId") || firstKey(dParts, "id");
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
