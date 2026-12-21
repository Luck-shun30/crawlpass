// scripts/build-index.mjs — build the public data report page from benchmark results.
// Usage: node scripts/build-index.mjs <benchmark-results.json> [out.html]
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

const [, , input, out = 'public/ai-search-index/index.html'] = process.argv;
if (!input) {
  console.error('Usage: node scripts/build-index.mjs <benchmark-results.json> [out.html]');
  process.exit(1);
}
const results = JSON.parse(await readFile(input, 'utf8'));
const ok = results.filter((r) => r.ok);
const n = ok.length;
const pct = (x) => (n ? Math.round((x / n) * 1000) / 10 : 0);
const pctInt = (x) => (n ? Math.round((x / n) * 100) : 0);

const llmsPresent = ok.filter((r) => r.llmsStatus === 200);
const llmsValid = ok.filter((r) => r.llmsValid);
const blocksSearch = ok.filter((r) => r.blockedSearch.length > 0);
const blocksTraining = ok.filter((r) => r.blockedTraining.length > 0);
const trainingOnly = blocksTraining.filter((r) => r.blockedSearch.length === 0);
const edgeBlocked = ok.filter((r) => r.edgeBlocked.length > 0);
const lowHtml = ok.filter((r) => r.htmlWords < 300);
const hasOrg = (r) => r.schemaTypes.some((t) => ['Organization', 'LocalBusiness', 'Person', 'NewsMediaOrganization'].includes(t));
const noOrg = ok.filter((r) => !hasOrg(r));
const noSitemap = ok.filter((r) => r.sitemapUrls === 0);
const scores = ok.map((r) => r.score).sort((a, b) => a - b);
const median = scores[Math.floor(scores.length / 2)];
const avg = Math.round(scores.reduce((a, b) => a + b, 0) / n);
const grades = Object.fromEntries(['A', 'B', 'C', 'D', 'F'].map((g) => [g, ok.filter((r) => r.grade === g).length]));
const unreachable = results.filter((r) => !r.ok);
const refused = unreachable.filter((r) => r.error === 'SITE_BLOCKED');
const optedOut = unreachable.filter((r) => r.error === 'OPTED_OUT');
const otherFail = unreachable.filter((r) => !['SITE_BLOCKED', 'OPTED_OUT'].includes(r.error));
const edgeAll3 = edgeBlocked.filter((r) => r.edgeBlocked.length >= 3);

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const list = (arr) => arr.map((x) => `<code>${esc(x)}</code>`).join(', ');
const yes = (b, text) => (b ? esc(text) : '<span class="muted">—</span>');

const reachableRows = ok
  .slice()
  .sort((a, b) => b.score - a.score || a.domain.localeCompare(b.domain))
  .map((r) => {
    const llms = r.llmsStatus === 200 ? (r.llmsValid ? 'Valid' : 'Invalid format') : 'None';
    return `<tr>
      <td><code>${esc(r.domain)}</code></td>
      <td class="num-cell">${r.score}</td>
      <td>${esc(r.grade)}</td>
      <td>${llms}</td>
      <td>${r.blockedSearch.length ? list(r.blockedSearch) : '<span class="muted">—</span>'}</td>
      <td>${r.edgeBlocked.length ? list(r.edgeBlocked) : '<span class="muted">—</span>'}</td>
      <td class="num-cell">${r.htmlWords.toLocaleString('en-US')}</td>
    </tr>`;
  })
  .join('\n');

const reasonText = (r) => {
  if (r.error === 'SITE_BLOCKED') return 'Refused the scanner (bot protection or firewall)';
  if (r.error === 'OPTED_OUT') return 'Opted out via robots.txt (CrawlPassBot disallowed)';
  if (r.error === 'URL_NOT_ALLOWED') return 'Skipped at scan time by an over-broad private-IP guard (fixed afterward; not re-scored in this index)';
  return r.error || 'Error';
};

const unreachableRows = unreachable
  .map((r) => `<tr><td><code>${esc(r.domain)}</code></td><td>${esc(reasonText(r))}</td></tr>`)
  .join('\n');

