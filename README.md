# CrawlPass

**Your pass into AI answers.** A free AI Search Readiness scanner that shows site owners,
in about ten seconds, whether ChatGPT, Claude, Perplexity, Copilot, and Google AI can
crawl, read, and cite their site — with exact evidence, prioritized fixes, and
ready-to-paste files (`llms.txt`, split `robots.txt` policy, JSON-LD). Revenue comes from
done-for-you Fix Packs and audits.

Live: https://crawlpass-eta.vercel.app · Data report: https://crawlpass-eta.vercel.app/ai-search-index/ · Guide: https://crawlpass-eta.vercel.app/guide/ · Explainer: https://crawlpass-eta.vercel.app/gptbot-vs-oai-searchbot/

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

- **Zero dependencies, zero build step.** Static site in `public/` + Node.js
  serverless functions in `api/` on Vercel's free Hobby plan.
- `lib/audit.js` — pure parsing, evaluation, scoring, and generators (robots.txt, llms.txt,
  HTML, JSON-LD, sitemaps). Fully unit-tested.
- `lib/scan.js` — fetch orchestration: SSRF guards with pinned-IP requests, redirect limits,
  timeouts, size caps, parallel sub-resource fetches, edge tests.
- `lib/attest.js`, `lib/payments.js` — HMAC attestation of scan reports; pure payment helpers
  (catalog, purchase-link builder, webhook auth/HMAC verification, event decisions).
- `api/scan.js` — `GET /api/scan?url=…` (30 scans/min per IP, cached 5 min on the CDN).
- `api/lead.js` — `POST /api/lead` stores Fix Pack / audit requests in Supabase (insert-only
  anon role under RLS, honeypot field, rate limited).
- `api/report.js` — `POST /api/report` creates a share link; `GET /api/report?id=…` loads it.
- `api/checkout.js` — `GET /api/checkout?plan=fix-pack|pro-audit|agency-pack` creates a
  pending order and redirects to the RevenueCat Billing Web Purchase Link (sandbox link in
  test mode, production link only when `PAYMENTS_MODE=live`). In test mode the sandbox link
  requires `&key=<CHECKOUT_TEST_KEY>`; other visitors fall back to the request form.
- `api/order.js` — `GET /api/order?ref=…` returns safe order status; `POST` attaches the
  buyer's email/site/note and never changes payment state.
- `api/revenuecat/webhook.js` — `POST /api/revenuecat/webhook` verifies HMAC signature and/or
  Authorization header, records events once in `payment_events`, and conditionally moves an
  order pending → paid (or paid → refunded).
- `public/` — landing page, guide, explainer (`/gptbot-vs-oai-searchbot/`), data report
  (`/ai-search-index/`), scanner bot page, shared report page (`/r/`), terms (`/terms/`),
  order confirmation + intake (`/thanks/`), styles.

### Database (Supabase, free plan, project `crawlpass`)

Tables `leads`, `scans` (anonymous counter), `reports` (public share links), `orders`
(pending/paid/refunded/… + fulfillment columns), `payment_events` (webhook idempotency
ledger). RLS is enabled on all five. The anon key can only insert into `leads`/`scans` and
insert/select `reports`; `orders` and `payment_events` are reachable only with the service
role. Staff read `leads` and `orders` with the service role in the Supabase dashboard.

### Environment variables (Vercel project settings)

| Name | Purpose |
| --- | --- |
| `SUPABASE_URL` | `https://<project-ref>.supabase.co` |
| `SUPABASE_ANON_KEY` | Public anon key; restricted by RLS |
| `SUPABASE_SERVICE_KEY` | Server-only service role key for orders and the webhook |
| `REPORT_ATTEST_KEY` | Optional HMAC key; when set, scans are attested and `POST /api/report` requires a valid attestation |
| `PAYMENTS_MODE` | `test` (default) uses the sandbox link; `live` uses `REVENUECAT_PURCHASE_LINK` |
| `REVENUECAT_SANDBOX_LINK` | Sandbox web purchase link base URL |
| `REVENUECAT_PURCHASE_LINK` | Production web purchase link base URL (used only when `PAYMENTS_MODE=live`) |
| `CHECKOUT_TEST_KEY` | Private key required by `/api/checkout` while `PAYMENTS_MODE=test` |
| `REVENUECAT_WEBHOOK_SIGNING_SECRET` | HMAC signing secret for `X-RevenueCat-Webhook-Signature` (one of this or the auth secret is required) |
| `REVENUECAT_WEBHOOK_AUTH` | Optional shared `Authorization` header value sent by RevenueCat |
| `REVENUECAT_ALLOWED_ENVIRONMENT` | Environments allowed to change orders; default `SANDBOX` |

Without the Supabase variables the scanner still works; lead, share, order, and checkout
endpoints return HTTP 503.

## Local development

```bash
npm test                 # unit tests (node:test, no dependencies)
npm run dev              # http://127.0.0.1:4173  (static + /api/*)
npm run fixpack -- animalz.co --out /tmp/fixpack   # generate a Fix Pack draft (HTML + Markdown)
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

Requests can also be started through `/api/checkout` (RevenueCat Billing hosted checkout, one-time
Consumable products) with a manual invoice fallback. Monitoring is waitlist-only; no recurring
billing is configured. Live card checkout is on in production (`PAYMENTS_MODE=live` with
`REVENUECAT_ALLOWED_ENVIRONMENT=PRODUCTION` and `REVENUECAT_PURCHASE_LINK`); the hosted
checkout runs on RevenueCat Billing / Stripe and the site never sees card details. See
`venture/REVENUECAT_SETUP.md` in the workspace for the full setup status.

## License

MIT — see `LICENSE`.
