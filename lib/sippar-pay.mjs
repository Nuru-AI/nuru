// Paying from the person's own Sippar sign-in (an Unlock card, a pass or a budget) instead of a wallet key on this
// computer. Nuru does not sign anything here: it runs the `sippar` command, which signs in to Sippar once with a code
// and buys each product through Sippar's door, paid from the source the person chose. Command line only (cli.mjs
// --sippar); the hosted page keeps its own wallet.
//
// Each purchase is quoted first (free, the exact price of this request) and bought with that price as its cap, from one
// named source, with its own purchase key. A purchase whose outcome is unknown (the command crashed or timed out) is
// asked once more with the same key, which returns the purchase already made and never pays twice.
import { spawn } from "child_process";
import { randomUUID } from "crypto";

const CALL_TIMEOUT_MS = Number(process.env.SIPPAR_CALL_TIMEOUT_MS || 330_000);

/** How to start the `sippar` command: SIPPAR_BIN (a path to its .mjs, or another name), else `sippar` on PATH. */
export function sipparCommand(env = process.env) {
  const bin = env.SIPPAR_BIN || "sippar";
  return /\.(mjs|js)$/.test(bin) ? [process.execPath, bin] : [bin];
}

/** Run one `sippar` command with --json; `input` goes to its stdin. Resolves { code, json, stderr, timedOut }. */
export function runSippar(args, { input, timeoutMs = CALL_TIMEOUT_MS, cmd = sipparCommand() } = {}) {
  return new Promise((resolve) => {
    let out = "", err = "", done = false;
    let child;
    try { child = spawn(cmd[0], [...cmd.slice(1), ...args, "--json"], { stdio: ["pipe", "pipe", "pipe"] }); }
    catch (e) { return resolve({ code: null, json: null, stderr: String(e.message || e), timedOut: false }); }
    const timer = setTimeout(() => { if (!done) { done = true; child.kill("SIGKILL"); resolve({ code: null, json: null, stderr: err, timedOut: true }); } }, timeoutMs);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => { if (!done) { done = true; clearTimeout(timer); resolve({ code: null, json: null, stderr: `${e.code === "ENOENT" ? "the sippar command is not installed" : e.message}`, timedOut: false }); } });
    child.on("close", (code) => {
      if (done) return;
      done = true; clearTimeout(timer);
      let json = null;
      try { json = JSON.parse(out); } catch {}
      resolve({ code, json, stderr: err, timedOut: false });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input === undefined ? "" : JSON.stringify(input));
  });
}

/** The sell door's own answer ({ success, data }) inside a door result, when its first text block holds one. */
export function sellAnswerOf(result) {
  for (const p of result?.content || []) {
    if (p?.type !== "text" || !String(p.text).trim().startsWith("{")) continue;
    try { const v = JSON.parse(p.text); if (v && typeof v === "object" && ("success" in v || "data" in v)) return v; } catch {}
  }
  return null;
}

/** The sell door's own body inside a purchase answer. The door wraps it ({ success, data: { productId, priceUSD,
 *  result: <the sell door's { success, data }> } }, read live 2026-12-02); an answer not wrapped is taken as it is. */
export function sellBodyOf(result) {
  const outer = sellAnswerOf(result);
  const inner = outer?.data?.result;
  return inner && typeof inner === "object" && ("success" in inner || "data" in inner) && inner.data && typeof inner.data === "object" ? inner : outer;
}

const textOf = (result) => (result?.content || []).filter((p) => p?.type === "text").map((p) => p.text).join(" ").replace(/\s+/g, " ").trim();

/** The exact price of this request, from a `sippar products <id> --input` answer, or null. */
export function quotedPrice(result) {
  const d = sellAnswerOf(result)?.data;
  const p = d?.quote?.priceUSD ?? d?.product?.priceUSD;
  return Number.isFinite(Number(p)) && p !== null ? Number(p) : null;
}

/**
 * One door answer for a purchase, in the shape Nuru's paidPost returns ({ ok, status, data, priceUsd }), so the rest of
 * Nuru reads it as it reads a sell door's own answer: the product's result under data.data.result, what was paid under
 * data.data.paymentTx and amountUSD, and a paid failure marked paid at the top so the ledger keeps it.
 */