// Date of the scan run this report describes. Pass a third CLI argument to override.
const date = process.argv[4] || '2026-12-21';
const title = 'The AI Search Readiness Index — December 2026 — CrawlPass';
const desc = `We scanned ${results.length} well-known websites for AI search readiness. ${pct(edgeBlocked.length)} let robots.txt allow AI search crawlers but were blocked at the edge, ${pct(blocksSearch.length)} blocked search crawlers outright, and ${pct(llmsValid.length)} published a valid llms.txt.`;

const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(title)}</title>
  <meta name="description" content="${esc(desc)}">
  <link rel="canonical" href="https://crawlpass-eta.vercel.app/ai-search-index/">
  <meta name="theme-color" content="#f3efe5">
  <meta property="og:type" content="article">
  <meta property="og:site_name" content="CrawlPass">
  <meta property="og:title" content="The AI Search Readiness Index — December 2026">
  <meta property="og:description" content="${esc(desc)}">
  <meta property="og:url" content="https://crawlpass-eta.vercel.app/ai-search-index/">
  <meta property="og:image" content="https://crawlpass-eta.vercel.app/og.png">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="The AI Search Readiness Index — December 2026">
  <meta name="twitter:description" content="${esc(desc)}">
  <meta name="twitter:image" content="https://crawlpass-eta.vercel.app/og.png">
  <link rel="icon" href="/favicon.svg" type="image/svg+xml">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Instrument+Serif:ital@0;1&family=Inter:wght@400;500;600&display=swap" rel="stylesheet">
  <link rel="stylesheet" href="/styles.css">
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@graph": [
      { "@type": "Organization", "@id": "https://crawlpass-eta.vercel.app/#organization", "name": "CrawlPass", "url": "https://crawlpass-eta.vercel.app/" },
      { "@type": "WebSite", "@id": "https://crawlpass-eta.vercel.app/#website", "name": "CrawlPass", "url": "https://crawlpass-eta.vercel.app/", "publisher": { "@id": "https://crawlpass-eta.vercel.app/#organization" } },
      {
        "@type": "Dataset",
        "name": "CrawlPass AI Search Readiness Index, December 2026",
        "description": ${JSON.stringify(desc)},
        "datePublished": "${date}",
        "url": "https://crawlpass-eta.vercel.app/ai-search-index/",
        "creator": { "@id": "https://crawlpass-eta.vercel.app/#organization" },
        "license": "https://creativecommons.org/licenses/by/4.0/",
        "isAccessibleForFree": true,
        "temporalCoverage": "${date}"
      }
    ]
  }
  </script>
