# Nuru

Nuru is an agent that answers a question about a market with a short brief where every point
opens to its quote, its source and its payment. It plans with NVIDIA Nemotron on Nebius Token
Factory and pays for each source per call, from the chat app you already use or from its own page.

**For:** a founder sizing a market, an analyst checking who buys, anyone who needs sourced answers
for a few cents without signing up for each data source.

**Proof:** on Nuru's own page, Nemotron on Token Factory planned, bought and read a job for $0.11,
and all 18 of its quotes were found word for word in what it paid for. Try it at
https://agent.sippar.network.

**Nuru and Sippar:** Nuru is the agent, built for the Nebius x NVIDIA Global AI Hackathon (Best
Apps and Agents track). Sippar is the payment rail it pays through; it existed before the
hackathon, and Nuru calls its public endpoints the way any agent can. The judged version is the
tag `devpost-submission-2026-10-30`.

![A question on Nuru's own page, with Nemotron 3 Ultra as the default model and the paid and free sources Nuru can read](docs/screens/1-ask.png)

*A question in plain words. Nemotron is the default model; the menu shows each source and its price.*

![How the brief was made: Nemotron writes the plan, Nuru buys five sources for $0.13, code sorts them, Nemotron reads them and checks each quote](docs/screens/2-steps.png)

*How the brief was made: the plan, each purchase with its price, and how many quotes were found word for word.*

![The brief, with one point opened to its quote, its source and its payment on Base, beside who was paid and the Nemotron calls on Nebius Token Factory](docs/screens/3-brief-paid.png)

*Every point opens to its quote, its source and its payment. Who was paid, and the Nemotron calls on Nebius Token Factory, sit beside the brief. Run of 13 November 2026, $0.23.*


## How it works

- **The model.** NVIDIA Nemotron by default, or any model you pick. From a harness, Sippar's door
  buys it per call on AntSeed; Nuru's own runtime in this repo runs it on Nebius Token Factory, or free
  on BlockRun's Nemotron 3 Ultra with no account.
- **Pay per call.** With x402, a service answers "402 Payment Required", Nuru pays in USDC on Base
  and gets the data. Never past its budget.
- **The plan.** Nemotron plans the job over a live catalog of services and their prices, and code
  checks every step before anything is paid.
- **Search.** Tavily, bought per call. Tavily's keyless pay-per-search is the design target; during
  the build those calls settled through a reseller of Tavily search, and each response names the
  path that served it.
- **The publishers.** Each Tavily search sends a share to the publishers whose pages appear in
  its results. Any publisher can be paid this way, into a wallet created for the publisher's email
  that only they can open, before they have signed up with anyone. The first payment reached
  Dataconomy on 30 October 2026.
- **Any harness.** ChatGPT, Claude, Hermes Agent in NVIDIA's NemoClaw sandbox on Nebius, or Nuru's
  own page at https://agent.sippar.network.

Nuru calls Sippar's public endpoints the way any agent can. Sippar, the payment rail, existed
before the hackathon, and its catalog is one choice: Nuru plans over any marketplace that
publishes a catalog and pays whatever a seller's 402 names.

## Run it in your harness

1. Add the MCP server `https://sippar.network/mcp/protocol/pay` to ChatGPT, Claude or Hermes Agent
   ([skills/sippar-connect](skills/sippar-connect/SKILL.md)).
2. Get a Sippar Unlock card, paid by card through Stripe, at https://sippar.network/unlock. Sign
   in once and redeem its code ([skills/sippar-pay](skills/sippar-pay/SKILL.md)). The card is the
   run's hard cap.
3. Ask for the job, for example "find the audience for Nebius AI Cloud"
   ([skills/sippar-workflows](skills/sippar-workflows/SKILL.md)).

## Run Nuru's own runtime (Nemotron, free or on Nebius Token Factory)

Requirements: Node.js 22 and a wallet on Base holding a few dollars of USDC. Every read is bought per
call. The model needs no key: with none set, Nuru runs on BlockRun's free NVIDIA Nemotron 3 Ultra.
Free comes first: the Ultra calls (plan, write) try BlockRun's free Ultra, then Token Factory, then
OpenRouter (`NEMOTRON_PROVIDERS`, default `blockrun,tokenfactory,openrouter`). The Super calls (reading
each source) try Token Factory first, since BlockRun has no free Super (`NEMOTRON_PROVIDERS_SUPER`, default
`tokenfactory,openrouter,blockrun`). OpenRouter's free Nemotron needs `OPENROUTER_API_KEY`. The page
shows which provider served each run.

```bash
npm install
export NEBIUS_API_KEY=...        # optional: Token Factory for the Super calls and as Ultra's fallback
export AGENT_WALLET_KEY=0x...    # the agent's own Base wallet, funded with USDC
npm start                        # http://localhost:8790
```

Or from the command line:

```bash
node cli.mjs "How are publishers getting paid when AI agents read their articles?" "a publisher"
```

### On your own ChatGPT plan (command line)

If you have ChatGPT Plus or Pro, Nuru's model calls (planning, reading each source, writing the brief) can run
on your own plan instead of Nemotron. You need no model key. The plan sheet and the data are still bought
from your Nuru wallet. This uses OpenAI's Sign in with ChatGPT for open-source apps that run on your own computer.
It is for the command line only; the hosted page never uses it.

```bash
node cli.mjs --chatgpt-login                 # Continue with ChatGPT in your browser
node cli.mjs --chatgpt "your question"       # a brief on your plan
node cli.mjs --chatgpt-models                # the models your account can use
node cli.mjs --chatgpt-logout
```

Eligible usage in Nuru uses your ChatGPT plan. On Plus, the five-hour limit is shared with every other app
that uses your plan. Manage usage at https://chatgpt.com/settings/usage. When the plan says stop (a usage limit,
or an account that cannot use it), the brief stops; Nuru never moves to another paid route on its own.
`CHATGPT_MODEL` picks the model for planning and writing and `CHATGPT_WORKER_MODEL` for reading. By default
both are the first model your account lists. The sign-in is kept in `~/.config/nuru/chatgpt.json`, readable by
you only.

