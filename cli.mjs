// node cli.mjs "question" ["who the brief is for"]
// node cli.mjs --chatgpt "question" ["who the brief is for"]   Nuru's model calls on your own ChatGPT plan
// node cli.mjs --chatgpt-login | --chatgpt-logout | --chatgpt-models
import { mkdirSync, writeFileSync } from "fs";

const args = process.argv.slice(2);
const flag = (f) => { const i = args.indexOf(f); if (i >= 0) args.splice(i, 1); return i >= 0; };
const login = flag("--chatgpt-login"), logout = flag("--chatgpt-logout"), models = flag("--chatgpt-models"), onPlan = flag("--chatgpt");

if (login || logout || models || onPlan) {
  const gpt = await import("./lib/chatgpt.mjs");
  try {
    if (logout) {
      const r = await gpt.signOut();
      console.log(r.revoked ? "Signed out of ChatGPT. Nuru will no longer use your plan." : "Nuru's ChatGPT sign-in was removed from this computer.");
      process.exit(0);
    }
    if (login) {
      const r = await gpt.signIn();
      if (r.firstTime) {
        // OpenAI's first-sign-in notice, shown once.
        console.log("\nYou're using your ChatGPT plan\nEligible usage in this app uses your ChatGPT plan. Manage usage in your ChatGPT settings.\n");
      }
      console.log(`Signed in to ChatGPT${r.email ? ` as ${r.email}` : ""}.`);
      if (!r.planUsage) console.log("ChatGPT plan use isn't enabled for this sign-in, so Nuru will keep its usual models. Sign in again and allow plan usage to change that.");
      else console.log(`Run a brief on your plan with: node cli.mjs --chatgpt "your question"\nManage usage: ${gpt.USAGE_URL}`);
      process.exit(0);
    }
    if (models) {
      for (const m of await gpt.listModels()) console.log(`${m.slug}\t${m.name}`);
      process.exit(0);
    }
    // --chatgpt: check the sign-in and the model list before anything is bought.
    await gpt.listModels();
  } catch (e) {
    console.error(e?.message || e);
    process.exit(1);
  }
}

const [question, reader] = args;
if (!question) { console.error('usage: node cli.mjs [--chatgpt] "question" ["reader"]'); process.exit(1); }

const { loadWallet } = await import("./lib/pay.mjs");
const { research } = await import("./lib/agent.mjs");
if (onPlan) {
  const { useChatGPTPlan } = await import("./lib/tf.mjs");
  useChatGPTPlan(true);
  const { USAGE_URL } = await import("./lib/chatgpt.mjs");
  console.log(`Using ChatGPT plan for Nuru's model calls. Manage usage: ${USAGE_URL}\nThe plan sheet and the data are still bought from your Nuru wallet.\n`);
}

const wallet = loadWallet();
let run;
try {
  run = await research({
    question, reader, wallet,
    onEvent: (e) => console.log(e.type, JSON.stringify({ ...e, t: undefined, type: undefined }).slice(0, 200)),
  });
} catch (e) {
  console.error(`\nThe brief stopped: ${e?.message || e}`);
  if (e?.spentUsd) console.error(`Already paid for data in this run: $${e.spentUsd}`);
  process.exit(1);
}
mkdirSync("runs", { recursive: true });
const file = `runs/${run.startedAt.replace(/[:.]/g, "-")}.json`;
writeFileSync(file, JSON.stringify(run, null, 2));
console.log("\n" + run.brief.title + "\n" + run.brief.summary);
for (const p of run.brief.points) console.log(`- ${p.text} [${p.evidence.join(", ")}]`);
console.log("\nledger", JSON.stringify(run.ledger), `\n${onPlan ? "models" : "nemotron"}`, JSON.stringify(run.modelUsage), "\nsaved", file);
