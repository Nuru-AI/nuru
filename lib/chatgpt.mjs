// Sign in with ChatGPT for a copy of Nuru running on your own computer: the person's own ChatGPT plan pays for Nuru's
// model calls (planning, reading each source, writing the brief). Sippar still sells the plan sheet and the data.
//
// Built from OpenAI's open-source, locally hosted guide (developers.openai.com/siwc/token-sharing-open-source, read
// 2026-12-02): the app registers itself on first sign-in (client_id "dynamic_agent_client", answered with an issued
// "oaiapp_..." id), the browser returns to a loopback address on 127.0.0.1, and inference goes to POST /v1/responses
// with store:false and stream:true. Plan usage is for eligible ChatGPT Plus and Pro accounts. Plus shares one five-hour
// limit across every app that uses the plan.
//
// Only the command line turns this on (cli.mjs --chatgpt). The hosted page (server.mjs) never does: OpenAI's self-serve
// path covers apps that run on the person's own computer, and a hosted, paid app goes through OpenAI's interest form.
//
// Not yet exercised against OpenAI: written from the guide and tested against recorded shapes only. A first real
// sign-in settles the details the guide leaves open (the code exchange's grant_type, how scopes are joined, the model
// slug, the usage fields in a finished response).
import { createServer } from "node:http";
import { createHash, createPublicKey, randomBytes, randomUUID, verify as verifySig } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

export const AUTH_BASE = process.env.CHATGPT_AUTH_BASE || "https://auth.openai.com";
export const API_BASE = process.env.CHATGPT_API_BASE || "https://api.openai.com/v1";
const RESOURCE = "https://api.openai.com/v1";
const ISSUER = "https://auth.openai.com";
export const SCOPES = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
export const PLAN_SCOPE = "chatgpt.tokens.use.direct";
// Only the port of the loopback address may change between sign-ins; the path stays the same forever.
const CALLBACK_PATH = "/auth/callback";
const FIRST_PORT = Number(process.env.CHATGPT_CALLBACK_PORT || 1455);
const APP_NAME = "Nuru";
export const USAGE_URL = "https://chatgpt.com/settings/usage";
const SIGN_IN_TIMEOUT_MS = 5 * 60_000;
const CALL_TIMEOUT_MS = Number(process.env.MODEL_TIMEOUT_MS || 180000);

/* ───────── Where the sign-in is kept: one file, readable by its owner only (0600), written whole or not at all. ───────── */
export const configDir = () => process.env.NURU_CONFIG_DIR || join(homedir(), ".config", "nuru");
const storeFile = () => join(configDir(), "chatgpt.json");

export function loadStore() {
  try { return JSON.parse(readFileSync(storeFile(), "utf8")); } catch { return {}; }
}
export function saveStore(store) {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  const tmp = `${storeFile()}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(store, null, 2), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, storeFile());
}

/** This computer's own id for OpenAI (an opaque UUID), made once and kept before the first sign-in starts. */
export function hostId(store = loadStore()) {
  if (!store.hostId) { store.hostId = `urn:uuid:${randomUUID()}`; saveStore(store); }
  return store.hostId;
}

/* ───────── Errors: each says what the person can do, and whether Nuru must stop rather than try another route. ───────── */
export class ChatGPTError extends Error {
  constructor(message, { code, status, requestId, stop = true, signInAgain = false } = {}) {
    super(message);
    Object.assign(this, { name: "ChatGPTError", code, status, requestId, stop, signInAgain });
  }
}

// OpenAI's own codes (errors-and-recovery page). "stop": the run ends here and never moves to another billing route.
const ERRORS = {
  subscription_sharing_usage_limit_exceeded: () => `Usage limit reached. Review your plan or this app's limit in ChatGPT settings: ${USAGE_URL}`,
  subscription_sharing_user_not_eligible: () => "Your ChatGPT plan can't be used by apps like Nuru (plan usage is for eligible ChatGPT Plus and Pro accounts).",
  subscription_sharing_usage_unavailable: () => "ChatGPT plan usage is unavailable just now. Try again in a few minutes.",
  subscription_sharing_user_unavailable: () => "ChatGPT plan usage is unavailable just now. Try again in a few minutes.",
  subscription_sharing_unsupported_capability: (e) => `ChatGPT plan usage does not support part of this request${e?.param ? ` (${e.param})` : ""}.`,
  subscription_sharing_route_not_supported: () => "Nuru called a route ChatGPT plan usage does not support.",
  subscription_sharing_invalid_user: () => "ChatGPT did not accept this sign-in. Run: node cli.mjs --chatgpt-login",
  chatpass_v2_scope_not_authorized: () => "This sign-in does not allow ChatGPT plan usage. Run: node cli.mjs --chatgpt-login",
  chatpass_v2_invalid_authorization_context: () => "This sign-in does not allow ChatGPT plan usage. Run: node cli.mjs --chatgpt-login",
};
export function errorFrom(status, body, requestId) {
  let j = body;
  if (typeof body === "string") { try { j = JSON.parse(body); } catch { j = { detail: body }; } }
  const e = j?.error || j?.response?.error || {};
  const code = e.code || (status === 401 ? "unauthorized" : status === 403 ? "forbidden" : status === 503 ? "unavailable" : undefined);
  const text = ERRORS[e.code]?.(e) || e.message || j?.detail || `ChatGPT answered ${status}`;
  return new ChatGPTError(text, { code, status, requestId, signInAgain: e.code === "subscription_sharing_invalid_user" || /^chatpass_v2_/.test(e.code || "") });
}