</head>
<body>
  <header class="masthead">
    <a class="brand" href="/" aria-label="CrawlPass home">Crawl<em>Pass</em></a>
    <nav class="nav" aria-label="Primary">
      <a href="/guide/" class="nav-hide">Guide</a>
      <a href="/#pricing" class="nav-hide">Pricing</a>
      <a href="/">Run a free scan</a>
    </nav>
  </header>

  <main>
    <section class="guide-head grid">
      <div class="c1-9">
        <p class="label">Data report · ${esc(date)} · 6 min read</p>
        <h1>The AI Search Readiness Index, <em>December 2026.</em></h1>
        <p class="guide-lead">We ran ${results.length} well-known websites through the CrawlPass scanner on ${esc(date)}. ${unreachable.length} refused or opted out. Here is what the other ${n} show about who can actually be cited by AI search.</p>
      </div>
    </section>

    <section class="section" style="padding-top:24px">
      <div class="grid">
        <div class="c1-12">
          <div class="stat-grid">
            <div class="stat"><span class="num">${median}</span><span class="cap">Median score out of 100 (n = ${n})</span></div>
            <div class="stat"><span class="num">${blocksSearch.length}<em>/${n}</em></span><span class="cap">Block an AI search crawler in robots.txt (${pct(blocksSearch.length)}%)</span></div>
            <div class="stat"><span class="num">${edgeBlocked.length}<em>/${n}</em></span><span class="cap">Allow AI crawlers in robots.txt, then block them at the CDN or WAF edge (${pct(edgeBlocked.length)}%)</span></div>
            <div class="stat"><span class="num">${llmsValid.length}<em>/${n}</em></span><span class="cap">Publish a valid llms.txt (${pct(llmsValid.length)}%). ${llmsPresent.length - llmsValid.length} more serve an invalid file.</span></div>
            <div class="stat"><span class="num">${lowHtml.length}<em>/${n}</em></span><span class="cap">Show fewer than 300 words in raw HTML, before JavaScript runs (${pct(lowHtml.length)}%)</span></div>
            <div class="stat"><span class="num">${noOrg.length}<em>/${n}</em></span><span class="cap">Lack Organization or Person schema on the homepage (${pct(noOrg.length)}%)</span></div>
          </div>
        </div>

        <article class="c1-9 prose">
          <h2 id="findings">What the data shows</h2>
          <p><strong>1. The edge is the hidden blocker.</strong> At ${edgeBlocked.length} of ${n} reachable sites (${pct(edgeBlocked.length)}%), robots.txt permits AI search crawlers, but a fetch with the real user agent of OAI-SearchBot, Claude-SearchBot, or PerplexityBot gets refused or challenged. ${edgeAll3.length} of them refuse all three tested crawlers: ${list(edgeBlocked.filter((r) => r.edgeBlocked.length >= 3).map((r) => r.domain))}. A robots.txt checker alone would call these sites open.</p>
          <p><strong>2. Some publishers block AI search, not just training.</strong> ${blocksSearch.length} sites (${pct(blocksSearch.length)}%) block at least one crawler that powers AI answers: ${blocksSearch.map((r) => `<code>${esc(r.domain)}</code> (${esc(r.blockedSearch.join(', '))})`).join('; ')}. All four are news or media sites. Separately, ${blocksTraining.length} sites (${pct(blocksTraining.length)}%) block at least one training crawler — ${trainingOnly.length} of them block no AI search crawler. Blocking training is a deliberate choice that does not remove a site from AI answers.</p>
          <p><strong>3. llms.txt is common among tech-forward sites and often malformed.</strong> ${llmsPresent.length} of ${n} sites (${pct(llmsPresent.length)}%) serve a file at <code>/llms.txt</code>, but ${llmsPresent.length - llmsValid.length} fail a basic format check (wrong content type, HTML soft 404, missing H1, or missing structure). Valid files: ${llmsValid.length} (${pct(llmsValid.length)}%).</p>
          <p><strong>4. One in eight homepages is nearly empty without JavaScript.</strong> ${lowHtml.length} homepages have fewer than 300 words in the raw HTML. The lowest: ${lowHtml.sort((a, b) => a.htmlWords - b.htmlWords).slice(0, 5).map((r) => `${r.domain} (${r.htmlWords})`).join(', ')}. Most AI crawlers do not execute JavaScript.</p>
          <p><strong>5. Entity schema is still optional in practice.</strong> ${n - noOrg.length} sites (${pct(n - noOrg.length)}%) include Organization, LocalBusiness, Person, or NewsMediaOrganization schema on the homepage. ${noOrg.length} do not. ${noSitemap.length} sites had no sitemap we could read.</p>
          <p><strong>6. The gap between best and worst is wide.</strong> Grade distribution: A ${grades.A}, B ${grades.B}, C ${grades.C}, D ${grades.D}, F ${grades.F}. Top scorers with 100/100: ${list(ok.filter((r) => r.score === 100).map((r) => r.domain))}. Lowest: ${scores.length ? ok.slice().sort((a, b) => a.score - b.score).slice(0, 5).map((r) => `${r.domain} (${r.score})`).join(', ') : '—'}.</p>

          <h2 id="table">All ${n} reachable sites</h2>
          <p>Sorted by score. "Edge block" means the crawler was allowed by robots.txt but refused when fetched with its real user agent.</p>
        </article>

        <div class="c1-12">
          <div class="table-wrap">
            <table class="idx-table">
              <thead><tr><th>Site</th><th>Score</th><th>Grade</th><th>llms.txt</th><th>Search crawlers blocked in robots.txt</th><th>Edge block</th><th>HTML words</th></tr></thead>
              <tbody>
${reachableRows}
              </tbody>
            </table>
          </div>
        </div>

        <article class="c1-9 prose">
          <h2 id="not-scored">The ${unreachable.length} sites we could not score</h2>
          <p>We report these separately because a refused scan is not a score. ${refused.length} sites answered our scanner with HTTP 401, 403, 429, or 503 — bot protection or a firewall refused an identified automated request. ${optedOut.length} site disallowed CrawlPassBot in robots.txt, which we honor. ${otherFail.length ? `${otherFail.length} was skipped at scan time by a safety guard that was over-broad (since fixed; not re-scored here).` : ''} A site that blocks an identified scanner may also block AI crawlers at the edge; we do not assume that it does.</p>
        </article>
        <div class="c1-12">
          <div class="table-wrap">
            <table class="idx-table">
              <thead><tr><th>Site</th><th>Result</th></tr></thead>
              <tbody>
