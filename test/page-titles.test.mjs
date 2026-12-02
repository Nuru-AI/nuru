// A page read whole carries no title of its own; it was named after the product, and briefs cited "'Web Content
// Extraction' pages" (Nuru-AI/sippar#9186). No network: the seller is faked over recorded answers. node --test
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "fs";
import { itemsOf } from "../lib/planner.mjs";
import { docsFrom, pageTitle, hostOf, runCatalogPlan, evidenceLine, namesSamePage } from "../lib/agent.mjs";
import { loadCatalog } from "../lib/catalog.mjs";

const fx = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
const catalogBody = readFileSync(new URL("./fixtures/catalog-2026-11-07.json", import.meta.url), "utf8");
const catalog = await loadCatalog({ fetchImpl: async () => new Response(catalogBody), free: [] });
const product = catalog.byId["web-content"];
// The page Nuru read on 2026-12-02 (run 2026-12-02T13-50-57-432Z), cut short: a reading time, then its own heading.
const xpay = { url: "https://www.xpay.sh/blog/article/how-publishers-monetize-ai-traffic/", provider: "apify", content: { final_url: "https://www.xpay.sh/blog/article/how-publishers-monetize-ai-traffic/", outputs: { markdown: "12 min read\n\n# How Publishers Are Making AI Agents Pay for Content\n\n###### xpay Team\n\n## The Invisible Revenue Leak\n\nPublishers lose traffic to AI answers every day." } } };

test("a page with its own heading is titled by it, published by its site, and still says how it was read", () => {
  const docs = docsFrom(product, itemsOf("web-content", xpay), xpay, 2);
  assert.equal(docs.length, 1);
  assert.equal(docs[0].title, "How Publishers Are Making AI Agents Pay for Content");
  assert.equal(docs[0].publisher, "xpay.sh");
  assert.equal(docs[0].via, product.name);
  assert.notEqual(docs[0].title, product.name);
});

test("a page with no heading is titled by its address, never by the product", () => {
  const page = fx("paid/web-content-apify.json");
  const [doc] = docsFrom(product, itemsOf("web-content", page), page, 3);
  assert.equal(doc.title, "stripe.com/about");
  assert.equal(doc.publisher, "stripe.com");
  assert.equal(doc.titleFrom, "address");
});

test("a heading deep in the page names a section, not the page; links and marks are taken out of a heading", () => {
  const deep = "Intro text. ".repeat(100) + "\n## A section far down\n";
  assert.deepEqual(pageTitle(deep, "https://www.example.com/a/b/"), { title: "example.com/a/b", from: "address" });
  assert.deepEqual(pageTitle("## [**Pricing**](/pricing) ##\nbody", "https://x.io/"), { title: "Pricing", from: "heading" });
  assert.equal(hostOf("not a url"), "");
});

test("a search result that names itself keeps its own title, and is never titled by the product", () => {
  const tavily = fx("paid/web-search.json");
  const p = catalog.byId["tavily-web-search"];
  const items = itemsOf(p.id, tavily);
  const docs = docsFrom(p, items, tavily, 1);
  assert.ok(docs.length > 0);
  const own = new Map(items.filter((it) => it.title).map((it) => [it.url, String(it.title).slice(0, 200)]));
  // The search's own written answer has no link and is named after the product on purpose; every linked result is not.
  for (const d of docs.filter((x) => x.url)) {
    if (own.has(d.url)) assert.ok(d.title === own.get(d.url) && d.titleFrom === undefined, d.title);
    else assert.ok(d.titleFrom === "heading" || d.titleFrom === "address", `${d.url}: ${d.title}`);
    assert.notEqual(d.title, p.name);
    // #9190: a linked result is published by its page's site, and still says the search found it.
    assert.equal(d.publisher, hostOf(d.url));
    assert.equal(d.via, p.name);
  }
  assert.ok(docs.some((d) => own.has(d.url)));
});

// A for-each read of Google's results: the page with no heading takes the title of the result that led to it.
const google = fx("paid/google-results.json");
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const offer = (usd) => json({ x402Version: 2, accepts: [{ scheme: "exact", network: "eip155:8453", amount: String(Math.round(usd * 1e6)), payTo: "0xpay" }] }, 402);
const delivered = (result, tx, usd) => json({ success: true, data: { result, paymentTx: tx, amountUSD: usd } });
let doors, realFetch;
const sellId = (url) => String(url).split("/").pop();
beforeEach(() => { realFetch = globalThis.fetch; globalThis.fetch = async (url) => doors[sellId(url)].probe(); });
afterEach(() => { globalThis.fetch = realFetch; });
const wallet = { paidFetch: async (url) => doors[sellId(url)].paid() };

async function readGoogle(page) {
  doors = {
    "google-results": { probe: () => offer(0.0025), paid: () => delivered(google, "0xg", 0.0025) },
    "web-content": { probe: () => offer(0.0035), paid: () => delivered(page, "0xw", 0.0035) },
  };
  const run = { steps: [], events: [] };
  await runCatalogPlan({ run, plan: { steps: [
    { id: "s1", product: "sippar-web-search", input: { query: "agent payments" } },
    { id: "s2", move: "for_each", from: ["s1"], args: { product: "web-content", input: { url: "{{item.url}}" }, max: 3 } },
  ] }, catalog, wallet, emit: () => {} });
  return run.steps.find((s) => s.id === "s2").documents;
}

