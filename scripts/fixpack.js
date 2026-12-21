// scripts/fixpack.js — generate a client-ready Fix Pack from a live scan.
// Usage: node scripts/fixpack.js <domain> [--out <dir>] [--name "Client Name"] [--order <ref>]
// Outputs report.json, fixpack.html (print to PDF), and fixpack.md.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { scanSite, ScanError } from '../lib/scan.js';

const CONTACT = 'laks.agents@gmail.com';
const BRAND = 'CrawlPass';
const STATUS_LABEL = { pass: 'Pass', fail: 'Fix', warn: 'Review', skipped: 'Skipped' };
const CATEGORY_ORDER = ['access', 'llms', 'schema', 'page', 'discovery'];

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = { domain: '', out: '', name: '', order: '' };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => (i + 1 < argv.length ? argv[++i] : '');
    if (a === '--out') opts.out = next();
    else if (a.startsWith('--out=')) opts.out = a.slice(6);
    else if (a === '--name') opts.name = next();
    else if (a.startsWith('--name=')) opts.name = a.slice(7);
    else if (a === '--order') opts.order = next();
    else if (a.startsWith('--order=')) opts.order = a.slice(8);
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (a.startsWith('--')) { /* ignore unknown flags */ }
    else positional.push(a);
  }
  opts.domain = positional[0] || '';
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
if (opts.help || !opts.domain) {
  console.error('Usage: node scripts/fixpack.js <domain> [--out <dir>] [--name "Client Name"] [--order <ref>]');
  process.exit(opts.help ? 0 : 1);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function mdCell(value) {
  return String(value ?? '').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim();
}

function hostOf(url, fallback = '') {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return fallback; }
}

function prettyDate(iso) {
  const d = iso ? new Date(iso) : new Date();
  if (Number.isNaN(d.getTime())) return String(iso || '');
  return d.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
}

function morningDate(iso) {
  const d = iso ? new Date(iso) : new Date();
  if (Number.isNaN(d.getTime())) return new Date().toISOString().slice(0, 10);
  return d.toISOString().slice(0, 10);
}

function categoriesWithChecks(report) {
  const known = report.categories.map((c) => ({ key: c.key, name: c.name, score: c.score, max: c.max, pct: c.pct }));
  const extras = [...new Set((report.checks || []).map((c) => c.category))].filter((k) => !known.some((c) => c.key === k));
  for (const key of extras) {
    const items = report.checks.filter((c) => c.category === key);
    const score = items.reduce((s, c) => s + (c.points || 0), 0);
    const max = items.reduce((s, c) => s + (c.max || 0), 0);
    known.push({ key, name: key, score, max, pct: max ? Math.round((score / max) * 100) : 0 });
  }
  const rank = (k) => { const i = CATEGORY_ORDER.indexOf(k); return i === -1 ? 99 : i; };
  return known.sort((a, b) => rank(a.key) - rank(b.key));
}

function categoryName(report, key) {
  return report.categories.find((c) => c.key === key)?.name || key;
}

