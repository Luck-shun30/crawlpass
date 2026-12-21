// scripts/prospect.js — scan a list of domains and export results + summary statistics.
// Usage: node scripts/prospect.js <domains.txt> [out.json]
import { readFile, writeFile } from 'node:fs/promises';
import { scanSite } from '../lib/scan.js';

const [, , input, output = 'prospect-results.json'] = process.argv;
if (!input) {
  console.error('Usage: node scripts/prospect.js <domains.txt> [out.json]');
  process.exit(1);
}
const domains = (await readFile(input, 'utf8'))
  .split(/\r?\n/)
  .map((s) => s.replace(/#.*$/, '').trim())
  .filter(Boolean);

const CONCURRENCY = 3;
const results = [];
let idx = 0;

async function worker() {
  while (idx < domains.length) {
    const i = idx++;
    const domain = domains[i];
    try {
      const r = await scanSite(domain, { maxElapsedMs: 15000 });
      results[i] = {
        domain,
        ok: true,
        url: r.url,
        score: r.score,
        grade: r.grade,
        elapsedMs: r.elapsedMs,
        robotsStatus: r.access.robotsStatus,
        llmsStatus: r.llms.status,
        llmsValid: r.llms.valid,
        blockedSearch: r.access.search.filter((c) => !c.allowed).map((c) => c.name),
        blockedTraining: r.access.training.filter((c) => !c.allowed).map((c) => c.name),
        edgeBlocked: r.access.edge.filter((e) => e.robotsAllowed && !e.reachable).map((e) => e.name),
        htmlWords: r.site.wordCount,
        schemaTypes: r.site.jsonLdTypes,
        sitemapUrls: r.site.sitemapUrlCount,
        titleLen: (r.site.title || '').length,
        topFixes: r.priorityFixes.map((f) => ({ id: f.id, lost: f.lost })),
      };
      console.log(`[${i + 1}/${domains.length}] ${domain} -> ${r.score} ${r.grade} (${r.elapsedMs}ms)`);
    } catch (e) {
      results[i] = { domain, ok: false, error: e.code || 'ERROR', message: e.message };
      console.log(`[${i + 1}/${domains.length}] ${domain} -> ERR ${e.code || e.message}`);
    }
    await new Promise((res) => setTimeout(res, 250));
  }
}

await Promise.all(Array.from({ length: CONCURRENCY }, worker));
await writeFile(output, JSON.stringify(results, null, 1));

const ok = results.filter((r) => r.ok);
const pct = (n, d) => (d ? Math.round((n / d) * 1000) / 10 : 0);
const sorted = ok.map((r) => r.score).sort((a, b) => a - b);
const hasOrg = (r) => r.schemaTypes.some((t) => ['Organization', 'LocalBusiness', 'Person', 'NewsMediaOrganization'].includes(t));
const summary = {
  total: results.length,
  reachable: ok.length,
  unreachable: results.length - ok.length,
  unreachableErrors: results.filter((r) => !r.ok).map((r) => `${r.domain}:${r.error}`),
  avgScore: ok.length ? Math.round(ok.reduce((s, r) => s + r.score, 0) / ok.length) : null,
  medianScore: sorted[Math.floor(sorted.length / 2)] ?? null,
  grades: Object.fromEntries(['A', 'B', 'C', 'D', 'F'].map((g) => [g, ok.filter((r) => r.grade === g).length])),
  llmsFound: ok.filter((r) => r.llmsStatus === 200).length,
  llmsValid: ok.filter((r) => r.llmsValid).length,
  blocksAnySearch: ok.filter((r) => r.blockedSearch.length > 0).length,
  blocksAnyTraining: ok.filter((r) => r.blockedTraining.length > 0).length,
  edgeBlockedAny: ok.filter((r) => r.edgeBlocked.length > 0).length,
  lowHtmlWords: ok.filter((r) => r.htmlWords < 300).length,
  hasOrgSchema: ok.filter(hasOrg).length,
  percent: {
    llmsFound: pct(ok.filter((r) => r.llmsStatus === 200).length, ok.length),
    llmsValid: pct(ok.filter((r) => r.llmsValid).length, ok.length),
    blocksSearch: pct(ok.filter((r) => r.blockedSearch.length > 0).length, ok.length),
    blocksTraining: pct(ok.filter((r) => r.blockedTraining.length > 0).length, ok.length),
    edgeBlocked: pct(ok.filter((r) => r.edgeBlocked.length > 0).length, ok.length),
    lowHtml: pct(ok.filter((r) => r.htmlWords < 300).length, ok.length),
    orgSchema: pct(ok.filter(hasOrg).length, ok.length),
  },
};
console.log('\nSUMMARY\n' + JSON.stringify(summary, null, 2));