/* ───────── Sign-in: the system browser, a one-time listener on 127.0.0.1, PKCE, then the code exchange. ───────── */
const b64url = (buf) => Buffer.from(buf).toString("base64url");

/** The authorize address. A first sign-in registers Nuru; a later one reuses the issued id and names the account. */
// Following OpenAI's own reference client (github.com/openai/sign-in-with-chatgpt-devkit, packages/local/src/oauth.ts):
// the host id is sent only when asked for ("Enable only when the authorization provider supports ext_agent_host_id";
// off by default there, CHATGPT_SEND_HOST_ID=1 here), and a saved ID token never goes into the browser address (an
// opener exposes it in process arguments); the saved email is the hint instead. Measured 2026-12-02: two live sign-ins
// that sent the host id were approved in the browser and then refused at the code exchange with a bare invalid_grant.
export function authorizeUrl({ clientId, hostId: host, redirectUri, state, nonce, challenge, loginHint, sendHostId = process.env.CHATGPT_SEND_HOST_ID === "1" }) {
  const first = !clientId;
  const p = new URLSearchParams({
    client_id: first ? "dynamic_agent_client" : clientId,
    ...(first ? { agent_name_hint: APP_NAME } : {}),
    ...(sendHostId && host ? { ext_agent_host_id: host } : {}),
    ...(!first && loginHint ? { login_hint: loginHint } : {}),
    response_type: "code",
    redirect_uri: redirectUri,
    scope: SCOPES,
    resource: RESOURCE,
    state, nonce,
    code_challenge_method: "S256",
    code_challenge: challenge,
  });
  return `${AUTH_BASE}/api/accounts/authorize?${p}`;
}

function listen() {
  const tryPort = (port) => new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
  // 1455 first, as in OpenAI's guide; if something else holds it, any free port (only the port may change).
  return tryPort(FIRST_PORT).catch(() => tryPort(0));
}

function openBrowser(url) {
  const cmd = process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  try { spawn(cmd[0], cmd[1], { stdio: "ignore", detached: true }).unref(); return true; } catch { return false; }
}

async function postForm(url, fields) {
  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(fields),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await r.text();
  let j; try { j = JSON.parse(text); } catch { j = { error: "not_json", error_description: text.slice(0, 200) }; }
  return { ok: r.ok, status: r.status, json: j };
}

