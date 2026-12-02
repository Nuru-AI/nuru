// Paying from the person's Sippar sign-in through the `sippar` command (lib/sippar-pay.mjs). The door answers below
// follow the shapes the command printed live; the command itself is replaced by a recorded script. node --test
import { test } from "node:test";
import assert from "node:assert/strict";
import { asPaidPost, quotedPrice, sellAnswerOf, sipparWallet, sipparCommand } from "../lib/sippar-pay.mjs";
import { paidPost, paidPostAsync, paymentOf } from "../lib/pay.mjs";

const text = (v) => ({ type: "text", text: typeof v === "string" ? v : JSON.stringify(v) });
const quote = (price) => ({ content: [text({ success: true, data: { product: { id: "p", priceUSD: 0.001 }, quote: { priceUSD: price, input: {} } } })], isError: false });
// The shape a live buy answered on 2026-12-02 (a $0.003 Google search paid from an Unlock card): the door's own wrapper
// around the sell door's body, and the product's result again in structuredContent.
const delivered = (result, { tx = "0xabc", price = 0.003, source = "card" } = {}) => ({
  content: [
    text({ success: true, data: { productId: "p", priceUSD: price, result: { success: true, data: { product: "p", paid: true, rail: "base-x402", paymentTx: tx, amountUSD: price, result }, timestamp: "t" } } }),
    text("Paid $0.003 from the person's Unlock card."),
  ],
  structuredContent: { state: "delivered", product: { id: "p", priceUSD: price }, paymentTx: tx, rail: "base-x402", paymentSource: source, result },
});
const products = { content: [text({ success: true, data: { products: [{ id: "sippar-web-search" }, { id: "workflow-planner" }] } })] };

/** A recorded `sippar` command: answers by its first word, and keeps every call. */
function fakeRun(answers) {
  const calls = [];
  const run = async (args, opts = {}) => {
    calls.push({ args, input: opts.input });
    const a = answers[args[0]];
    const v = typeof a === "function" ? a(args, calls) : a;
    return v === undefined ? { code: 1, json: null, stderr: "no answer" } : v.code !== undefined ? v : { code: 0, json: v, stderr: "" };
  };
  return { run, calls };
}
const idFor = (url) => url.split("/").pop();
const base = { status: { signedIn: true }, products };

test("a delivered buy reads as a sell door's own answer, with what paid it", () => {
  const r = asPaidPost(delivered({ organic: [{ title: "a" }] }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.data.data.result, { organic: [{ title: "a" }] });
  assert.equal(r.data.data.product, "p");
  assert.deepEqual(paymentOf(r), { priceUsd: 0.003, tx: "0xabc", payTo: undefined, source: "card" });
});

test("nothing paid it: a refusal with no payment, saying so", () => {
  const r = asPaidPost({ content: [text("{}")], structuredContent: { state: "payment_required", product: { priceUSD: 0.05 } } });
  assert.equal(r.status, 402);
  assert.equal(paymentOf(r), null);
  assert.match(r.data.error, /none of your Sippar sources paid it \(\$0.05\)/);
});

test("a failure the door says was paid stays in the ledger as paid and not delivered", () => {
  const r = asPaidPost({ isError: true, content: [text("The seller failed after payment.")], structuredContent: { state: "failed", paymentTx: "card:9", product: { priceUSD: 0.05 } } });
  assert.equal(r.ok, false);
  const p = paymentOf(r);
  assert.equal(p.tx, "card:9");
  assert.equal(p.delivered, false);
});

test("a signed-out answer from the command says to sign in", () => {
  const r = asPaidPost({ error: "This needs you signed in to Sippar.", code: "signin", exit: 3 });
  assert.equal(r.status, 401);
  assert.match(r.data.error, /sippar login/);
});

test("the quote is read from the door's own answer", () => {
  assert.equal(quotedPrice(quote(0.05)), 0.05);
  assert.equal(quotedPrice({ content: [text("not json")] }), null);
  assert.equal(sellAnswerOf({ content: [text("hello"), text({ success: true, data: {} })] }).success, true);
});

test("a purchase is quoted, then bought at that price from the named source with its own key", async () => {
  const f2 = fakeRun({ ...base, products: (args) => (args[1] ? quote(0.003) : products), buy: delivered({ ok: 1 }) });
  const w = await sipparWallet({ from: "card", idFor, run: f2.run });
  const r = await paidPost(w, "https://x/sell/sippar-web-search", { query: "q" });
  assert.equal(r.ok, true);
  const buy = f2.calls.find((c) => c.args[0] === "buy");
  assert.deepEqual(buy.input, { query: "q" });
  const at = (k) => buy.args[buy.args.indexOf(k) + 1];
  assert.equal(buy.args[1], "sippar-web-search");
  assert.equal(at("--from"), "card");
  assert.equal(at("--max-usd"), "0.003");
  assert.match(at("--key"), /^nuru-[0-9a-f-]{36}$/);
});

test("an unknown outcome is asked once more with the same key, never a new one", async () => {
  let n = 0;
  const f = fakeRun({ ...base, products: (args) => (args[1] ? quote(0.003) : products), buy: () => (++n === 1 ? { code: null, json: null, stderr: "", timedOut: true } : delivered({ ok: 1 })) });
  const w = await sipparWallet({ idFor, run: f.run });
  const r = await paidPost(w, "https://x/sell/sippar-web-search", { query: "q" });
  assert.equal(r.ok, true);
  const keys = f.calls.filter((c) => c.args[0] === "buy").map((c) => c.args[c.args.indexOf("--key") + 1]);
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);
});

