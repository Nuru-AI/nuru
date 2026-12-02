// lib/chatgpt.mjs and the ChatGPT plan mode in lib/tf.mjs: sign-in, the token file, refresh, the Responses stream, and
// the rule that an error on the person's plan stops the call (no other billing route). Offline: every OpenAI answer is
// faked from the shapes in OpenAI's guide; nothing is bought and nothing reaches OpenAI. Run with `npm test`.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPairSync, sign as signWith } from "node:crypto";

const dir = mkdtempSync(join(tmpdir(), "nuru-gpt-"));
process.env.NURU_CONFIG_DIR = dir;
const gpt = await import("../lib/chatgpt.mjs");
const tf = await import("../lib/tf.mjs");
const { writeWithFallback } = await import("../lib/agent.mjs");

let realFetch, calls;
beforeEach(() => { realFetch = globalThis.fetch; calls = []; gpt._reset(); rmSync(join(dir, "chatgpt.json"), { force: true }); tf.useChatGPTPlan(false); });
afterEach(() => { globalThis.fetch = realFetch; tf.useChatGPTPlan(false); });

// A fake OpenAI: each request is recorded; 127.0.0.1 (Nuru's own sign-in listener) goes to the real network.
const fake = (handler) => {
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    if (u.hostname === "127.0.0.1") return realFetch(url, init);
    const body = init.body instanceof URLSearchParams ? Object.fromEntries(init.body) : init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url: u.href, path: u.pathname, body, auth: init.headers?.Authorization });
    return handler(u, body);
  };
};
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
const sse = (events) => new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
const signedIn = (extra = {}) => gpt.saveStore({ hostId: "urn:uuid:h", account: { clientId: "oaiapp_1", subject: "user-1", accessToken: "at", refreshToken: "rt", expiresAt: Date.now() + 3600_000, scopes: gpt.SCOPES.split(" "), planUsage: true, ...extra } });
const completed = (text, model = "gpt-test") => [
  { type: "response.output_text.delta", delta: text.slice(0, 3) },
  { type: "response.output_text.delta", delta: text.slice(3) },
  { type: "response.completed", response: { model, usage: { input_tokens: 11, output_tokens: 7 }, output: [] } },
];

// OpenAI's ID token, signed here with a test key published as a fake JWKS.
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" };
const idToken = (claims) => {
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const head = enc({ alg: "RS256", kid: "k1", typ: "JWT" }), body = enc(claims);
  return `${head}.${body}.${signWith("RSA-SHA256", Buffer.from(`${head}.${body}`), privateKey).toString("base64url")}`;
};
const now = Math.floor(Date.now() / 1000);

test("a first sign-in registers Nuru; no host id unless asked; a later one reuses the issued id and names the account", () => {
  const base = { hostId: "urn:uuid:h", redirectUri: "http://127.0.0.1:1455/auth/callback", state: "s", nonce: "n", challenge: "c" };
  const first = new URL(gpt.authorizeUrl(base));
  assert.equal(first.origin + first.pathname, "https://auth.openai.com/api/accounts/authorize");
  assert.equal(first.searchParams.get("client_id"), "dynamic_agent_client");
  assert.equal(first.searchParams.get("agent_name_hint"), "Nuru");
  assert.equal(first.searchParams.get("scope"), "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct");
  assert.equal(first.searchParams.get("resource"), "https://api.openai.com/v1");
  assert.equal(first.searchParams.get("code_challenge_method"), "S256");
  assert.equal(first.searchParams.get("id_token_hint"), null);
  assert.equal(first.searchParams.get("ext_agent_host_id"), null);
  assert.equal(new URL(gpt.authorizeUrl({ ...base, sendHostId: true })).searchParams.get("ext_agent_host_id"), "urn:uuid:h");
  const later = new URL(gpt.authorizeUrl({ ...base, clientId: "oaiapp_1", loginHint: "a@b.c" }));
  assert.equal(later.searchParams.get("client_id"), "oaiapp_1");
  assert.equal(later.searchParams.get("agent_name_hint"), null);
  assert.equal(later.searchParams.get("id_token_hint"), null);
  assert.equal(later.searchParams.get("login_hint"), "a@b.c");
});

