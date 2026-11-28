// ADMIN ONLY. /api/status?key=YOUR_ADMIN_KEY  → shows whether Canva is connected.
const { loadTokens } = require("../lib/canva");

module.exports = async (req, res) => {
  if (!process.env.ADMIN_KEY || req.query.key !== process.env.ADMIN_KEY) return res.status(401).json({ error: "Unauthorized" });
  try {
    const t = await loadTokens();
    res.json({ connected: !!t, accessTokenExpiresAt: t ? new Date(t.expires_at).toISOString() : null });
  } catch (e) { res.status(500).json({ error: e.message }); }
};