let discovery;
async function openidConfig() {
  if (!discovery) {
    const r = await fetch(`${AUTH_BASE}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(15_000) });
    if (!r.ok) throw new ChatGPTError(`OpenAI's sign-in settings answered ${r.status}`);
    discovery = await r.json();
  }
  return discovery;
}

/** Check an ID token's signature against OpenAI's published keys and its claims against this sign-in. */
export async function verifyIdToken(idToken, { clientId, nonce, now = Date.now(), keys } = {}) {
  const [h, p, s] = String(idToken).split(".");
  if (!h || !p || !s) throw new ChatGPTError("ChatGPT returned a sign-in token Nuru cannot read");
  const header = JSON.parse(Buffer.from(h, "base64url").toString("utf8"));
  const claims = JSON.parse(Buffer.from(p, "base64url").toString("utf8"));
  if (header.alg !== "RS256" || !header.kid) throw new ChatGPTError("ChatGPT's sign-in token is not signed the expected way");
  const jwks = keys || (await (await fetch((await openidConfig()).jwks_uri || `${AUTH_BASE}/.well-known/jwks.json`, { signal: AbortSignal.timeout(15_000) })).json()).keys;
  const jwk = (jwks || []).find((k) => k.kid === header.kid);
  if (!jwk) throw new ChatGPTError("ChatGPT's sign-in token was signed with a key OpenAI does not publish");
  const ok = verifySig("RSA-SHA256", Buffer.from(`${h}.${p}`), createPublicKey({ key: jwk, format: "jwk" }), Buffer.from(s, "base64url"));
  if (!ok) throw new ChatGPTError("ChatGPT's sign-in token failed its signature check");
  const t = Math.floor(now / 1000), skew = 5;
  if (claims.iss !== ISSUER) throw new ChatGPTError("The sign-in token did not come from OpenAI");
  if ((Array.isArray(claims.aud) ? !claims.aud.includes(clientId) : claims.aud !== clientId)) throw new ChatGPTError("The sign-in token was issued to another app");
  if (!claims.sub || !claims.exp || !claims.iat) throw new ChatGPTError("The sign-in token is missing an account id or its times");
  if (claims.exp + skew < t) throw new ChatGPTError("The sign-in token had already expired");
  if (nonce && claims.nonce !== nonce) throw new ChatGPTError("The sign-in token belongs to another sign-in attempt");
  return claims;
}

/**
 * Sign in. Opens the browser at ChatGPT, waits for the return to 127.0.0.1, exchanges the code, checks the ID token,
 * and keeps the result in ~/.config/nuru/chatgpt.json. Returns { email, planUsage, firstTime }.
 */
export async function signIn(opts = {}) {
  // A used or refused code starts one fresh authorization with the id OpenAI already issued, never a new
  // registration (OpenAI's guide, and the reference client's single retry).
  try { return await signInOnce(opts); }
  catch (e) {
    if (e?.code !== "invalid_grant" || !loadStore().pendingClientId) throw e;
    (opts.log || console.log)("ChatGPT refused that sign-in code; asking once more with Nuru's issued id.");
    return signInOnce(opts);
  }
}

async function signInOnce({ log = console.log, open = openBrowser } = {}) {
  const store = loadStore();
  const host = hostId(store);
  const saved = store.account;
  const server = await listen();
  const port = server.address().port;
  const redirectUri = `http://127.0.0.1:${port}${CALLBACK_PATH}`;
  const state = b64url(randomBytes(24)), nonce = b64url(randomBytes(24)), verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  // An id OpenAI already issued to this computer is reused, even when its first code exchange failed (OpenAI's guide:
  // after invalid_grant, "start a fresh authorization with the issued client ID retained").
  const clientId = saved?.clientId || store.pendingClientId;
  const url = authorizeUrl({ clientId, hostId: host, redirectUri, state, nonce, challenge, loginHint: saved?.email });

  const callback = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new ChatGPTError("Sign-in timed out after 5 minutes. Run it again when ready.")), SIGN_IN_TIMEOUT_MS);
    server.on("request", (req, res) => {
      const u = new URL(req.url, redirectUri);
      if (u.pathname !== CALLBACK_PATH) { res.writeHead(404).end(); return; }
      const q = Object.fromEntries(u.searchParams);
      // The state is checked before anything else in the answer is used.
      if (q.state !== state) { res.writeHead(400, { "content-type": "text/plain" }).end("This sign-in link is not the one Nuru started."); return; }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
        .end(`<!doctype html><meta charset="utf-8"><title>Nuru</title><body style="font-family:system-ui;padding:3rem">${q.error ? "Sign-in was cancelled. You can close this tab." : "Signed in. You can close this tab and go back to Nuru."}</body>`);
      clearTimeout(timer);
      q.error ? reject(new ChatGPTError(q.error === "access_denied" ? "Sign-in was cancelled in the browser." : `ChatGPT sign-in failed: ${q.error}`)) : resolve(q);
    });
  });

  // The address a person can paste if no browser opens (it carries no token).
  if (!open(url)) log(`Open this address to continue with ChatGPT:\n${url}`);
  else log(`Continue with ChatGPT in your browser. If no window opened, use:\n${url}`);

  let q;
  try { q = await callback; } finally { server.close(); }

  // A first sign-in comes back with Nuru's own issued id; a later one may leave it out, and must never change it.
  const issued = q.client_id || clientId;
  if (!issued || issued === "dynamic_agent_client") throw new ChatGPTError("ChatGPT did not finish registering Nuru. Run the sign-in again.");
  if (clientId && q.client_id && q.client_id !== clientId) throw new ChatGPTError("ChatGPT answered for a different app registration; nothing was saved.");
  if (!q.code) throw new ChatGPTError("ChatGPT sent no sign-in code back.");
  if (!saved?.clientId && store.pendingClientId !== issued) { store.pendingClientId = issued; saveStore(store); }

  const t = await postForm(`${AUTH_BASE}/api/accounts/oauth/token`, {
    grant_type: "authorization_code", client_id: issued, code: q.code, code_verifier: verifier, redirect_uri: redirectUri, resource: RESOURCE,
  });
  if (!t.ok) {
    // OpenAI's own reason, in full, so a failed exchange can be diagnosed (it carries no token).
    const why = [t.json.error, t.json.error_description, t.json.error?.message].filter((x) => typeof x === "string").join(": ");
    throw new ChatGPTError(`ChatGPT did not accept the sign-in code (HTTP ${t.status}${why ? `, ${why.slice(0, 400)}` : ""}). Run the sign-in again.`, { status: t.status, code: typeof t.json.error === "string" ? t.json.error : t.json.error?.code });
  }
  const claims = await verifyIdToken(t.json.id_token, { clientId: issued, nonce });
  if (saved?.subject && clientId && saved.subject !== claims.sub) throw new ChatGPTError("You signed in to a different ChatGPT account than the saved one; nothing was replaced. Run --chatgpt-logout first to switch accounts.");

  const scopes = String(t.json.scope || q.scope || "").split(/\s+/).filter(Boolean);
  const firstTime = !saved?.disclosedAt;
  delete store.pendingClientId;
  store.account = {
    clientId: issued, hostId: host, issuer: claims.iss, subject: claims.sub,
    email: claims.email_verified === true ? claims.email : undefined,
    idToken: t.json.id_token, accessToken: t.json.access_token, refreshToken: t.json.refresh_token,
    tokenType: t.json.token_type, expiresAt: Date.now() + (Number(t.json.expires_in) || 3600) * 1000,
    scopes, planUsage: scopes.includes(PLAN_SCOPE), savedAt: new Date().toISOString(),
    disclosedAt: saved?.disclosedAt || new Date().toISOString(),
  };
  saveStore(store);
  return { email: store.account.email, planUsage: store.account.planUsage, firstTime };
}