test("the whole sign-in: browser, return to 127.0.0.1, code exchange, ID token checked, saved owner-only", async () => {
  let nonce;
  fake((u, body) => {
    if (u.pathname === "/.well-known/openid-configuration") return json({ jwks_uri: "https://auth.openai.com/.well-known/jwks.json", revocation_endpoint: "https://auth.openai.com/oauth/revoke" });
    if (u.pathname === "/.well-known/jwks.json") return json({ keys: [jwk] });
    if (u.pathname === "/api/accounts/oauth/token") {
      assert.deepEqual(Object.keys(body).sort(), ["client_id", "code", "code_verifier", "grant_type", "redirect_uri", "resource"]);
      assert.equal(body.client_id, "oaiapp_new");
      return json({ access_token: "at1", refresh_token: "rt1", expires_in: 3600, token_type: "Bearer", scope: gpt.SCOPES,
        id_token: idToken({ iss: "https://auth.openai.com", aud: "oaiapp_new", sub: "user-1", email: "p@x.org", email_verified: true, iat: now, exp: now + 600, nonce }) });
    }
    return json({}, 404);
  });
  // The "browser": reads the address Nuru opened and returns to Nuru's listener with a code and the issued id.
  const open = (url) => {
    const q = new URL(url).searchParams;
    nonce = q.get("nonce");
    assert.equal(q.get("client_id"), "dynamic_agent_client");
    const back = new URL(q.get("redirect_uri"));
    assert.equal(back.hostname, "127.0.0.1");
    back.search = new URLSearchParams({ code: "c1", state: q.get("state"), client_id: "oaiapp_new", scope: gpt.SCOPES }).toString();
    setTimeout(() => realFetch(back), 20);
    return true;
  };
  const r = await gpt.signIn({ open, log: () => {} });
  assert.deepEqual(r, { email: "p@x.org", planUsage: true, firstTime: true });
  const saved = gpt.loadStore();
  assert.equal(saved.account.clientId, "oaiapp_new");
  assert.equal(saved.account.subject, "user-1");
  assert.match(saved.hostId, /^urn:uuid:/);
  assert.equal(statSync(join(dir, "chatgpt.json")).mode & 0o777, 0o600);
});

test("an ID token for another app, or from another sign-in attempt, is refused", async () => {
  const claims = { iss: "https://auth.openai.com", aud: "oaiapp_1", sub: "u", iat: now, exp: now + 600, nonce: "n" };
  assert.equal((await gpt.verifyIdToken(idToken(claims), { clientId: "oaiapp_1", nonce: "n", keys: [jwk] })).sub, "u");
  await assert.rejects(gpt.verifyIdToken(idToken(claims), { clientId: "oaiapp_2", nonce: "n", keys: [jwk] }), /another app/);
  await assert.rejects(gpt.verifyIdToken(idToken(claims), { clientId: "oaiapp_1", nonce: "x", keys: [jwk] }), /another sign-in attempt/);
  await assert.rejects(gpt.verifyIdToken(idToken({ ...claims, iss: "https://evil" }), { clientId: "oaiapp_1", nonce: "n", keys: [jwk] }), /did not come from OpenAI/);
});

test("an expired access token is refreshed once, even when the reader's calls ask in parallel", async () => {
  signedIn({ expiresAt: Date.now() - 1 });
  fake((u, body) => {
    assert.equal(u.pathname, "/api/accounts/oauth/token");
    assert.deepEqual(body, { grant_type: "refresh_token", client_id: "oaiapp_1", refresh_token: "rt", resource: "https://api.openai.com/v1" });
    return json({ access_token: "at2", refresh_token: "rt2", expires_in: 3600 });
  });
  const tokens = await Promise.all([gpt.accessToken(), gpt.accessToken(), gpt.accessToken()]);
  assert.deepEqual(tokens, ["at2", "at2", "at2"]);
  assert.equal(calls.length, 1);
  assert.equal(gpt.loadStore().account.refreshToken, "rt2");
});

test("a refresh OpenAI refuses for good clears the tokens and asks for a new sign-in", async () => {
  signedIn({ expiresAt: Date.now() - 1 });
  fake(() => json({ error: "refresh_token_reused" }, 400));
  await assert.rejects(gpt.accessToken(), (e) => e.signInAgain && /--chatgpt-login/.test(e.message));
  const a = gpt.loadStore().account;
  assert.equal(a.refreshToken, undefined);
  assert.equal(a.clientId, "oaiapp_1");
});

test("a sign-in without plan usage never calls a model", async () => {
  signedIn({ planUsage: false });
  fake(() => assert.fail("no request expected"));
  await assert.rejects(gpt.accessToken(), (e) => e.code === "plan_usage_off");
});

test("a Responses call: system text goes to instructions, store false, stream true, no temperature or token cap", async () => {
  signedIn();
  fake((u, body) => {
    assert.equal(u.href, "https://api.openai.com/v1/responses");
    assert.deepEqual(body, { model: "gpt-test", instructions: "be brief", input: [{ role: "user", content: "hi" }], store: false, stream: true });
    return sse(completed("hello there"));
  });
  const r = await gpt.respond("gpt-test", [{ role: "system", content: "be brief" }, { role: "user", content: "hi" }]);
  assert.equal(r.text, "hello there");
  assert.equal(calls[0].auth, "Bearer at");
});

