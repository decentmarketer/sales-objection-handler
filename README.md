# Sales Objection Handler

A sales rep types an objection they heard on a call. The tool answers with a short talk track, the honest concession, a proof point, the source page and a question to ask next.

Every answer comes from a knowledge base you write. If the answer isn't there, the tool says so and logs it as a gap. That log becomes your enablement backlog: what Sales gets asked that nobody has written up yet.

**Live demo:** [maurosgv.com/posthog](https://maurosgv.com/posthog?utm_source=github), built for PostHog's Sales team.

![The tool answering an objection](docs/screenshot.png)

## Why it's built this way

- **It only answers from your sources.** No made-up numbers. Links that aren't in your knowledge base get stripped before the rep sees them.
- **It concedes.** If your own comparison page says a competitor wins in a case, the talk track says so too. Reps who concede the right point get trusted on the rest.
- **It logs what it can't answer.** Every gap is a piece of enablement content waiting to be written.
- **No code to change.** The knowledge base is a JSON file you paste into Cloudflare. Update it any time, and it's live within a minute.

## How it works

```
Your site (embed)  ──>  Cloudflare Worker  ──>  Claude API
                              │
                              ├── Knowledge base (Workers KV, key "kb")
                              ├── Answer cache, rate limit, daily spend cap (Workers KV)
                              └── Optional: PostHog, for analytics and gap tracking
```

## What you need

- A Cloudflare account. The free plan works.
- An Anthropic API account with a few dollars of credit.
- A website where you can paste HTML. Webflow, WordPress, Framer or plain HTML all work.
- Optional: a PostHog project, to see what reps ask and where the tool falls short.

## Setup (about 15 minutes, no terminal)

### 1. Write your knowledge base
Follow [docs/BUILD-YOUR-KB.md](docs/BUILD-YOUR-KB.md). Start from [templates/kb.template.json](templates/kb.template.json), or look at [examples/posthog/kb.json](examples/posthog/kb.json) for a full one with 24 objections.

In the `settings` block, set `allowed_origins` to your site, for example `["https://www.yoursite.com", "https://yoursite.com"]`. The tool only answers requests from these.

### 2. Get an Anthropic API key
1. Go to [platform.claude.com](https://platform.claude.com) > **API Keys** > **Create Key**. Copy it right away. It's only shown once.
2. Under **Billing**, buy a small amount of credit. $5 goes a long way. Leave auto-reload off, so the credit is a hard spending cap.

### 3. Store the knowledge base in Cloudflare
1. Cloudflare dashboard > **Workers KV** > **Create instance**. Name it `objection-handler`.
2. Open it > add an entry. **Key:** `kb`. **Value:** paste the full contents of your `kb.json`.

### 4. Create the Worker
1. **Workers & Pages** > **Create** > start from **Hello World**. Name it `objection-handler`. **Deploy**.
2. **Edit code**. Delete everything, paste the full contents of [dist/worker.js](dist/worker.js). **Deploy**.

### 5. Connect the pieces
1. Worker > **Settings** > **Bindings** > **Add** > **KV namespace**. Variable name: `STATE`. Namespace: `objection-handler`.
2. Add your API key as a secret named `ANTHROPIC_API_KEY`. Either:
   - Worker > **Settings** > **Variables and Secrets** > **Add** > type **Secret**, or
   - **Secrets Store** > create the secret (scope: Workers), then Worker > **Bindings** > **Add** > **Secrets Store**, variable name `ANTHROPIC_API_KEY`.
3. Optional: add `POSTHOG_PROJECT_TOKEN` the same way.

### 6. Check it
Open `https://objection-handler.<your-subdomain>.workers.dev/health`. You want:

```json
{ "ok": true, "kb_loaded": true, "objections": 24, "api_key_set": true, "allowed_origins": ["https://www.yoursite.com"] }
```

Anything `false` tells you which step to revisit. Opening the Worker's root URL shows "Not found". That's expected.

### 7. Add it to your site
1. Open [web/tool.html](web/tool.html). Edit the `CONFIG` block: your Worker URL (ending in `/api/objection`), the label, and the example objections.
2. Paste the whole file where the tool should appear (in Webflow: an Embed element).
3. Paste [web/tool.css](web/tool.css) into your page head, inside a style tag. Change the colors and fonts at the top to match your brand.
4. Publish, then test on your live domain. Previews on other domains get blocked by the origin check.

## Updating the knowledge base

Edit the `kb` value in Workers KV and save. The Worker picks it up within a minute, and cached answers from the old version stop being used.

Then run the checks in [docs/TESTING.md](docs/TESTING.md) again.

## Analytics (optional, with PostHog)

If PostHog is on your page and the Worker has `POSTHOG_PROJECT_TOKEN`, you get these events:

| Event | Sent by | Useful for |
|---|---|---|
| `objection_submitted` | Page | What reps type |
| `objection_answered` | Worker | Match, confidence, `gap`, cost, errors |
| `talk_track_feedback` | Page | "I love this" / "I hate this" per answer |
| `talk_track_copied` | Page | Answers good enough to use |
| `source_link_clicked` | Page | Which sources reps open |

The most useful view: `objection_answered` filtered to `gap = true`, broken down by `objection_text`. That's your backlog.

Without PostHog, every answer still writes one line to the Worker's **Logs** tab in Cloudflare.

## Costs and guardrails

- **Model:** Claude Haiku 4.5. Fast, cheap, and follows "only answer from the sources" well.
- **Cost:** roughly $0.02 for the first answer in an hour, then about $0.004 each, thanks to prompt caching. Repeated objections come from the cache and cost nothing.
- **Daily cap:** $2 by default. Change `daily_budget_usd` in `settings`.
- **Rate limit:** 10 requests per minute per visitor. Change `rate_limit_per_minute`.
- **Input:** 300 characters max.

## Error codes you might see

The gap banner shows a code when something's wrong with setup:

- `missing_key`: the Worker can't find `ANTHROPIC_API_KEY`. Check the name, and the binding if you used Secrets Store.
- `wrong_key_format`: the secret doesn't contain an Anthropic key. Often a pasted PostHog token, or a shortened key copied from the key list.
- `anthropic_401`: the key is wrong. Create a new one.
- `anthropic_400`: usually no API credit left.
- `Failed to fetch` in the browser: wrong `WORKER_URL` in the embed, or you're testing on a domain not in `allowed_origins`.

## For developers

```
npm install
npm test        # runs the Worker against mocked KV, Claude and PostHog
npm run build   # rebuilds dist/worker.js from src/
```

To deploy with Wrangler instead of the dashboard, copy `wrangler.toml.example` to `wrangler.toml` and follow the comments.

## Credits

Built by [Mauricio González](https://maurosgv.com). I saw PostHog was hiring a Developer Marketer for Sales and thought: their reps need this. So I built it.

The PostHog example is unofficial. Public pages only, not made by or affiliated with PostHog.

MIT licensed. Build one for your team.