/** Sign out: revoke the refresh token at OpenAI, then forget the tokens. Nuru's registration (its issued id) stays. */
export async function signOut() {
  const store = loadStore();
  const a = store.account;
  if (!a?.refreshToken) { delete store.account?.accessToken; saveStore(store); return { revoked: false }; }
  const cfg = await openidConfig();
  let revoked = false;
  for (let i = 0; i < 3 && !revoked; i++) {
    try {
      const r = await postForm(cfg.revocation_endpoint, { token: a.refreshToken, token_type_hint: "refresh_token", client_id: a.clientId });
      if (r.ok) revoked = true; else if (r.status < 500) break;
    } catch {}
    if (!revoked) await new Promise((r) => setTimeout(r, 1000 * 2 ** i));
  }
  store.account = { clientId: a.clientId, hostId: a.hostId };
  saveStore(store);
  return { revoked };
}

/* ───────── Tokens: an access token lasts an hour; refreshes happen one at a time (the reader's calls run in parallel). ───────── */
const SIGN_IN_AGAIN = new Set(["invalid_grant", "invalid_refresh_token", "token_expired", "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused"]);
let refreshing = null;

export async function accessToken({ now = Date.now } = {}) {
  let a = loadStore().account;
  if (!a?.accessToken && !a?.refreshToken) throw new ChatGPTError("Nuru is not signed in to ChatGPT. Run: node cli.mjs --chatgpt-login", { signInAgain: true });
  if (!a.planUsage) throw new ChatGPTError("ChatGPT plan use isn't enabled for this sign-in. Sign in again and allow plan usage, or run Nuru with its usual models.", { code: "plan_usage_off" });
  if (a.accessToken && a.expiresAt - 120_000 > now()) return a.accessToken;
  if (!refreshing) {
    refreshing = (async () => {
      const store = loadStore();
      const cur = store.account;
      // Another process may have refreshed already: its newer token is used as it is.
      if (cur.accessToken && cur.expiresAt - 120_000 > now()) return cur.accessToken;
      const r = await postForm(`${AUTH_BASE}/api/accounts/oauth/token`, {
        grant_type: "refresh_token", client_id: cur.clientId, refresh_token: cur.refreshToken, resource: RESOURCE,
      });
      if (!r.ok) {
        const code = r.json.error;
        if (SIGN_IN_AGAIN.has(code)) {
          // The tokens are spent: forget them, keep the registration and the ID token for the next sign-in's hint.
          store.account = { ...cur, accessToken: undefined, refreshToken: undefined };
          saveStore(store);
          throw new ChatGPTError("Your ChatGPT sign-in has ended. Run: node cli.mjs --chatgpt-login", { code, status: r.status, signInAgain: true });
        }
        throw new ChatGPTError(`ChatGPT could not renew the sign-in just now (${code || r.status}).`, { code, status: r.status });
      }
      // Access token, expiry, scopes and the replacement refresh token are saved together.
      store.account = {
        ...cur, accessToken: r.json.access_token, refreshToken: r.json.refresh_token || cur.refreshToken,
        expiresAt: now() + (Number(r.json.expires_in) || 3600) * 1000,
        ...(r.json.scope ? { scopes: String(r.json.scope).split(/\s+/), planUsage: String(r.json.scope).split(/\s+/).includes(PLAN_SCOPE) } : {}),
        ...(r.json.id_token ? { idToken: r.json.id_token } : {}),
      };
      saveStore(store);
      return store.account.accessToken;
    })().finally(() => { refreshing = null; });
  }
  return refreshing;
}

