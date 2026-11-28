// ADMIN ONLY. Open once: /api/login?key=YOUR_ADMIN_KEY  → Canva login → /api/callback
const crypto = require("crypto");
const { AUTH_URL, SCOPES, redis } = require("../lib/canva");

module.exports = async (req, res) => {
  if (!process.env.ADMIN_KEY || req.query.key !== process.env.ADMIN_KEY) return res.status(401).send("Unauthorized");
  const verifier = crypto.randomBytes(48).toString("base64url");
  const state = crypto.randomBytes(16).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  await redis("SET", "canva:state:" + state, verifier, "EX", "600");
  const u = new URL(AUTH_URL);
  u.search = new URLSearchParams({
    response_type: "code", client_id: process.env.CANVA_CLIENT_ID,
    redirect_uri: process.env.CANVA_REDIRECT_URI,
    code_challenge: challenge, code_challenge_method: "s256", state,
    ...(SCOPES ? { scope: SCOPES } : {})
  }).toString();
  res.redirect(302, u.toString());
};