export function asPaidPost(result, { priceUsd = null } = {}) {
  if (!result) return { ok: false, status: 0, data: { error: "the sippar command gave no answer" }, priceUsd: 0 };
  if (result.error && !result.content) {
    const signin = result.code === "signin" || result.exit === 3;
    return { ok: false, status: signin ? 401 : 502, data: { error: signin ? "Not signed in to Sippar: run `sippar login` once." : String(result.error) }, priceUsd: 0 };
  }
  const sc = result.structuredContent || {};
  const sell = sellBodyOf(result);
  const source = sc.paymentSource || sc.rail || undefined;
  if (sc.state === "payment_required") {
    return { ok: false, status: 402, data: { error: `none of your Sippar sources paid it ($${sc.product?.priceUSD ?? sc.challenge?.priceUSD ?? priceUsd ?? "?"}); see \`sippar sources\` and \`sippar budget\`` }, priceUsd: 0 };
  }
  if (sc.state === "in_flight") {
    return { ok: false, status: 202, inFlight: true, purchaseId: sc.purchaseId || null, tx: sc.paymentTx || null, data: { note: sc.note || "still running" }, priceUsd: sc.product?.priceUSD ?? priceUsd ?? 0, source };
  }
  const tx = sc.paymentTx || sell?.data?.paymentTx || null;
  const amount = Number(sc.product?.priceUSD ?? sell?.data?.amountUSD ?? priceUsd ?? 0);
  if (sc.state === "delivered" && !result.isError) {
    const inner = sell?.data && typeof sell.data === "object" ? sell.data : {};
    const data = { success: true, data: { ...inner, result: inner.result ?? sc.result, ...(tx ? { paymentTx: tx } : {}), amountUSD: amount } };
    return { ok: true, status: 200, data, priceUsd: amount, tx, source, free: !!sc.free };
  }
  // A failure. When the door names a payment, the money moved: it is marked so the ledger keeps it.
  const error = (sell?.error || sell?.data?.error || textOf(result) || "the purchase failed").toString().slice(0, 400);
  return { ok: false, status: Number(sell?.status) || 502, data: { success: false, error, ...(tx ? { paid: true, paymentTx: tx, amountUSD: amount } : {}) }, priceUsd: tx ? amount : 0, tx, source };
}

/**
 * A payer that buys through the person's Sippar sign-in. `from` names the source that pays ("card", "pass", "budget",
 * or an id from `sippar sources`); it is passed on every purchase and pays first, and when it cannot, Sippar may pay
 * from another of the person's sources (each answer names which).
 * `idFor(url)` gives the product id a sell URL belongs to.
 */
export async function sipparWallet({ from = "card", idFor, run = runSippar, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), everyMs = 10_000 } = {}) {
  const st = await run(["status"]);
  if (st.code === null) throw new Error(`Could not run the sippar command: ${st.stderr || "no answer"}`);
  if (!st.json?.signedIn) throw new Error("Not signed in to Sippar on this computer: run `sippar login` once, then try again.");
  const list = await run(["products"]);
  const rows = sellAnswerOf(list.json)?.data?.products || [];
  const onDoor = new Set(rows.map((p) => p.id));
  if (!onDoor.size) throw new Error("Could not read Sippar's product list through the sippar command.");

  async function buyOnce(id, body, cap, key) {
    const args = ["buy", id, "--input", "-", "--from", from, "--key", key, ...(cap ? ["--max-usd", String(cap)] : [])];
    let r = await run(args, { input: body });
    // Unknown outcome: the same key once more returns the purchase already made and never pays twice.
    if (!r.json) r = await run(args, { input: body });
    return r;
  }

  async function collect(first, maxWaitMs, onWait) {
    let out = first;
    const started = Date.now();
    while (out.inFlight && out.purchaseId && Date.now() - started < maxWaitMs) {
      await sleep(everyMs);
      onWait({ seconds: Math.round((Date.now() - started) / 1000) });
      const r = await run(["read", out.purchaseId, "--full"]);
      if (!r.json) continue;
      const next = asPaidPost(r.json, { priceUsd: out.priceUsd });
      if (next.inFlight) continue;
      out = { ...next, tx: next.tx || out.tx, priceUsd: next.priceUsd || out.priceUsd, source: next.source || out.source, collected: true };
    }
    if (out.inFlight) return { ...out, ok: false, status: 504, data: { ...(out.tx ? { paid: true, paymentTx: out.tx, amountUSD: out.priceUsd } : {}), error: `still running after ${Math.round(maxWaitMs / 1000)} s; read it later with: sippar read ${out.purchaseId}` } };
    return out;
  }

  /** One purchase of the product behind a sell URL. `maxPriceUsd` refuses a quote over it before anything is paid. */
  async function post(url, body, { maxPriceUsd, bodyForPrice, maxWaitMs = 300_000, onWait = () => {} } = {}) {
    const id = idFor(url);
    if (!id || !onDoor.has(id)) return { ok: false, status: 404, data: { error: `${id || url} is not sold through the sippar command` }, priceUsd: 0, refused: true };
    const q = await run(["products", id, "--input", "-"], { input: body });
    const price = quotedPrice(q.json);
    if (price === null) return { ok: false, status: 400, data: { error: `${id}: no price for this request (${textOf(q.json).slice(0, 200) || q.stderr.slice(0, 200)})` }, priceUsd: 0, refused: true };
    if (maxPriceUsd !== undefined && price > maxPriceUsd + 1e-9) return { ok: false, status: 402, data: { error: `asked $${price}, more than $${maxPriceUsd}` }, priceUsd: 0, refused: true };
    const paidBody = bodyForPrice ? bodyForPrice(price) : body;
    const key = `nuru-${randomUUID()}`;
    const r = await buyOnce(id, paidBody, price, key);
    const first = r.json ? asPaidPost(r.json, { priceUsd: price }) : { ok: false, status: 0, data: { error: r.timedOut ? "the sippar command timed out" : r.stderr.slice(0, 300) || "the sippar command gave no answer" }, priceUsd: 0 };
    const out = first.inFlight ? await collect(first, maxWaitMs, onWait) : first;
    return { ...out, productId: id, key, quotedUsd: price, from };
  }

  return {
    viaSippar: true,
    address: `your Sippar sign-in (paying from ${from})`,
    from,
    onDoor,
    balance: async () => null,
    post,
  };
}