${unreachableRows}
              </tbody>
            </table>
          </div>
        </div>

        <article class="c1-9 prose">
          <h2 id="method">Method and limits</h2>
          <ul>
            <li><strong>Sample.</strong> ${results.length} well-known public websites chosen by hand across SaaS, developer tools, marketing, e-commerce, media, finance, education, health, and travel. This is a convenience sample, not a random sample of the web. It skews toward large, tech-forward US companies, so the llms.txt rate here is higher than in random-web studies.</li>
            <li><strong>Date.</strong> All scans ran on ${esc(date)} with <code>CrawlPassBot/1.0</code>. Sites change; numbers describe that day.</li>
            <li><strong>Scoring.</strong> 30 checks, 100 points: crawler access 25 (robots.txt + edge test), llms.txt 20, structured data 20, page readability 20, discovery 15. Deterministic; no LLM. Training crawlers are reported and never penalized.</li>
            <li><strong>Only the homepage.</strong> Each site's homepage URL was scanned, plus robots.txt, llms.txt, and sitemap. Inner pages were not scored.</li>
            <li><strong>Edge test.</strong> Up to three extra fetches with the documented user agents of OAI-SearchBot, Claude-SearchBot, and PerplexityBot. A block is a 401/403/406/429/503, a challenge page, or under 20% of the normal fetch's word count. CDNs may treat data-center IPs differently from a real crawler; treat edge results as strong signals, not proof.</li>
            <li><strong>Redistribution.</strong> The table is licensed CC BY 4.0. Cite "CrawlPass AI Search Readiness Index, December 2026" with a link to this page.</li>
          </ul>

          <div style="border-top:2px solid var(--accent);background:var(--accent-wash);padding:clamp(20px,3vw,32px);margin-top:40px">
            <p class="label" style="margin-bottom:8px">Check your own site</p>
            <p style="font-family:var(--font-display);font-size:clamp(1.7rem,3vw,2.3rem);line-height:1.05;letter-spacing:-.02em;margin:0 0 12px">Where does your site land on this index?</p>
            <p style="margin:0 0 18px">Run the free scan in about ten seconds. No signup. You get the same 30 checks, the exact evidence, and the files to fix it.</p>
            <a class="btn btn-primary" href="/">Run the free scan</a>
          </div>
        </article>
      </div>
    </section>
  </main>

  <footer class="footer">
    <div><a class="brand" href="/">Crawl<em>Pass</em></a><p style="margin:8px 0 0">Your pass into AI answers.</p></div>
    <div class="footer-col"><a href="/guide/">Guide</a><a href="/#what">What we check</a><a href="/#pricing">Pricing</a><a href="/bot">CrawlPassBot</a><a href="mailto:laks.agents@gmail.com">laks.agents@gmail.com</a></div>
    <p style="flex-basis:100%;margin:0">© 2026 CrawlPass. Scores describe technical readiness, not a promise of citations.</p>
  </footer>
</body>
</html>
`;

await mkdir(path.dirname(out), { recursive: true });
await writeFile(out, html);
console.log(`Wrote ${out} (${html.length} bytes). reachable=${n} unreachable=${unreachable.length} refused=${refused.length} optedOut=${optedOut.length} other=${otherFail.length}`);
console.log(JSON.stringify({ median, avg, grades, llmsPresent: llmsPresent.length, llmsValid: llmsValid.length, blocksSearch: blocksSearch.length, blocksTraining: blocksTraining.length, edgeBlocked: edgeBlocked.length, lowHtml: lowHtml.length, noOrg: noOrg.length, noSitemap: noSitemap.length, pct: { llmsValid: pct(llmsValid.length), blocksSearch: pct(blocksSearch.length), edgeBlocked: pct(edgeBlocked.length), lowHtml: pct(lowHtml.length), noOrg: pct(noOrg.length) } }, null, 1));