test("a usage limit, before or during the stream, stops the call with OpenAI's own wording and link", async () => {
  signedIn();
  fake(() => json({ error: { code: "subscription_sharing_usage_limit_exceeded", message: "limit" } }, 429));
  await assert.rejects(gpt.respond("m", [{ role: "user", content: "q" }]), (e) => e.stop && e.status === 429 && /Usage limit reached/.test(e.message) && e.message.includes(gpt.USAGE_URL));
  fake(() => sse([{ type: "response.output_text.delta", delta: "par" }, { type: "response.failed", response: { error: { code: "subscription_sharing_usage_limit_exceeded" } } }]));
  await assert.rejects(gpt.respond("m", [{ role: "user", content: "q" }]), (e) => e.stop && e.code === "subscription_sharing_usage_limit_exceeded");
});

test("a stream that ends without response.completed is not an answer", async () => {
  signedIn();
  fake(() => sse([{ type: "response.output_text.delta", delta: "half" }]));
  await assert.rejects(gpt.respond("m", [{ role: "user", content: "q" }]), (e) => e.code === "interrupted");
});

test("plan mode: chat() goes to the person's plan only, parses the JSON, and counts the tokens", async () => {
  signedIn();
  process.env.CHATGPT_MODEL = "gpt-test";
  tf.useChatGPTPlan(true);
  tf.resetUsage();
  fake((u, body) => {
    assert.equal(u.hostname, "api.openai.com");
    assert.match(body.instructions, /Answer with one JSON object/);
    return sse(completed('{"title":"t"}'));
  });
  const r = await tf.chat(tf.MODELS.writer, [{ role: "user", content: "q" }], { schema: { type: "object", required: ["title"], properties: { title: { type: "string" } } }, maxTokens: 9000, pick: "cohere/x" });
  assert.deepEqual(r.json, { title: "t" });
  assert.deepEqual(r.served, { provider: "chatgpt", model: "gpt-test" });
  assert.deepEqual(tf.usage.byProvider, { chatgpt: { calls: 1, models: ["gpt-test"] } });
  assert.equal(tf.usage.outputTokens, 7);
  delete process.env.CHATGPT_MODEL;
});

test("plan mode: with no model named, the first model the account lists is used", async () => {
  signedIn();
  tf.useChatGPTPlan(true);
  fake((u) => (u.pathname === "/v1/models"
    ? json({ models: [{ slug: "hidden", visibility: "hide" }, { slug: "gpt-a", display_name: "A", visibility: "list" }, { slug: "gpt-b", visibility: "list" }] })
    : sse(completed("plain text"))));
  const r = await tf.chat(tf.MODELS.planner, [{ role: "user", content: "q" }]);
  assert.equal(r.content, "plain text");
  assert.equal(calls.at(-1).body.model, "gpt-a");
});

test("the writer never moves to another billing route after the plan says stop", async () => {
  const stop = new gpt.ChatGPTError("Usage limit reached", { code: "subscription_sharing_usage_limit_exceeded", status: 429 });
  let tries = 0;
  await assert.rejects(writeWithFallback([], {}, { chatImpl: async () => { tries++; throw stop; } }), (e) => e === stop);
  assert.equal(tries, 1);
});

test("a refused code is retried once with the issued id, never a second registration", async () => {
  let nonce, exchanges = 0, opened = [];
  fake((u, body) => {
    if (u.pathname === "/.well-known/openid-configuration") return json({ jwks_uri: "https://auth.openai.com/.well-known/jwks.json" });
    if (u.pathname === "/.well-known/jwks.json") return json({ keys: [jwk] });
    if (u.pathname === "/api/accounts/oauth/token") {
      if (++exchanges === 1) return json({ error: "invalid_grant" }, 400);
      return json({ access_token: "at", refresh_token: "rt", expires_in: 3600, scope: gpt.SCOPES,
        id_token: idToken({ iss: "https://auth.openai.com", aud: "oaiapp_new", sub: "u", iat: now, exp: now + 600, nonce }) });
    }
    return json({}, 404);
  });
  const open = (url) => {
    const q = new URL(url).searchParams;
    nonce = q.get("nonce"); opened.push(q.get("client_id"));
    const back = new URL(q.get("redirect_uri"));
    back.search = new URLSearchParams({ code: `c${opened.length}`, state: q.get("state"), ...(opened.length === 1 ? { client_id: "oaiapp_new" } : {}) }).toString();
    setTimeout(() => realFetch(back), 20);
    return true;
  };
  await gpt.signIn({ open, log: () => {} });
  assert.deepEqual(opened, ["dynamic_agent_client", "oaiapp_new"]);
  assert.equal(gpt.loadStore().account.clientId, "oaiapp_new");
  assert.equal(gpt.loadStore().pendingClientId, undefined);
});