### Paying from your Sippar sign-in (command line)

Instead of a wallet key on your computer, the data can be paid from your own Sippar sources: an Unlock card,
a pass or a budget. Nuru runs Sippar's `sippar` command for this, so you sign in to Sippar once and Nuru never
holds a key. Each purchase is priced first and bought at that exact price, with its own purchase key, so a
retry never pays twice. The source you name pays first; when it cannot (it does not open that product, or it
is empty), Sippar pays from another of your sources, and Nuru prints which source paid each step.

```bash
sippar login                                         # once: sign in to Sippar with a code
node cli.mjs --sippar "your question"                # pays from your Unlock card
node cli.mjs --sippar-from pass "your question"      # or a pass, a budget, or an id from `sippar sources`
node cli.mjs --chatgpt --sippar "your question"      # models on your ChatGPT plan, data from your card
```

Nuru prints what is left on your sources before and after the brief. Only what Sippar's door sells is
planned over. `SIPPAR_BIN` points at the command when it is not on your PATH. Command line only; the hosted page keeps
its own wallet.

Tests: `npm test` (the plan check, the free sources against recorded answers, and the page's daily limits; no key, nothing bought).

Settings: `MAX_SPEND_USD` (per-run ceiling, default 0.50), `PLANNER` (`catalog`, the default, or
`fixed`), `CATALOG_URL` (any marketplace's catalog; Sippar's free catalog by default),
`PLANNER_MODEL`, `WORKER_MODEL`, `WRITER_MODEL`, `TOKEN_FACTORY_BASE_URL`, `MAX_STEPS`, `MAX_DOCS` (documents read per brief, spread across the steps), `FREE_MIN_TOKENS` (the least room a free Nemotron route gets to reason and answer, default 16000).
On the page: `RUNS_PER_IP_PER_DAY` (default 3) and `DAILY_SPEND_USD` (spend shared by every
visitor, default 1), counted per UTC day.

Free public sources: `FREE_SOURCES=on` adds 14 free public data sources to the catalog at $0 (OpenAlex,
Crossref, arXiv, SEC EDGAR, openFDA drug recalls, USGS earthquakes, NASA POWER, World Bank, GBIF,
Wikipedia, npm, Open Library, CoinGecko, DefiLlama). Nuru calls them directly, credits each one under
the brief, and writes an empty search as a gap, never as a fact. `FREE_API_CONTACT` (an email) goes in
the User-Agent; SEC EDGAR refuses calls without one, so it stays off until it is set.
`FREE_CALLS_PER_RUN` (default 10), `FREE_FOR_EACH_MAX` (5), `FREE_CALLS_PER_DAY` (300, across all visitors).

## Inside NVIDIA's sandbox on Nebius

[harness/nemoclaw](harness/nemoclaw/README.md): the NemoClaw policy, the Hermes profile and the
VM setup script that ran Hermes Agent in NVIDIA OpenShell on a Nebius AI Cloud VM on 29 October
2026, with Nemotron 3 Super on Token Factory as its model.

## Files

- `lib/agent.mjs`: one run: plan, buy, read, write, account
- `lib/planner.mjs`, `lib/catalog.mjs`: the plan format, the code check, the catalog
- `lib/free.mjs`: the free public sources, each with its endpoint, limits, credit and result shape
- `lib/tf.mjs`: Nemotron from the first provider that answers (Token Factory, BlockRun free, OpenRouter free)
- `lib/pay.mjs`, `lib/tools.mjs`: x402 payments and the fallback source list
- `server.mjs`, `public/`: the page; `cli.mjs`: the command line
- `skills/`: any harness on the same door

## License

MIT