test("a page read from a search result, with no heading of its own, takes that result's title", async () => {
  const read = await readGoogle(fx("paid/web-content-apify.json"));
  const want = google.response.results.slice(0, 3).map((r) => r.title);
  assert.deepEqual(read.map((d) => d.title), want);
  assert.ok(read.every((d) => d.title !== product.name && d.publisher === "stripe.com"));
});

test("a page whose heading names the same page as its search result keeps its own, fuller heading", async () => {
  const first = google.response.results[0].title.replace(/\s*[|-][^|-]*$/, "").replace(/\s*\.\.\.$/, "");
  const heading = `${first}: the full guide`;
  const page = { ...xpay, content: { ...xpay.content, outputs: { markdown: `# ${heading}\n\nAgents pay per request with a signed header, and the seller is told when payment is done.` } } };
  const [d] = await readGoogle(page);
  assert.equal(d.title, heading);
  assert.equal(d.titleFrom, "heading");
});

// #9190: the site is the publisher only when the link is the item's own page.
test("a medium.com result found by Tavily is published by medium.com, and its evidence line says Tavily found it", () => {
  const tavily = fx("paid/web-search.json");
  const p = catalog.byId["tavily-web-search"];
  const d = docsFrom(p, itemsOf(p.id, tavily), tavily, 1).find((x) => /medium\.com/.test(x.url || ""));
  assert.equal(d.publisher, "medium.com");
  const line = evidenceLine({ id: "C1", publisher: d.publisher, via: d.via, url: d.url, claim: "c", quote: "q" }, d);
  assert.match(line, /^C1 \(medium\.com; page: ".+" https:\/\/(www\.)?medium\.com\/\S+, found by Web Search \(Tavily\)\)/);
});

test("a link that leads elsewhere (a hotel's map) leaves the product as publisher; a job names its own job board", () => {
  const hotel = { name: "Hotel Sippar", full_address: "1 Main Street, Lisbon, Portugal", place_link: "https://www.google.com/maps/place/x", rating: 4.5 };
  const [h] = docsFrom({ id: "sippar-hotel-search", name: "Hotel Search" }, [hotel], { response: { data: [hotel] } }, 1);
  assert.equal(h.publisher, "Hotel Search");
  const job = { job_title: "Payments engineer", employer_name: "Acme", employer_website: "https://acme.com", job_publisher: "LinkedIn", job_apply_link: "https://www.linkedin.com/jobs/1", job_location: "Remote, anywhere in Europe" };
  const [j] = docsFrom({ id: "sippar-job-search", name: "Job Search" }, [job], { response: { data: { jobs: [job] } } }, 1);
  assert.equal(j.publisher, "LinkedIn");
});

// The 15 pages read on the demo page on 2026-12-02 (run 2026-12-02T15-39-45-262Z): four first headings named a section.
const READ_2026_12_02 = [
  ["Introducing pay per crawl: Enabling content owners to charge AI crawlers for access", "Introducing pay per crawl: Enabling content owners to charge AI ...", true],
  ["Why there is no rate card to copy", "What should publishers charge AI crawlers per crawl? - blankspace", false],
  ["A new approach to content control and monetization", "Why Cloudflare's Pay-Per-Crawl Alone Won't Stop AI Agents", false],
  ["AI content scraping and publisher compensation", "AI content scraping and publisher compensation - LinkedIn", true],
  ["x402", "x402", true],
  ["Powering AI commerce with the new Agent Payments Protocol (AP2)", "Announcing Agent Payments Protocol (AP2) | Google Cloud Blog", true],
  ["Introduction", "AI Agents That Pay for Themselves: How the x402 Protocol Works | Nodit", false],
  ["Agentic payments protocols compared: Which is best for your AI agents? (MPP, ACP, AP2, x402)", "Which is best for your AI agents? (MPP, ACP, AP2, x402) - Crossmint", true],
  ["Agent Payments Protocol (AP2)", "AP2 - Agent Payments Protocol Documentation", true],
  ["Linux Foundation Announces Operational Launch of x402 Foundation", "Linux Foundation Announces Operational Launch of x402 ...", true],
  ["Definition", "x402 - AI Search & GEO Glossary - Promptwatch", false],
];

test("a heading that shares few words with the search result's title names a section, not the page", () => {
  for (const [heading, found, same] of READ_2026_12_02) assert.equal(namesSamePage(heading, found), same, heading);
  assert.equal(namesSamePage("", "anything"), false);
});

test("a page whose first heading is a section takes the title of the search result that led to it", async () => {
  const page = { ...xpay, content: { ...xpay.content, outputs: { markdown: "# Introduction\n\nAgents pay per request with a signed header, and the seller is told when payment is done." } } };
  const read = await readGoogle(page);
  const want = google.response.results.slice(0, 3).map((r) => r.title);
  assert.deepEqual(read.map((d) => d.title), want);
  assert.ok(read.every((d) => d.titleFrom === "search result"));
});
