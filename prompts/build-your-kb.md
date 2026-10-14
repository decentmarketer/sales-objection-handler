# Prompt: draft your knowledge base with Claude

Copy everything below the line into Claude. Replace the bracketed parts. Attach or paste your source pages.

---

I'm building a sales objection handler for my company's sales team. I need you to draft its knowledge base as a JSON file.

**Company:** [your company name]
**What we sell, in one line:** [one line]
**Our site:** [https://www.yoursite.com]

**Objections our reps hear** (in the prospects' words, from call notes):
[paste your list]

**Sources** (paste the text of each page, with its URL):
[paste comparison pages, pricing page, customer stories, security page, sales docs]

Draft `kb.json` following the format of the template below.

Rules:
1. Only use facts that appear in my sources. If a fact isn't there, leave it out. Don't fill gaps from your own knowledge, even if you're confident.
2. One fact per line in `facts`.
3. For every competitor objection, look for a `concession`: where the competitor genuinely wins, according to my own sources. If my sources admit nothing, leave it empty and list that objection at the end so I can ask Sales.
4. Every URL must be one of the source URLs I gave you. Never invent a URL.
5. Use the prospects' wording from my call notes as `variants`.
6. If two of my sources state the same fact differently, add it to `known_conflicts` instead of picking one.
7. Write 2 `examples` with ideal answers: talk tracks of max 3 sentences, plain English, no sales-speak, no em dashes.
8. Set `settings.allowed_origins` to my site, with and without `www`.

After the JSON, give me three short lists:
- Objections from my list that my sources can't answer yet
- Competitor objections with no concession
- Any numbers or claims I should double-check

Template:
[paste the contents of templates/kb.template.json]