// Rules-based 30-day plan derived from the report's own failing checks.
function buildActions(report) {
  const byId = new Map((report.checks || []).map((c) => [c.id, c]));
  const failing = (id) => { const c = byId.get(id); return c && (c.status === 'fail' || c.status === 'warn'); };
  const actions = [];
  const blockedSearch = (report.access?.search || []).filter((c) => !c.allowed).map((c) => c.name);
  const edgeBlocked = (report.access?.edge || []).filter((e) => e.robotsAllowed && !e.reachable).map((e) => e.name);

  if (blockedSearch.length) {
    actions.push({ when: 'Day 1', owner: 'Dev', where: 'robots.txt', action: `Unblock these AI search crawlers: ${blockedSearch.join(', ')}. Merge the policy from Section 6 into your existing file.` });
  }
  if (edgeBlocked.length) {
    actions.push({ when: 'Day 1', owner: 'Dev', where: 'CDN / WAF', action: `Allow ${edgeBlocked.join(', ')} at the CDN, WAF, or bot-protection layer. Keep the rule narrow so Googlebot and Bingbot stay allowed.` });
  }
  if (!blockedSearch.length && !edgeBlocked.length) {
    actions.push({ when: 'Day 1', owner: 'Dev', where: 'robots.txt', action: 'Publish the split crawler policy from Section 6 so the six AI search crawlers stay explicitly allowed after future changes.' });
  }

  if (!report.llms?.found) {
    actions.push({ when: 'Day 2', owner: 'Dev', where: '/llms.txt', action: 'Publish /llms.txt from Section 6 as text/plain; UTF-8. Confirm the page links are live and canonical.' });
  } else if (!report.llms?.valid || (report.llms?.issues || []).length) {
    actions.push({ when: 'Day 2', owner: 'Dev', where: '/llms.txt', action: `Fix the existing llms.txt: ${(report.llms.issues || ['see Section 6']).join('; ')}.` });
  } else {
    actions.push({ when: 'Day 2', owner: 'Marketing', where: '/llms.txt', action: 'Refresh llms.txt so the summary and linked pages match your current site.' });
  }

  const schemaFails = ['jsonld-present', 'schema-org', 'schema-website', 'schema-rich'].filter(failing);
  if (schemaFails.length) {
    actions.push({ when: 'Day 3', owner: 'Dev', where: 'Homepage <head>', action: 'Add or fix the JSON-LD blocks from Section 6 (Organization, WebSite, and one content type). Validate with a schema validator before deploy.' });
  }

  const metaFails = ['title', 'meta-description', 'canonical', 'lang', 'h1', 'open-graph', 'html-content'].filter(failing);
  if (metaFails.length) {
    actions.push({ when: 'Day 3–5', owner: 'Dev + Marketing', where: 'Homepage template', action: `Fix page basics: ${metaFails.map((id) => byId.get(id)?.label || id).join(', ')}.` });
  }

  const discoverFails = ['sitemap', 'sitemap-urls', 'internal-links', 'https'].filter(failing);
  if (discoverFails.length) {
    actions.push({ when: 'Week 2', owner: 'Dev', where: 'Site-wide', action: `Fix discovery: ${discoverFails.map((id) => byId.get(id)?.label || id).join(', ')}.` });
  }

  actions.push({ when: 'Week 2–3', owner: 'Marketing', where: 'Homepage + FAQ', action: 'Add or tighten server-rendered copy that answers who you serve, what you sell, pricing, and 3–5 common buyer questions. Real answers are what AI engines can quote.' });
  actions.push({ when: 'Day 30', owner: 'You', where: `https://${hostOf(report.url)}/`, action: 'Re-scan the site with CrawlPass (one re-scan is included) and compare the score and checks with this report.' });
  return actions;
}

function buildLimitations(report) {
  const list = [
    'The scan fetches the homepage plus robots.txt, llms.txt, sitemap.xml, and one request per crawler from a single scanner location. Another region or time can return different CDN/WAF results.',
    'Only robots.txt is evaluated for Googlebot, Bingbot, and ChatGPT-User. Live edge requests are made only as OAI-SearchBot, Claude-SearchBot, and PerplexityBot.',
    'JavaScript is not executed. Checks describe the raw HTML a non-JS crawler receives.',
    'Sitemap checks read up to two child sitemaps and sample up to 60 URLs. llms.txt is previewed up to 6,000 characters.',
    'Findings reflect the live site on ' + (prettyDate(report.scannedAt) || 'the scan date') + '. Changes made after that date, CMS settings, server logs, analytics, and paid/API-only surfaces were not reviewed.',
    'This Fix Pack does not test live prompts, rankings, or citations across AI engines, and it does not review inner pages beyond the links found in the sitemap and homepage.',
  ];
  if ((report.meta?.truncated && Object.values(report.meta.truncated).some(Boolean))) {
    list.push('One or more downloads hit the scanner size limit; the affected findings may be incomplete.');
  }
  return list;
}

const DISCLAIMER =
  'This report measures technical AI Search Readiness: whether AI search crawlers can reach, read, and parse your pages, and which files or markup are missing. Scores are deterministic. It is not a promise of citations, rankings, traffic, or inclusion in any AI search product. Citations depend on content quality, authority, competition, and each engine\u2019s choices. Nothing in this document changes your website: your team owns review and deployment.';

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