/* ───────── Models and inference. ───────── */
let modelCache = null;
/** The models this ChatGPT account may use, in OpenAI's own order: [{ slug, name }]. */
export async function listModels() {
  if (modelCache) return modelCache;
  const r = await fetch(`${API_BASE}/models`, { headers: { Authorization: `Bearer ${await accessToken()}` }, signal: AbortSignal.timeout(30_000) });
  const text = await r.text();
  if (!r.ok) throw errorFrom(r.status, text, r.headers.get("x-request-id"));
  const j = JSON.parse(text);
  const rows = j.models || j.data || [];
  modelCache = rows.filter((m) => (m.visibility ?? "list") === "list").map((m) => ({ slug: m.slug || m.id, name: m.display_name || m.slug || m.id }));
  if (!modelCache.length) throw new ChatGPTError("This ChatGPT account lists no models Nuru can use.");
  return modelCache;
}

/** Read a Responses stream (server-sent events) to its end. Success is only "response.completed". */
export async function readStream(body) {
  const dec = new TextDecoder();
  let buf = "", text = "", done = null, failed = null;
  const handle = (block) => {
    const data = block.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
    if (!data || data === "[DONE]") return;
    let ev; try { ev = JSON.parse(data); } catch { return; }
    if (ev.type === "response.output_text.delta") text += ev.delta || "";
    else if (ev.type === "response.completed") done = ev.response || {};
    else if (ev.type === "response.failed" || ev.type === "response.incomplete" || ev.type === "error") failed = ev;
  };
  for await (const chunk of body) {
    buf += dec.decode(chunk, { stream: true }).replace(/\r\n/g, "\n");
    let i;
    while ((i = buf.indexOf("\n\n")) >= 0) { handle(buf.slice(0, i)); buf = buf.slice(i + 2); }
  }
  if (buf.trim()) handle(buf);
  if (failed) {
    const err = failed.response?.error || failed.error || failed;
    const reason = failed.type === "response.incomplete" ? `the answer stopped early (${failed.response?.incomplete_details?.reason || "incomplete"})` : null;
    throw reason ? new ChatGPTError(`ChatGPT: ${reason}.`, { code: "incomplete", stop: false }) : errorFrom(200, { error: err });
  }
  if (!done) throw new ChatGPTError("ChatGPT's answer ended before it was complete.", { code: "interrupted", stop: false });
  if (!text) text = (done.output || []).flatMap((o) => o.content || []).filter((c) => c.type === "output_text").map((c) => c.text).join("");
  return { text, response: done };
}

/**
 * One call on the person's ChatGPT plan. Chat-style messages are turned into a Responses request: system messages
 * become `instructions` (a system item in `input` is refused), the rest become input messages. Temperature and token
 * caps are not sent: plan usage refuses them.
 */
export async function respond(model, messages) {
  const instructions = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
  const input = messages.filter((m) => m.role !== "system").map((m) => ({ role: m.role === "assistant" ? "assistant" : "user", content: String(m.content) }));
  const send = async (token) => fetch(`${API_BASE}/responses`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify({ model, ...(instructions ? { instructions } : {}), input, store: false, stream: true }),
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  });
  const r = await send(await accessToken());
  if (!r.ok) {
    const text = await r.text();
    throw errorFrom(r.status, text, r.headers.get("x-request-id"));
  }
  return readStream(r.body);
}

/** Test hook: forget cached models and OpenAI's settings between tests. */
export function _reset() { modelCache = null; discovery = undefined; refreshing = null; }