test("a quote over the cap is refused before anything is bought", async () => {
  const f = fakeRun({ ...base, products: (args) => (args[1] ? quote(0.2) : products) });
  const w = await sipparWallet({ idFor, run: f.run });
  const r = await paidPostAsync(w, "https://x/sell/workflow-planner", { a: 1 }, { maxPriceUsd: 0.15 });
  assert.equal(r.refused, true);
  assert.equal(f.calls.some((c) => c.args[0] === "buy"), false);
});

test("a product the door does not sell is refused with nothing bought", async () => {
  const f = fakeRun(base);
  const w = await sipparWallet({ idFor, run: f.run });
  const r = await paidPost(w, "https://x/sell/antseed-x-social", {});
  assert.equal(r.status, 404);
  assert.equal(f.calls.some((c) => c.args[0] === "buy"), false);
});

test("a slow product is collected with sippar read until it is delivered, and the price-built body is the one bought", async () => {
  let reads = 0;
  const f = fakeRun({
    ...base, products: (args) => (args[1] ? quote(0.1) : products),
    buy: { content: [text("Running.")], structuredContent: { state: "in_flight", purchaseId: "pur-1", paymentTx: "card:5", product: { priceUSD: 0.1 } } },
    read: () => (++reads < 2 ? { content: [text("Running.")], structuredContent: { state: "in_flight", purchaseId: "pur-1" } } : delivered({ text: "{}" }, { tx: "card:5", price: 0.1 })),
  });
  const waits = [];
  const w = await sipparWallet({ idFor, run: f.run, sleep: async () => {}, everyMs: 0 });
  const r = await paidPostAsync(w, "https://x/sell/workflow-planner", { budget: "0.30" }, { bodyForPrice: (p) => ({ budget: (0.3 - p).toFixed(2) }), maxPriceUsd: 0.15, onWait: (x) => waits.push(x) });
  assert.equal(r.ok, true);
  assert.equal(r.tx, "card:5");
  assert.equal(r.priceUsd, 0.1);
  assert.deepEqual(f.calls.find((c) => c.args[0] === "buy").input, { budget: "0.20" });
  assert.equal(reads, 2);
  assert.ok(waits.length >= 2);
  assert.ok(f.calls.filter((c) => c.args[0] === "read").every((c) => c.args[1] === "pur-1" && c.args.includes("--full")));
});

test("not signed in: the payer says to run sippar login, before anything is bought", async () => {
  const f = fakeRun({ status: { signedIn: false }, products });
  await assert.rejects(sipparWallet({ idFor, run: f.run }), /sippar login/);
});

test("the command is found on PATH, or run from the path SIPPAR_BIN names", () => {
  assert.deepEqual(sipparCommand({}), ["sippar"]);
  assert.deepEqual(sipparCommand({ SIPPAR_BIN: "/x/bin/sippar.mjs" }), [process.execPath, "/x/bin/sippar.mjs"]);
});