function renderMarkdown(ctx) {
  const { report, host, date, pretty, name, order, actions, limitations } = ctx;
  const lines = [];
  const p = (s = '') => lines.push(s);
  const cats = categoriesWithChecks(report);
  const counts = statusCounts(report);
  const titleLine = report.gradeLine || '';

  p(`# ${BRAND} Fix Pack — ${host}`);
  p();
  p(`**Prepared for:** ${name || host}  `);
  p(`**Date:** ${pretty}  |  **Score:** ${report.score}/100 (grade ${report.grade})  `);
  p(`**Order:** ${order || '—'}  |  **Prepared by:** ${BRAND} (${CONTACT})`);
  p();
  p('## 1. Summary');
  p();
  p(`\`${report.url}\` scored **${report.score}/100 (grade ${report.grade} — ${report.gradeLabel || ''})** when scanned on ${pretty}. ${titleLine}`);
  p();
  p(`- Checks passed: **${counts.pass}** · to review: **${counts.warn}** · failing: **${counts.fail}** · skipped: **${counts.skipped}**`);
  p(`- Pages sampled for llms.txt: **${(report.site?.pages || []).length}** · Sitemap URLs found: **${report.site?.sitemapUrlCount ?? 0}** · Server-rendered words on homepage: **${report.site?.wordCount ?? 0}**`);
  p();
  p(`> ${DISCLAIMER}`);
  p();
  p('### Score by area');
  p();
  p('| Area | Score | Percent |');
  p('| --- | ---: | ---: |');
  for (const c of cats) p(`| ${mdCell(c.name)} | ${c.score} / ${c.max} | ${c.pct}% |`);
  p();

  p('## 2. AI crawler access');
  p();
  p('### robots.txt policy and live edge test');
  p();
  p('| Crawler | Operator | Role | robots.txt | Rule | Edge test |');
  p('| --- | --- | --- | --- | --- | --- |');
  for (const c of report.access?.search || []) {
    const edge = (report.access.edge || []).find((e) => e.name === c.name);
    const edgeText = !c.edgeTest ? 'n/a' : !c.allowed ? 'n/a (robots)' : !edge ? 'not tested' : edge.reachable ? `reachable (HTTP ${edge.httpStatus}, ${edge.words} words)` : `BLOCKED — ${edge.reason || 'refused'}`;
    p(`| ${mdCell(c.name)} | ${mdCell(c.operator)} | ${mdCell(c.role)} | ${c.allowed ? 'Allowed' : 'Blocked'} | ${mdCell(c.rule || '—')} | ${mdCell(edgeText)} |`);
  }
  p();
  p('### Training crawlers (reported separately; never penalized)');
  p();
  p('| Crawler | Operator | robots.txt |');
  p('| --- | --- | --- |');
  for (const c of report.access?.training || []) p(`| ${mdCell(c.name)} | ${mdCell(c.operator)} | ${c.allowed ? 'Allowed' : 'Blocked'} |`);
  p();
  p('Content-Signal lines found: ' + ((report.access?.contentSignals || []).join('; ') || 'none'));
  p();

  p('## 3. All checks');
  p();
  for (const cat of cats) {
    const items = (report.checks || []).filter((c) => c.category === cat.key);
    if (!items.length) continue;
    p(`### ${cat.name} — ${cat.score}/${cat.max}`);
    p();
    p('| Status | Check | Points | Finding |');
    p('| --- | --- | ---: | --- |');
    for (const c of items) p(`| ${STATUS_LABEL[c.status] || c.status} | ${mdCell(c.label)} | ${c.points}/${c.max} | ${mdCell(c.detail)} |`);
    p();
  }

  p('## 4. Prioritized fixes');
  p();
  if (!report.priorityFixes?.length) {
    p('No failing or warning checks were found in this scan.');
  } else {
    report.priorityFixes.forEach((f, i) => {
      p(`### ${i + 1}. ${f.label} (${f.lost} point${f.lost === 1 ? '' : 's'} at stake)`);
      p();
      p(`- **Area:** ${categoryName(report, f.category)}`);
      p(`- **What we found:** ${f.detail}`);
      p(`- **How to fix:** ${f.fix}`);
      p();
    });
  }

  p('## 5. Ready-to-paste files');
  p();
  p('### 5.1 llms.txt — publish at the site root as `text/plain; charset=utf-8`');
  p();
  p('```markdown');
  p(report.snippets?.llmsTxt || '');
  p('```');
  p();
  p('Review before publishing: replace placeholder links such as an example contact address, add or remove pages, and confirm every link is live and canonical.');
  p();
  p('### 5.2 robots.txt groups — merge into the existing file');
  p();
  p(report.snippets?.robotsNote || '');
  p();
  p('Do not replace the whole existing file blindly: keep rules for other paths and keep one `Sitemap:` line. A named group overrides `User-agent: *`; the longest matching path wins and `Allow` wins a tie.');
  p();
  p('```txt');
  p(report.snippets?.robotsTxt || '');
  p('```');
  p();
  p('### 5.3 JSON-LD — add to the homepage `<head>`');
  p();
  p('```html');
  p('<script type="application/ld+json">');
  p(report.snippets?.schemaJsonLd || '');
  p('</script>');
  p('```');
  p('Replace generated names, URLs, and logo with your real details, then validate the JSON-LD before deploy.');
  p();

  p('## 6. 30-day action list');
  p();
  p('| When | Action | Owner | Where |');
  p('| --- | --- | --- | --- |');
  for (const a of actions) p(`| ${mdCell(a.when)} | ${mdCell(a.action)} | ${mdCell(a.owner)} | ${mdCell(a.where)} |`);
  p();

  p('## 7. How to verify');
  p();
  p('1. Deploy the changes above.');
  p('2. Re-run the free scan at https://crawlpass-eta.vercel.app/ (results can be cached up to 5 minutes).');
  p('3. Confirm the checks in Section 4 now pass. For an edge block, fetch the homepage as the blocked crawler again.');
  p('4. Keep this report as the "before" record; your included re-scan is the "after".');
  p();

  p('## 8. What we could not verify');
  p();
  for (const item of limitations) p(`- ${item}`);
  p();

  p('## 9. Scope and disclaimer');
  p();
  p(DISCLAIMER);
  p();
  p(`Questions: ${CONTACT} · ${BRAND}, https://crawlpass-eta.vercel.app/`);
  p();
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// HTML
// ---------------------------------------------------------------------------

const CSS = `
:root { --ink:#1c1b18; --muted:#5c5a54; --line:#d8d3c6; --paper:#fbf9f4; --card:#ffffff; --pass:#1f6f4a; --fail:#a8321e; --warn:#946200; --skip:#6b6a66; }
* { box-sizing:border-box; }
html { -webkit-print-color-adjust:exact; print-color-adjust:exact; }
body { margin:0; background:#e9e5db; color:var(--ink); font-family:"Helvetica Neue", Arial, sans-serif; font-size:10.5pt; line-height:1.48; }
.page { max-width: 820px; margin: 0 auto; background:var(--paper); padding: 44px 52px 56px; }
.cover { min-height: 92vh; display:flex; flex-direction:column; justify-content:space-between; }
.wordmark { font-family:Georgia, "Times New Roman", serif; font-size:22pt; letter-spacing:-0.01em; }
.wordmark em { font-style:italic; color:#b3541e; }
.cover-kicker { text-transform:uppercase; letter-spacing:.16em; font-size:8.5pt; color:var(--muted); margin-top:78px; }
h1 { font-family:Georgia, "Times New Roman", serif; font-weight:400; font-size:34pt; line-height:1.08; margin:10px 0 14px; letter-spacing:-0.015em; }
h1 em { font-style:italic; }
.cover-domain { font-size:15pt; color:var(--muted); margin:0 0 30px; }
.cover-meta { display:grid; grid-template-columns:1fr 1fr; gap:8px 28px; font-size:9.5pt; border-top:1px solid var(--line); padding-top:14px; }
.cover-meta dt { text-transform:uppercase; letter-spacing:.1em; font-size:7.5pt; color:var(--muted); }
.cover-meta dd { margin:2px 0 8px; }
.score-card { display:flex; align-items:center; gap:26px; border:1px solid var(--line); background:var(--card); padding:22px 26px; margin:22px 0 8px; }
.score-big { font-family:Georgia, "Times New Roman", serif; font-size:58pt; line-height:1; }
.score-big small { font-size:16pt; color:var(--muted); }
.score-grade { font-size:13pt; margin:0 0 4px; }
.score-grade strong { font-family:Georgia, "Times New Roman", serif; font-weight:400; }
.score-line { color:var(--muted); margin:0; }
h2 { font-family:Georgia, "Times New Roman", serif; font-weight:400; font-size:19pt; line-height:1.15; margin:0 0 12px; padding-bottom:8px; border-bottom:1.5px solid var(--ink); }
h3 { font-size:11.5pt; margin:18px 0 6px; }
p { margin:7px 0; }
section { margin-top:34px; }
table { width:100%; border-collapse:collapse; font-size:9pt; margin:8px 0 12px; }
th { text-align:left; font-size:7.5pt; text-transform:uppercase; letter-spacing:.08em; color:var(--muted); border-bottom:1.5px solid var(--ink); padding:6px 7px; vertical-align:bottom; }
td { border-bottom:1px solid var(--line); padding:6px 7px; vertical-align:top; }
tr { break-inside:avoid; }
.num { text-align:right; white-space:nowrap; }
.pill { display:inline-block; font-size:7.5pt; font-weight:600; letter-spacing:.04em; padding:2px 7px; border:1px solid currentColor; border-radius:99px; white-space:nowrap; }
.st-pass { color:var(--pass); } .st-fail { color:var(--fail); } .st-warn { color:var(--warn); } .st-skipped { color:var(--skip); }
.bar { height:6px; background:#e6e1d5; width:100%; min-width:70px; }
.bar > span { display:block; height:6px; background:var(--ink); }
.callout { border-left:3px solid #b3541e; background:#f4efe3; padding:10px 14px; margin:12px 0; font-size:9.5pt; }
.fix { border:1px solid var(--line); background:var(--card); padding:12px 16px 10px; margin:12px 0; break-inside:avoid; }
.fix h3 { margin:0 0 6px; font-size:12pt; }
.fix-meta { font-size:8pt; text-transform:uppercase; letter-spacing:.08em; color:var(--muted); margin:0 0 6px; }
.fix p { margin:4px 0; }
pre { background:#f1ede2; border:1px solid var(--line); padding:12px 14px; font-family:"SFMono-Regular", Consolas, "Liberation Mono", Menlo, monospace; font-size:8pt; line-height:1.45; white-space:pre-wrap; word-break:break-word; margin:8px 0 10px; }
code { font-family:"SFMono-Regular", Consolas, "Liberation Mono", Menlo, monospace; font-size:8.6pt; background:#efeade; padding:1px 4px; }
pre code { background:none; padding:0; }
.small { font-size:8.5pt; color:var(--muted); }
.checklist { list-style:none; padding:0; margin:8px 0; }
.checklist li { padding:6px 0 6px 26px; border-bottom:1px solid var(--line); position:relative; }
.checklist li::before { content:""; position:absolute; left:0; top:9px; width:11px; height:11px; border:1.5px solid var(--ink); }
ul.limits { padding-left:18px; }
ul.limits li { margin:5px 0; }
.footer { margin-top:36px; border-top:1.5px solid var(--ink); padding-top:12px; font-size:8.5pt; color:var(--muted); }
@media print {
  @page { size:A4; margin:14mm 13mm 15mm; }
  body { background:#fff; font-size:10pt; }
  .page { max-width:none; padding:0; background:#fff; }
  .cover { min-height: 262mm; break-after:page; }
  section { margin-top:26px; }
  h2, h3 { break-after:avoid; }
  thead { display:table-header-group; }
  .callout, .fix, .score-card { break-inside:avoid; }
  a { color:inherit; text-decoration:none; }
}
`;

function statusPill(status) {
  const key = ['pass', 'fail', 'warn', 'skipped'].includes(status) ? status : 'skipped';
  return `<span class="pill st-${key}">${esc(STATUS_LABEL[key] || status)}</span>`;
}

function statusCounts(report) {
  const counts = { pass: 0, fail: 0, warn: 0, skipped: 0 };
  for (const c of report.checks || []) if (c.status in counts) counts[c.status]++;
  return counts;
}

function renderHtml(ctx) {
  const { report, host, pretty, name, order, actions, limitations } = ctx;
  const cats = categoriesWithChecks(report);
  const counts = statusCounts(report);
  const checks = report.checks || [];
  const edge = report.access?.edge || [];
  const search = report.access?.search || [];
  const training = report.access?.training || [];

  const searchRows = search.map((c) => {
    const e = edge.find((x) => x.name === c.name);
    const edgeText = !c.edgeTest
      ? '<span class="small">Not edge-tested</span>'
      : !c.allowed
        ? '<span class="small">Blocked in robots.txt</span>'
        : !e
          ? '<span class="small">Not tested</span>'
          : e.reachable
            ? `<span class="st-pass">Reachable</span> <span class="small">HTTP ${esc(e.httpStatus)} · ${esc(e.words)} words</span>`
            : `<span class="st-fail"><strong>Blocked</strong></span> <span class="small">${esc(e.reason || 'request refused')}</span>`;
    return `<tr>
      <td><strong>${esc(c.name)}</strong><br><span class="small">${esc(c.operator)}</span></td>
      <td>${esc(c.role)}</td>
      <td><span class="pill ${c.allowed ? 'st-pass' : 'st-fail'}">${c.allowed ? 'Allowed' : 'Blocked'}</span></td>
      <td>${esc(c.rule || '—')}<br><span class="small">${esc(c.group === 'specific' ? c.name + ' group' : c.group === 'wildcard' ? '* group' : 'default')}</span></td>
      <td>${edgeText}</td>
    </tr>`;
  }).join('');

  const trainingRows = training.map((c) => `<tr>
    <td>${esc(c.name)}</td><td>${esc(c.operator)}</td><td>${esc(c.role)}</td>
    <td><span class="pill ${c.allowed ? 'st-pass' : 'st-skipped'}">${c.allowed ? 'Allowed' : 'Disallowed'}</span></td>
  </tr>`).join('');

  const catRows = cats.map((c) => `<tr>
    <td>${esc(c.name)}</td>
    <td class="num">${esc(c.score)} / ${esc(c.max)}</td>
    <td style="width:34%"><div class="bar"><span style="width:${Math.max(0, Math.min(100, c.pct))}%"></span></div></td>
    <td class="num">${esc(c.pct)}%</td>
  </tr>`).join('');

  const checkSections = cats.map((cat) => {
    const items = checks.filter((c) => c.category === cat.key);
    if (!items.length) return '';
    return `<h3>${esc(cat.name)} — ${esc(cat.score)}/${esc(cat.max)}</h3>
    <table>
      <thead><tr><th style="width:62px">Status</th><th>Check</th><th style="width:52px" class="num">Points</th><th>Finding</th></tr></thead>
      <tbody>${items.map((c) => `<tr>
        <td>${statusPill(c.status)}</td>
        <td><strong>${esc(c.label)}</strong></td>
        <td class="num">${esc(c.points)}/${esc(c.max)}</td>
        <td>${esc(c.detail)}</td>
      </tr>`).join('')}</tbody>
    </table>`;
  }).join('');

  const fixes = (report.priorityFixes || []).length
    ? report.priorityFixes.map((f, i) => `<div class="fix">
        <p class="fix-meta">${i + 1} · ${esc(categoryName(report, f.category))} · ${esc(f.lost)} point${f.lost === 1 ? '' : 's'} at stake</p>
        <h3>${esc(f.label)}</h3>
        <p><strong>What we found:</strong> ${esc(f.detail)}</p>
        <p><strong>How to fix:</strong> ${esc(f.fix)}</p>
      </div>`).join('')
    : '<p>No failing or warning checks were found in this scan.</p>';

  const actionRows = actions.map((a) => `<tr>
    <td><strong>${esc(a.when)}</strong></td><td>${esc(a.action)}</td><td>${esc(a.owner)}</td><td>${esc(a.where)}</td>
  </tr>`).join('');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(BRAND)} Fix Pack — ${esc(host)}</title>
<style>${CSS}</style>
</head>
<body>
<main class="page">
  <div class="cover">
    <div>
      <div class="wordmark">Crawl<em>Pass</em></div>
      <p class="cover-kicker">AI Search Readiness · Fix Pack</p>
      <h1>Getting <em>${esc(host)}</em> ready for AI answers.</h1>
      <p class="cover-domain">${esc(report.url)}</p>
      <div class="score-card">
        <div class="score-big">${esc(report.score)}<small>/100</small></div>
        <div>
          <p class="score-grade">Grade <strong>${esc(report.grade)}</strong> · ${esc(report.gradeLabel || '')}</p>
          <p class="score-line">${esc(report.gradeLine || '')}</p>
        </div>
      </div>
      <dl class="cover-meta">
        <div><dt>Prepared for</dt><dd>${esc(name || host)}</dd></div>
        <div><dt>Scan date</dt><dd>${esc(pretty)}</dd></div>
        <div><dt>Order reference</dt><dd>${esc(order || '—')}</dd></div>
        <div><dt>Prepared by</dt><dd>${esc(BRAND)} · ${esc(CONTACT)}</dd></div>
      </dl>
    </div>
    <p class="small">Technical readiness report. No guarantee of citations, rankings, or AI-search inclusion. See Scope and disclaimer.</p>
  </div>

  <section class="first">
    <h2>1. Summary</h2>
    <p><code>${esc(report.url)}</code> scored <strong>${esc(report.score)}/100 (grade ${esc(report.grade)} — ${esc(report.gradeLabel || '')})</strong> on ${esc(pretty)}. ${esc(report.gradeLine || '')}</p>
    <p class="small">Checks passed: <strong>${counts.pass}</strong> · to review: <strong>${counts.warn}</strong> · failing: <strong>${counts.fail}</strong> · skipped: <strong>${counts.skipped}</strong> &nbsp;|&nbsp; Pages sampled for llms.txt: <strong>${(report.site?.pages || []).length}</strong> · Sitemap URLs: <strong>${esc(report.site?.sitemapUrlCount ?? 0)}</strong> · Homepage words in raw HTML: <strong>${esc(report.site?.wordCount ?? 0)}</strong></p>
    <table>
      <thead><tr><th>Area</th><th class="num">Score</th><th>Progress</th><th class="num">Percent</th></tr></thead>
      <tbody>${catRows}</tbody>
    </table>
    <div class="callout">${esc(DISCLAIMER)}</div>
  </section>

  <section>
    <h2>2. AI crawler access</h2>
    <h3>robots.txt policy and live edge test</h3>
    <table>
      <thead><tr><th>Crawler</th><th>Role</th><th>robots.txt</th><th>Matched rule</th><th>Edge test (live fetch)</th></tr></thead>
      <tbody>${searchRows}</tbody>
    </table>
    <p class="small">Edge tests fetch the homepage as OAI-SearchBot, Claude-SearchBot, and PerplexityBot to catch CDN, WAF, or bot-protection rules that robots.txt does not show. Googlebot, Bingbot, and ChatGPT-User are evaluated from robots.txt only.</p>
    <h3>Training crawlers — reported separately, never penalized</h3>
    <table>
      <thead><tr><th>Crawler</th><th>Operator</th><th>Role</th><th>Status</th></tr></thead>
      <tbody>${trainingRows}</tbody>
    </table>
    <p class="small">Blocking training crawlers is a legitimate choice and does not affect the score. Content-Signal lines found: ${esc((report.access?.contentSignals || []).join('; ') || 'none')}.</p>
  </section>

  <section>
    <h2>3. All checks</h2>
    <p class="small">Statuses: <strong>Pass</strong> = check met · <strong>Fix</strong> = failing · <strong>Review</strong> = partial or not verifiable · <strong>Skipped</strong> = nothing to test yet.</p>
    ${checkSections}
  </section>

  <section>
    <h2>4. Prioritized fixes</h2>
    ${fixes}
  </section>

  <section>
    <h2>5. Ready-to-paste files</h2>
    <h3>5.1 llms.txt — publish at the site root as <code>text/plain; charset=utf-8</code></h3>
    <pre><code>${esc(report.snippets?.llmsTxt || '')}</code></pre>
    <p class="small">Review before publishing: replace placeholder links such as the example contact address, add or remove pages, and confirm every link is live and canonical.</p>
    <h3>5.2 robots.txt groups — merge into the existing file</h3>
    <div class="callout">${esc(report.snippets?.robotsNote || '')}</div>
    <p class="small">Do not replace the whole existing file blindly: keep rules for other paths and keep one <code>Sitemap:</code> line. A named group overrides <code>User-agent: *</code>; the longest matching path wins and <code>Allow</code> wins a tie.</p>
    <pre><code>${esc(report.snippets?.robotsTxt || '')}</code></pre>
    <h3>5.3 JSON-LD — add to the homepage <code>&lt;head&gt;</code></h3>
    <pre><code>&lt;script type="application/ld+json"&gt;
${esc(report.snippets?.schemaJsonLd || '')}
&lt;/script&gt;</code></pre>
    <p class="small">Replace generated names, URLs, and logo with your real details, then validate the JSON-LD before deploy.</p>
  </section>

  <section>
    <h2>6. 30-day action list</h2>
    <table>
      <thead><tr><th style="width:64px">When</th><th>Action</th><th style="width:86px">Owner</th><th style="width:116px">Where</th></tr></thead>
      <tbody>${actionRows}</tbody>
    </table>
  </section>

  <section>
    <h2>7. How to verify</h2>
    <ol>
      <li>Deploy the changes above.</li>
      <li>Re-run the free scan at <strong>https://crawlpass-eta.vercel.app/</strong> (results can be cached up to 5 minutes).</li>
      <li>Confirm the checks in Section 4 now pass. For an edge block, fetch the homepage as the blocked crawler again.</li>
      <li>Keep this report as the “before” record; your included re-scan is the “after”.</li>
    </ol>
  </section>

  <section>
    <h2>8. What we could not verify</h2>
    <ul class="limits">${limitations.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>
  </section>

  <section>
    <h2>9. Scope and disclaimer</h2>
    <p>${esc(DISCLAIMER)}</p>
    <p>This pack covers the technical readiness of the homepage plus robots.txt, llms.txt, the sitemap, and homepage structured data. It does not change your content strategy. Findings reflect the live site on ${esc(pretty)}; later CDN or CMS changes are not covered. One re-scan within 30 days is included. Questions by email for 14 days.</p>
    <div class="footer">
      <strong>${esc(BRAND)}</strong> · ${esc(CONTACT)} · https://crawlpass-eta.vercel.app/<br>
      Prepared ${esc(pretty)} for ${esc(name || host)}${order ? ` · Order ${esc(order)}` : ''}
    </div>
  </section>
</main>
</body>
</html>
`;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

let report;
try {
  report = await scanSite(opts.domain);
} catch (err) {
  if (err instanceof ScanError) {
    console.error(`Scan failed (${err.code}): ${err.message}`);
  } else {
    console.error(`Scan failed: ${err?.message || err}`);
  }
  process.exit(1);
}

const host = hostOf(report.url, opts.domain.replace(/^https?:\/\//, '').replace(/\/.*$/, ''));
const date = morningDate(report.scannedAt);
const outDir = opts.out ? path.resolve(opts.out) : path.resolve(process.cwd(), 'fixpack-out', `${host}-${date}`);
const ctx = {
  report,
  host,
  date,
  pretty: prettyDate(report.scannedAt),
  name: opts.name.trim(),
  order: opts.order.trim(),
  actions: buildActions(report),
  limitations: buildLimitations(report),
};

const html = renderHtml(ctx);
const md = renderMarkdown(ctx);
await mkdir(outDir, { recursive: true });
await writeFile(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
await writeFile(path.join(outDir, 'fixpack.html'), html, 'utf8');
await writeFile(path.join(outDir, 'fixpack.md'), md, 'utf8');

const kb = (s) => `${(Buffer.byteLength(s, 'utf8') / 1024).toFixed(1)} KB`;
console.log(`Fix Pack generated for ${host}`);
console.log(`Score: ${report.score}/100 (grade ${report.grade} — ${report.gradeLabel || ''})`);
console.log(`Output: ${outDir}`);
console.log(`  fixpack.html  ${kb(html)}`);
console.log(`  fixpack.md    ${kb(md)}`);
console.log(`  report.json   ${kb(JSON.stringify(report))}`);
console.log('Print fixpack.html to PDF from a browser before delivery.');
if (/\{\{|\$\{/.test(html) || /\{\{|\$\{/.test(md)) {
  console.error('Warning: output contains a template artifact ({{ or ${). Check before sending.');
  process.exitCode = 1;
}
