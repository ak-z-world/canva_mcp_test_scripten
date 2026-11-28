// Canva sends the admin back here after login. Saves the tokens on the server.
const { redis, tokenRequest, saveTokens } = require("../lib/canva");

const page = (msg, ok) => `<!doctype html><meta charset="utf-8"><title>Canva connection</title>
<body style="font:16px system-ui;max-width:520px;margin:60px auto;padding:0 20px">
<h2 style="color:${ok ? "#12805c" : "#b3261e"}">${msg}</h2>
<p>${ok ? "You can close this tab. Users can now generate designs." : "Go back to /api/login and try again."}</p></body>`;

module.exports = async (req, res) => {
  try {
    const { code, state, error } = req.query;
    if (error) return res.status(400).send(page("Canva said: " + error, false));
    const verifier = state && await redis("GET", "canva:state:" + state);
    if (!code || !verifier) return res.status(400).send(page("Invalid or expired login. Start again.", false));
    await redis("DEL", "canva:state:" + state);
    const t = await tokenRequest({
      grant_type: "authorization_code", code,
      redirect_uri: process.env.CANVA_REDIRECT_URI, code_verifier: verifier
    });
    await saveTokens(t);
    res.status(200).send(page("Canva connected", true));
  } catch (e) { res.status(500).send(page(String(e.message || e), false)); }
};
