# CrawlPass

**Your pass into AI answers.** A free AI Search Readiness scanner that shows site owners,
in about ten seconds, whether ChatGPT, Claude, Perplexity, Copilot, and Google AI can
crawl, read, and cite their site — with exact evidence, prioritized fixes, and
ready-to-paste files (`llms.txt`, split `robots.txt` policy, JSON-LD). Revenue comes from
done-for-you Fix Packs and audits.

Live: https://crawlpass-eta.vercel.app · Data report: https://crawlpass-eta.vercel.app/ai-search-index/ · Guide: https://crawlpass-eta.vercel.app/guide/

## What it checks (30 checks, 100 points)

| Area | Points | What it looks at |
| --- | --- | --- |
| AI crawler access | 25 | robots.txt groups for 6 search crawlers (3 pts each), plus the homepage fetched as OAI-SearchBot, Claude-SearchBot, and PerplexityBot user agents to catch CDN/WAF blocks (2 pts each). Training crawlers are reported and never penalized. |
| llms.txt | 20 | Present, valid markdown (H1, text/plain or markdown, not an HTML soft 404), summary + sections, at least 3 links, 10+ links for full marks. |
| Structured data | 20 | Valid JSON-LD, Organization/LocalBusiness/Person, WebSite, and content types (FAQPage, Article, Product, HowTo…). |
| Page readability | 20 | Title, meta description, canonical, lang, single H1, Open Graph, and 300+ words of server-rendered text. |
| Discovery | 15 | Sitemap (declared in robots.txt or /sitemap.xml, sitemap indexes followed), sitemap URLs, crawlable internal links, HTTPS. |

The scan is deterministic — no LLM calls. It respects an explicit `CrawlPassBot` opt-out in
robots.txt and blocks SSRF targets (private IPs, localhost, IP literals, credentials in URLs).

## Architecture

- **Zero dependencies, zero build step.** Static site in `public/` + three Node.js
  serverless functions in `api/` on Vercel's free Hobby plan.
- `lib/audit.js` — pure parsing, evaluation, scoring, and generators (robots.txt, llms.txt,
  HTML, JSON-LD, sitemaps). Fully unit-tested.
- `lib/scan.js` — fetch orchestration: SSRF guards, redirect limits, timeouts, size caps,
  parallel sub-resource fetches, edge tests.
- `api/scan.js` — `GET /api/scan?url=…` (30 scans/min per IP, cached 5 min on the CDN).
- `api/lead.js` — `POST /api/lead` stores Fix Pack / audit requests in Supabase (insert-only
  anon role under RLS, honeypot field, rate limited).
- `api/report.js` — `POST /api/report` creates a share link; `GET /api/report?id=…` loads it.
- `public/` — landing page, guide, scanner bot page, shared report page (`/r/`), styles.

### Database (Supabase, free plan, project `crawlpass`)

Tables `leads`, `scans` (anonymous counter), `reports` (public share links). RLS is enabled
on all three. The anon key can only insert into `leads`/`scans` and insert/select `reports`.
Staff read `leads` with the service role in the Supabase dashboard.

### Environment variables (Vercel project settings)

| Name | Purpose |
| --- | --- |
| `SUPABASE_URL` | `https://<project-ref>.supabase.co` |
| `SUPABASE_ANON_KEY` | Public anon key; restricted by RLS |

Without these variables the scanner still works; lead and share endpoints return HTTP 503.

## Local development

```bash
npm test                 # unit tests (node:test, no dependencies)
npm run dev              # http://127.0.0.1:4173  (static + /api/*)
npm run prospect -- sites.txt out.json   # scan a list of domains and export results
node scripts/build-index.mjs results.json public/ai-search-index/index.html  # rebuild the public data report
```

Node.js >= 20 is required (uses built-in fetch, `node:test`).

## API

```http
GET /api/scan?url=stripe.com
```

Returns a JSON report: `score`, `grade`, `gradeLabel`, `categories`, `checks`,
`priorityFixes`, `access` (search/training crawlers, edge results, content signals),
`llms`, `site` (title, description, schema types, pages), and `snippets`
(`llmsTxt`, `robotsTxt`, `robotsNote`, `schemaJsonLd`). Errors use
`{ "error": { "code", "message" } }` with 400 for invalid input, 422 for unreachable or
opted-out sites, 429 for rate limits, and 504 for timeouts.

## Business

- Free scan: no signup, no email gate.
- Fix Pack — $79 one-time, 2 business days.
- Pro Audit — $199 one-time, 5 business days.
- Agency 5-Pack — $299 one-time.
- Monitor — $19/mo, planned once billing exists.

Requests are stored and answered manually with an invoice link. Nothing is charged on the site.

## License

MIT — see `LICENSE`.
