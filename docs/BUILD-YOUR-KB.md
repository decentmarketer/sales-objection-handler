# Build your knowledge base

The tool is only as good as this file. Most of the work is listening, not writing.

## The process

### 1. Collect your sources
Everything the tool may say must come from somewhere a rep could point to:
- Comparison pages ("us vs competitor")
- Pricing page and pricing docs
- Customer stories with real results
- Security and compliance pages
- Your sales handbook, battlecards or enablement docs, if you have them

Save the URL for each one. The tool only shows links that appear in the knowledge base.

### 2. Listen to real calls
Go through 10 to 20 recent sales and CS calls, or their recordings. Write down every objection in the prospect's own words. Those become your `variants`.

You'll find the same 20 to 30 objections over and over. That's your list. Don't aim for completeness. The gap log will tell you what's missing.

### 3. Draft the file with Claude
Open [prompts/build-your-kb.md](../prompts/build-your-kb.md), paste in your sources and your list of objections, and let Claude draft `kb.json` in the right format.

### 4. Validate with Sales and CS
Book 30 minutes with two or three reps. Go objection by objection:
- Is this what you actually hear?
- Would you say this talk track out loud?
- Is the concession true? Would a prospect agree?
- Is anything missing that you always say?

This step is what makes reps trust the tool. Skip it and they won't use it.

### 5. Check every fact
Open every URL. Check every number against its page. If two of your own pages disagree, add the case to `known_conflicts` with a rule for what the tool should say. Then tell whoever owns those pages.

### 6. Load it and test
Paste it into Workers KV (see the README), then run [TESTING.md](TESTING.md).

### 7. Review the gaps every week
Filter your logs to `gap = true`. Each gap is an objection reps hear that you haven't answered yet. Write it up, add it to the knowledge base, repeat.

## File format

| Block | What goes in it |
|---|---|
| `meta` | `company` (used in the prompt), version, date you last checked the facts |
| `settings` | `allowed_origins` (required), `daily_budget_usd`, `rate_limit_per_minute`, `fallback_links`, optional `model` and `posthog_host` |
| `how_we_sell` | Your team's selling principles, one per line. The tool follows them. |
| `shared_facts` | Facts that apply to many objections: pricing rules, security, setup. Any structure. |
| `sources` | Every page you used, with `id`, `title`, `url` |
| `customer_stories` | `id`, `company`, `products`, `result`, `url` |
| `objections` | The core. See below. |
| `known_conflicts` | Facts your own pages state differently, with a rule for each |
| `examples` | 1 to 3 ideal answers. They teach the tool your tone and format. |

Each objection:

| Field | What goes in it |
|---|---|
| `id` | A number, unique |
| `objection` | The objection in one plain sentence |
| `variants` | How prospects actually say it. From your call notes. |
| `category` | `competitor`, `pricing`, `product`, `security`, `enterprise` or `process` |
| `competitor` | The competitor's name, or `null` |
| `facts` | What the rep can say. One fact per line. Only what your sources state. |
| `concessions` | Where the competitor or alternative genuinely wins |
| `customer_story_ids` | IDs from `customer_stories` |
| `links` | `comparison`, `guide`, `docs`. A URL or `null` each. |

## Rules that keep it honest

- **One fact per line.** Easier to check, easier to update.
- **No numbers without a source.** If Sales "knows" a number but no page states it, either publish it or leave it out.
- **Always look for a concession.** If you can't find one, ask Sales where you lose deals. There's always something.
- **Date it.** Update `last_verified` every time you check the facts.
