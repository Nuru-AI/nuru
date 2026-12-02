// NVIDIA Nemotron for Nuru's own model calls (OpenAI-compatible APIs), from the first provider that answers.
//
// Providers, in order; one without the key it needs is skipped. The playground runs free first (Elad, 2026-10-30: free
// Nemotron for users as a trial of the service): Ultra calls (plan, write) try BlockRun's free Ultra first, and Super calls
// (reading each source) try Nebius Token Factory first, since BlockRun has no free Super. NEMOTRON_PROVIDERS sets the
// Ultra order (default "blockrun,tokenfactory,openrouter"), NEMOTRON_PROVIDERS_SUPER the Super order (default
// "tokenfactory,openrouter,blockrun").
//   tokenfactory  Nebius Token Factory, paid, needs NEBIUS_API_KEY.
//   blockrun      BlockRun's free NVIDIA Nemotron 3 Ultra, no account and no key (blockrun.ai/api/v1).
//   openrouter    OpenRouter's free Nemotron (":free" ids), needs OPENROUTER_API_KEY.
// With no key at all, Nuru runs on BlockRun's free Nemotron. A provider that errors, times out, or answers from a model
// that is not Nemotron (BlockRun silently swaps a retired free id for another live model) is passed over for the next.
// The free routes run on NVIDIA's own hosted endpoint; NVIDIA's API Trial Terms govern it.
import { respond as respondOnPlan, listModels as planModels, ChatGPTError } from "./chatgpt.mjs";

const MODEL_TIMEOUT_MS = Number(process.env.MODEL_TIMEOUT_MS || 180000);
// A free route's Nemotron reasons before it answers, and its reasoning counts against max_tokens. Replayed on BlockRun on
// 2026-11-07 (#7065), the brief's writer used 4,666 and 5,495 reasoning tokens of a 6,000 allowance, and the second ran
// out mid-JSON ("no JSON object in the answer"), so the run fell to the paid route. With 16,000, three of three finished
// (2,683 to 3,711 reasoning tokens). The free routes cost nothing per token, so they get at least this much room.
export const FREE_MIN_TOKENS = Number(process.env.FREE_MIN_TOKENS || 16000);

export const MODELS = {
  planner: process.env.PLANNER_MODEL || "nvidia/Nemotron-3-Ultra-550b-a55b",
  worker: process.env.WORKER_MODEL || "nvidia/nemotron-3-super-120b-a12b",
  writer: process.env.WRITER_MODEL || "nvidia/Nemotron-3-Ultra-550b-a55b",
};

const isUltra = (m) => /ultra/i.test(m);
/** Each provider: where it is, the key it needs, and its own id for a Nuru model (Ultra or Super). */
export const PROVIDERS = {
  tokenfactory: {
    base: () => process.env.TOKEN_FACTORY_BASE_URL || "https://api.tokenfactory.nebius.com/v1",
    key: () => process.env.NEBIUS_API_KEY,
    needsKey: true,
    id: (m) => m,
    schema: true,
  },
  blockrun: {
    base: () => process.env.BLOCKRUN_BASE_URL || "https://blockrun.ai/api/v1",
    key: () => undefined,
    needsKey: false,
    free: true,
    // BlockRun's free tier has Nemotron 3 Ultra but no Super: Super's calls go to Ultra there.
    id: () => "nvidia/nemotron-3-ultra-550b",
    schema: false,
  },
  openrouter: {
    base: () => process.env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1",
    key: () => process.env.OPENROUTER_API_KEY,
    needsKey: true,
    id: (m) => (isUltra(m) ? "nvidia/nemotron-3-ultra-550b-a55b:free" : "nvidia/nemotron-3-super-120b-a12b:free"),
    schema: false,
    free: true,
  },
};

/** The providers to try for this model, in order: the configured list, less any that needs a key it does not have. */
export function providerOrder(model = MODELS.planner, env = process.env) {
  const list = isUltra(model) ? env.NEMOTRON_PROVIDERS || "blockrun,tokenfactory,openrouter" : env.NEMOTRON_PROVIDERS_SUPER || "tokenfactory,openrouter,blockrun";
  const names = String(list).split(",").map((s) => s.trim()).filter((s) => PROVIDERS[s]);
  return names.filter((n) => !PROVIDERS[n].needsKey || PROVIDERS[n].key());
}

