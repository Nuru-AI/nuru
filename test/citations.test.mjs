// A brief's citations, after #9174: a live brief with 18 checked claims shipped with no points, because Token Factory's
// Nemotron wrote each citation with its page title (`C1: "title"`, `C1 (title)`) and code matched ids exactly.
// The shapes below are copied from three replays of that run's writer on Token Factory, 2026-12-02. node --test
import { test } from "node:test";
import assert from "node:assert/strict";
import { claimIdsIn, citedPoints, writeCitedBrief, briefMessages } from "../lib/agent.mjs";

test("a citation's id is read from the start, whatever follows it", () => {
  assert.deepEqual(claimIdsIn("C1"), ["C1"]);
  assert.deepEqual(claimIdsIn('C1: "The AI Content Economy Is Here. Publishers Are Getting Paid Nothing. | Presenc AI Blog"'), ["C1"]);
  assert.deepEqual(claimIdsIn("C13 (Monetizing AI Agents at the Edge with Akamai Functions)"), ["C13"]);
  assert.deepEqual(claimIdsIn("[C4]"), ["C4"]);
  assert.deepEqual(claimIdsIn("c2"), ["C2"]);
  assert.deepEqual(claimIdsIn("C2, C4"), ["C2", "C4"]);
});

test("an id later in the text never counts, and a page title alone names no claim", () => {
  assert.deepEqual(claimIdsIn('C1: "Report C4 on payments"'), ["C1"]);
  assert.deepEqual(claimIdsIn("Presenc AI Blog"), []);
  assert.deepEqual(claimIdsIn("see C4"), []);
  assert.deepEqual(claimIdsIn(undefined), []);
});

test("points keep bare verified ids; the rest is dropped on record, and a point with none is removed on record", () => {
  const ids = new Set(["C1", "C2", "C4"]);
  const { points, removed } = citedPoints([
    { text: "a", evidence: ['C1: "Title"', "C2 (x402)", "C2", "C6 (unchecked)"] },
    { text: "b", evidence: ["Presenc AI Blog"] },
    { text: "c", evidence: [] },
  ], ids);
  assert.deepEqual(points, [{ text: "a", evidence: ["C1", "C2"], dropped: ["C6 (unchecked)"] }]);
  assert.deepEqual(removed, [{ text: "b", evidence: ["Presenc AI Blog"] }, { text: "c", evidence: [] }]);
});

const answer = (evidence) => ({ json: { title: "t", summary: "s", gaps: [], points: [{ text: "p", evidence }] }, served: { provider: "x" } });

test("the writer's titled citations now keep the point, with no second write", async () => {
  let calls = 0;
  const r = await writeCitedBrief({ messages: [], ids: new Set(["C1"]), write: async () => (calls++, answer(['C1 (Presenc AI Blog)'])) });
  assert.equal(calls, 1);
  assert.deepEqual(r.cited.points[0].evidence, ["C1"]);
});

test("every point dropped with checked claims there: one more write, told plainly", async () => {
  const seen = [], events = [];
  const r = await writeCitedBrief({
    messages: [{ role: "user", content: "q" }], ids: new Set(["C1"]), emit: (t) => events.push(t),
    write: async (m) => (seen.push(m), seen.length === 1 ? answer(["Presenc AI Blog"]) : answer(["C1"])),
  });
  assert.equal(seen.length, 2);
  assert.match(seen[1].at(-1).content, /only claim ids exactly as given/);
  assert.deepEqual(events, ["write:retry"]);
  assert.notEqual(r.written, r.brief);
  assert.deepEqual(r.cited.points[0].evidence, ["C1"]);
});

test("a second miss ends the run instead of an empty brief, keeping what was removed", async () => {
  let lost = null;
  await assert.rejects(
    writeCitedBrief({ messages: [], ids: new Set(["C1"]), write: async () => answer(["Presenc AI Blog"]), onLost: (r) => (lost = r) }),
    /could not be tied to the checked quotes/);
  assert.deepEqual(lost, [{ text: "p", evidence: ["Presenc AI Blog"] }]);
});

test("no checked claims: points without evidence are removed as before, with no second write", async () => {
  let calls = 0;
  const r = await writeCitedBrief({ messages: [], ids: new Set(), write: async () => (calls++, answer(["C1"])) });
  assert.equal(calls, 1);
  assert.equal(r.cited.points.length, 0);
});

test("the writer is told titles go in the text and the evidence list holds bare ids", () => {
  const sys = briefMessages({ question: "q", reader: "r", verified: [], all: [], rankGap: null, empty: [] })[0].content;
  assert.match(sys, /by its title in the point's text/);
  assert.match(sys, /bare claim ids and nothing else, like \["C3", "C7"\]/);
  assert.doesNotMatch(sys, /title when you cite it/);
});