export const usage = { calls: 0, inputTokens: 0, outputTokens: 0, byModel: {}, byProvider: {} };
/** Start a run's count from zero (the counts were shared across every run since the server started). */
export function resetUsage() {
  Object.assign(usage, { calls: 0, inputTokens: 0, outputTokens: 0, byModel: {}, byProvider: {} });
}

/* ───────── The free models a visitor may pick (Elad, 2026-10-30: "add a model picker so users can choose other free
   models"). BlockRun's own catalog, read live: every chat model it prices at $0 in and out and marks available. The
   picked model plans and writes the brief; reading each source stays on Nemotron Super. ───────── */
export const DEFAULT_FREE_MODEL = "nvidia/nemotron-3-ultra-550b";
const FREE_TTL_MS = 10 * 60_000;
let freeCache = { at: 0, list: [] };
export async function freeModels(now = Date.now()) {
  if (now - freeCache.at < FREE_TTL_MS && freeCache.list.length) return freeCache.list;
  const r = await fetch(`${PROVIDERS.blockrun.base()}/models`, { signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`free models: ${r.status}`);
  const rows = (await r.json()).data || [];
  const list = rows
    .filter((m) => m.pricing?.input === 0 && m.pricing?.output === 0 && m.available !== false && (m.categories || []).includes("chat"))
    .map((m) => ({ id: m.id, name: m.name || m.id, owner: m.owned_by || m.id.split("/")[0], categories: m.categories || [] }))
    .sort((a, b) => (a.id === DEFAULT_FREE_MODEL ? -1 : b.id === DEFAULT_FREE_MODEL ? 1 : a.name.localeCompare(b.name)));
  freeCache = { at: now, list };
  return list;
}
/** Does the model that answered match the one asked for? Vendor prefix and punctuation ignored; BlockRun adds "-nim". */
const norm = (s) => String(s || "").toLowerCase().replace(/^[^/]+\//, "").replace(/[^a-z0-9]/g, "");
export const sameModel = (served, asked) => !served || norm(served).startsWith(norm(asked));

export async function listModels() {
  const p = PROVIDERS[providerOrder(MODELS.planner)[0]];
  const r = await fetch(`${p.base()}/models`, { headers: p.key() ? { Authorization: `Bearer ${p.key()}` } : {} });
  if (!r.ok) throw new Error(`models: ${r.status} ${await r.text()}`);
  return (await r.json()).data.map((m) => m.id);
}

/* ───────── The person's own ChatGPT plan (lib/chatgpt.mjs). Turned on only by the command line (cli.mjs --chatgpt),
   never by an environment variable, so the hosted page cannot switch to it. In this mode every model call goes to the
   person's plan and nowhere else: OpenAI's rule is that an error stops the call, and no other billing route is tried.
   CHATGPT_MODEL picks the model for planning and writing, CHATGPT_WORKER_MODEL for reading each source; by default both
   are the first model this ChatGPT account lists. ───────── */
let onPlan = false;
export function useChatGPTPlan(on = true) { onPlan = !!on; }
export const usingChatGPTPlan = () => onPlan;
/** The model a role will name in a run's events and record: on the person's plan, the plan model (or the plan's own default). */
export function modelLabel(model) {
  if (!onPlan) return model;
  const own = model === MODELS.worker ? process.env.CHATGPT_WORKER_MODEL || process.env.CHATGPT_MODEL : process.env.CHATGPT_MODEL;
  return `chatgpt:${own || "first listed model"}`;
}

async function planSlug(model) {
  const own = model === MODELS.worker ? process.env.CHATGPT_WORKER_MODEL || process.env.CHATGPT_MODEL : process.env.CHATGPT_MODEL;
  return own || (await planModels())[0].slug;
}

async function chatOnPlan(model, messages, { schema, json }) {
  const slug = await planSlug(model);
  const msgs = schema
    ? [...messages, { role: "system", content: `Answer with one JSON object and nothing else, matching this JSON Schema exactly (every required field, with these names and types):\n${JSON.stringify(schema)}` }]
    : json ? [...messages, { role: "system", content: "Answer with one JSON object and nothing else." }] : messages;
  let last;
  // One more try on the same plan when the answer is not the JSON asked for; never another provider.
  for (let attempt = 1; attempt <= 2; attempt++) {
    const started = Date.now();
    const { text, response } = await respondOnPlan(slug, msgs);
    const u = response.usage || {};
    const served = { provider: "chatgpt", model: response.model || slug };
    usage.calls++;
    usage.inputTokens += u.input_tokens || 0;
    usage.outputTokens += u.output_tokens || 0;
    const m = (usage.byModel[served.model] ||= { calls: 0, inputTokens: 0, outputTokens: 0 });
    m.calls++; m.inputTokens += u.input_tokens || 0; m.outputTokens += u.output_tokens || 0;
    const pv = (usage.byProvider.chatgpt ||= { calls: 0, models: [] });
    pv.calls++; if (!pv.models.includes(served.model)) pv.models.push(served.model);
    if (!schema && !json) return { content: text, ms: Date.now() - started, served };
    try {
      const parsed = parseJsonObject(text);
      const misfit = schema ? schemaMismatch(parsed, schema) : null;
      if (misfit) throw new Error(`JSON of the wrong shape (${misfit})`);
      return { json: parsed, ms: Date.now() - started, served };
    } catch (e) { last = e; }
  }
  throw new ChatGPTError(`${slug}: ${String(last?.message || last).slice(0, 160)}`, { code: "bad_answer", stop: false });
}

// One chat call, from the first provider that answers. With a schema, the answer is constrained JSON where the provider
// supports it, and parsed here either way.
// With `pick` (a free model id the server checked against freeModels()), BlockRun's `pick` is tried first; when it fails,
// the call goes on to the default Nemotron route, and `served` says which model answered.
export async function chat(model, messages, { schema, json = false, maxTokens = 4000, temperature = 0.2, pick } = {}) {
  if (onPlan) return chatOnPlan(model, messages, { schema, json });
  const order = providerOrder(model);
  if (!order.length && !pick) throw new Error("no Nemotron provider: set NEMOTRON_PROVIDERS to include blockrun, or set NEBIUS_API_KEY or OPENROUTER_API_KEY");
  const picked = pick && pick !== DEFAULT_FREE_MODEL;
  const attempts = [
    ...(picked ? [{ name: "blockrun", id: pick, ok: (served) => sameModel(served, pick), want: pick }] : []),
    // Only the Nemotron route gets the free floor: that is what was measured; a picked model keeps the caller's allowance.
    ...order.map((name) => ({ name, id: PROVIDERS[name].id(model), ok: (served) => !served || /nemotron/i.test(served), want: "Nemotron", floor: !!PROVIDERS[name].free })),
  ];
  const failures = [];
  for (const { name, id, ok, want, floor } of attempts) {
    const p = PROVIDERS[name];
    // Only Token Factory is sent a response format. A free route is told the shape in the prompt instead (the playground's
    // free picks answered valid JSON in their own shape, 2026-10-30), and its answer is checked against it below.
    const msgs = schema && !p.schema
      ? [...messages, { role: "system", content: `Answer with one JSON object and nothing else, matching this JSON Schema exactly (every required field, with these names and types):\n${JSON.stringify(schema)}` }]
      : messages;
    const body = { model: id, messages: msgs, max_tokens: floor ? Math.max(maxTokens, FREE_MIN_TOKENS) : maxTokens, temperature };
    if (schema && p.schema) body.response_format = { type: "json_schema", json_schema: { name: "out", strict: true, schema } };
    else if (json && p.schema) body.response_format = { type: "json_object" };
    const started = Date.now();
    let text;
    try {
      const r = await fetch(`${p.base()}/chat/completions`, {
        method: "POST",
        headers: { ...(p.key() ? { Authorization: `Bearer ${p.key()}` } : {}), "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(MODEL_TIMEOUT_MS),
      });
      text = await r.text();
      if (!r.ok) { failures.push(`${name} ${id}: ${r.status} ${text.slice(0, 160)}`); continue; }
    } catch (e) {
      failures.push(`${name} ${id}: ${e?.name || e}`);
      continue;
    }
    let j;
    try { j = JSON.parse(text); } catch { failures.push(`${name} ${id}: an answer that is not JSON`); continue; }
    // The model that actually answered must be the one asked for (BlockRun redirects a retired free id to another model).
    if (!ok(typeof j.model === "string" ? j.model : "")) { failures.push(`${name} ${id}: answered by ${j.model}, not ${want}`); continue; }
    const u = j.usage || {};
    usage.calls++;
    usage.inputTokens += u.prompt_tokens || 0;
    usage.outputTokens += u.completion_tokens || 0;
    const m = (usage.byModel[id] ||= { calls: 0, inputTokens: 0, outputTokens: 0 });
    m.calls++; m.inputTokens += u.prompt_tokens || 0; m.outputTokens += u.completion_tokens || 0;
    const pv = (usage.byProvider[name] ||= { calls: 0, models: [] });
    pv.calls++; if (!pv.models.includes(j.model || id)) pv.models.push(j.model || id);
    const content = j.choices?.[0]?.message?.content ?? "";
    // An answer cut off at its token allowance says so, so a failure reads as "cut off", not as a mystery.
    const cut = j.choices?.[0]?.finish_reason === "length" ? ` (cut off at ${u.completion_tokens ?? body.max_tokens} tokens)` : "";
    // Who answered, and who was asked first and did not (a picked model that failed is named, for the page to say so).
    const served = { provider: name, model: j.model || id, ...(failures.length ? { passedOver: failures.slice(0, 4) } : {}) };
    if (!schema && !json) return { content, ms: Date.now() - started, served };
    // A free route is not held to a JSON format; an answer in prose there passes to the next provider (the first live
    // playground brief, 2026-10-30, failed at "Writing the brief" when BlockRun's Ultra answered in Markdown).
    let parsed;
    try { parsed = parseJsonObject(content); }
    catch (e) { failures.push(`${name} ${id}: ${String(e?.message || e).slice(0, 120)}${cut}`); continue; }
    // Valid JSON in the wrong shape passes on too (a Laguna brief, 2026-10-30: "Cannot read properties of undefined").
    const misfit = schema ? schemaMismatch(parsed, schema) : null;
    if (misfit) { failures.push(`${name} ${id}: JSON of the wrong shape (${misfit})`); continue; }
    return { json: parsed, ms: Date.now() - started, served };
  }
  throw new Error(`${picked ? pick : model}: no provider answered (${failures.join("; ")})`);
}

/** Where a value does not fit a JSON Schema (the subset Nuru's schemas use: type, required, properties, items, enum),
 *  or null when it fits. Extra fields are allowed: only what the code reads is checked. */
export function schemaMismatch(v, s, at = "the answer") {
  if (!s) return null;
  if (s.enum && !s.enum.includes(v)) return `${at} is not one of the allowed values`;
  switch (s.type) {
    case "object": {
      if (!v || typeof v !== "object" || Array.isArray(v)) return `${at} is not an object`;
      for (const k of s.required || []) if (!(k in v)) return `${at} has no "${k}"`;
      for (const [k, sub] of Object.entries(s.properties || {})) if (k in v) { const m = schemaMismatch(v[k], sub, `"${k}"`); if (m) return m; }
      return null;
    }
    case "array": {
      if (!Array.isArray(v)) return `${at} is not a list`;
      for (let i = 0; i < v.length; i++) { const m = schemaMismatch(v[i], s.items, `${at} item ${i + 1}`); if (m) return m; }
      return null;
    }
    case "string": return typeof v === "string" ? null : `${at} is not text`;
    case "number": case "integer": return typeof v === "number" ? null : `${at} is not a number`;
    case "boolean": return typeof v === "boolean" ? null : `${at} is not true or false`;
    default: return null;
  }
}

// A reasoning model sometimes writes its thoughts before the JSON object it was asked for, or wraps it in a code
// fence. Take the outermost {...} and nothing else.
export function parseJsonObject(content) {
  const noThink = String(content).replace(/<think>[\s\S]*?<\/think>/gi, "");
  const cleaned = noThink.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim();
  try { return JSON.parse(cleaned); } catch {}
  const a = cleaned.indexOf("{"), b = cleaned.lastIndexOf("}");
  if (a === -1 || b <= a) throw new Error(`no JSON object in the answer: ${cleaned.slice(0, 80)}`);
  try { return JSON.parse(cleaned.slice(a, b + 1)); } catch {}
  // A model that thinks aloud (BlockRun's free Nemotron 3.5 Lightning, 2026-10-30) writes its reasoning, braces
  // included (sometimes a sample object), before the answer: the answer is the object that closes at the LAST } that
  // closes one, and for that }, the earliest { that parses, which is the outer object rather than a nested one.
  const starts = [];
  for (let i = cleaned.indexOf("{"); i >= 0; i = cleaned.indexOf("{", i + 1)) starts.push(i);
  let tries = 0;
  for (let e = cleaned.lastIndexOf("}"); e >= 0 && tries < 4000; e = cleaned.lastIndexOf("}", e - 1)) {
    for (const s of starts) {
      if (s >= e) break;
      if (++tries > 4000) break;
      try { const v = JSON.parse(cleaned.slice(s, e + 1)); if (v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length) return v; } catch {}
    }
  }
  throw new Error(`no JSON object in the answer: ${cleaned.slice(0, 80)}`);
}
