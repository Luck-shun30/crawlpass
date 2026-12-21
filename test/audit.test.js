import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeUrl,
  parseRobots,
  evaluateCrawler,
  analyzeRobots,
  analyzeLlms,
  analyzeHtml,
  parseSitemap,
  gradeFor,
  buildAudit,
  generateLlmsTxt,
  generateRobotsSnippet,
  generateSchemaSnippet,
} from '../lib/audit.js';

const HOME_HTML = `<!doctype html>
<html lang="en">
<head>
  <title>Acme Notes — Calm meeting notes for small teams</title>
  <meta name="description" content="Acme Notes turns long client calls into clear, shareable decisions for small consulting teams.">
  <link rel="canonical" href="https://acme.example/">
  <meta property="og:title" content="Acme Notes">
  <meta property="og:description" content="Calm meeting notes.">
  <meta property="og:image" content="https://acme.example/og.png">
  <meta property="og:url" content="https://acme.example/">
  <script type="application/ld+json">
  {"@context":"https://schema.org","@graph":[
    {"@type":"Organization","name":"Acme","url":"https://acme.example/"},
    {"@type":"WebSite","name":"Acme Notes","url":"https://acme.example/"},
    {"@type":"FAQPage","mainEntity":[]}
  ]}
  </script>
</head>
<body>
  <h1>Meeting notes your clients will actually read</h1>
  <p>${'Acme Notes records decisions and owners from every client call. '.repeat(40)}</p>
  <a href="/pricing">Pricing</a>
  <a href="/docs/getting-started">Get started</a>
  <a href="https://acme.example/faq">FAQ</a>
  <a href="https://other.example/">Partner</a>
</body>
</html>`;

test('normalizeUrl accepts domains, adds https, strips hash, rejects private targets', () => {
  assert.equal(normalizeUrl('acme.example'), 'https://acme.example/');
  assert.equal(normalizeUrl('http://acme.example/path#frag'), 'http://acme.example/path');
  assert.equal(normalizeUrl('  https://www.acme.example/a?b=1  '), 'https://www.acme.example/a?b=1');
  assert.equal(normalizeUrl(''), null);
  assert.equal(normalizeUrl('not a url'), null);
  assert.equal(normalizeUrl('ftp://acme.example'), null);
  assert.equal(normalizeUrl('http://localhost:3000'), null);
  assert.equal(normalizeUrl('http://127.0.0.1'), null);
  assert.equal(normalizeUrl('http://[::1]/'), null);
  assert.equal(normalizeUrl('http://10.0.0.5'), null);
  assert.equal(normalizeUrl('http://intranet'), null);
  assert.equal(normalizeUrl('https://user:pass@acme.example'), null);
  assert.equal(normalizeUrl('https://printer.local'), null);
});

test('robots.txt: named group overrides wildcard, longest match wins, Allow wins ties', () => {
  const parsed = parseRobots(`
# comment
User-agent: *
Disallow: /
Content-Signal: search=yes, ai-train=no

User-agent: GPTBot
User-agent: OAI-SearchBot
Disallow: /private
Allow: /private/public

User-agent: Claude-SearchBot
Disallow: /$
Allow: /

User-agent: PerplexityBot
Disallow: /docs/
Allow: /docs/
Disallow: /docs/secret

Sitemap: https://acme.example/sitemap.xml
`);
  assert.equal(evaluateCrawler(parsed, 'Googlebot', '/').allowed, false);
  assert.equal(evaluateCrawler(parsed, 'Googlebot', '/').group, 'wildcard');
  assert.equal(evaluateCrawler(parsed, 'OAI-SearchBot', '/').allowed, true);
  assert.equal(evaluateCrawler(parsed, 'OAI-SearchBot', '/').group, 'specific');
  assert.equal(evaluateCrawler(parsed, 'OAI-SearchBot', '/private/x').allowed, false);
  assert.equal(evaluateCrawler(parsed, 'OAI-SearchBot', '/private/public/x').allowed, true);
  // Claude-SearchBot: "Disallow: /$" matches only the exact root; it is longer than
  // "Allow: /" so longest-match makes the root blocked while other paths stay allowed.
  assert.equal(evaluateCrawler(parsed, 'Claude-SearchBot', '/').allowed, false);
  assert.equal(evaluateCrawler(parsed, 'Claude-SearchBot', '/pricing').allowed, true);
  // PerplexityBot: equal-length tie on /docs/ goes to Allow, deeper Disallow wins
  assert.equal(evaluateCrawler(parsed, 'PerplexityBot', '/docs/a').allowed, true);
  assert.equal(evaluateCrawler(parsed, 'PerplexityBot', '/docs/secret/a').allowed, false);
  assert.deepEqual(parsed.sitemaps, ['https://acme.example/sitemap.xml']);
  assert.deepEqual(parsed.groups[0].signals, ['search=yes, ai-train=no']);
});

test('robots.txt with no rules allows everything', () => {
  const parsed = parseRobots('User-agent: *\nDisallow:\n');
  assert.equal(evaluateCrawler(parsed, 'GPTBot', '/').allowed, true);
  assert.equal(evaluateCrawler(parsed, 'GPTBot', '/').group, 'wildcard');
  const empty = parseRobots('');
  assert.equal(evaluateCrawler(empty, 'GPTBot', '/').group, 'default');
  assert.equal(evaluateCrawler(empty, 'GPTBot', '/').allowed, true);
});

test('analyzeRobots splits search crawlers from training crawlers', () => {
  const text = 'User-agent: GPTBot\nDisallow: /\n\nUser-agent: OAI-SearchBot\nDisallow: /\n';
  const res = analyzeRobots(text);
  assert.equal(res.exists, true);
  assert.equal(res.blockedSearchCount, 1);
  assert.equal(res.blockedTrainingCount, 1);
  const oai = res.search.find((c) => c.name === 'OAI-SearchBot');
  assert.equal(oai.allowed, false);
  assert.equal(oai.rule, 'Disallow: /');
  const gpt = res.training.find((c) => c.name === 'GPTBot');
  assert.equal(gpt.allowed, false);
  const google = res.search.find((c) => c.name === 'Googlebot');
  assert.equal(google.allowed, true);
  // No robots.txt at all
  const none = analyzeRobots(null);
  assert.equal(none.exists, false);
  assert.equal(none.blockedSearchCount, 0);
});

test('llms.txt validation: valid file, HTML soft 404, missing structure', () => {
  const good = analyzeLlms({
    status: 200,
    contentType: 'text/plain; charset=utf-8',
    body: '# Acme Notes\n\n> Calm meeting notes for small consulting teams.\n\n## Key pages\n- [Pricing](https://acme.example/pricing)\n- [Docs](https://acme.example/docs)\n- [FAQ](https://acme.example/faq)\n\n## Optional\n- [Blog](https://acme.example/blog)\n',
  });
  assert.equal(good.found, true);
  assert.equal(good.valid, true);
  assert.equal(good.summary, 'Calm meeting notes for small consulting teams.');
  assert.equal(good.sections, 2);
  assert.equal(good.linkCount, 4);
  assert.deepEqual(good.issues, []);

  const soft404 = analyzeLlms({ status: 200, contentType: 'text/html', body: '<!doctype html><html><body>Not found</body></html>' });
  assert.equal(soft404.found, true);
  assert.equal(soft404.valid, false);
  assert.equal(soft404.looksHtml, true);
  assert.match(soft404.issues[0], /HTML page/);

  const bare = analyzeLlms({ status: 200, contentType: 'text/plain', body: '# Acme\nJust text\n' });
  assert.equal(bare.valid, true);
  assert.equal(bare.summary, '');
  assert.equal(bare.sections, 0);
  assert.ok(bare.issues.length >= 3);

  const missing = analyzeLlms({ status: 404, contentType: 'text/html', body: '' });
  assert.equal(missing.found, false);
  assert.equal(missing.valid, false);
});

test('analyzeHtml extracts metadata, JSON-LD types, text, and links', () => {
  const h = analyzeHtml(HOME_HTML, 'https://acme.example/');
  assert.equal(h.title, 'Acme Notes — Calm meeting notes for small teams');
  assert.match(h.description, /^Acme Notes turns/);
  assert.equal(h.canonical, 'https://acme.example/');
  assert.equal(h.lang, 'en');
  assert.equal(h.h1Count, 1);
  assert.equal(h.h1s[0], 'Meeting notes your clients will actually read');
  assert.equal(h.ogCount, 4);
  assert.equal(h.jsonLdValidCount, 1);
  assert.equal(h.jsonLdInvalidCount, 0);
  assert.deepEqual(h.jsonLdTypes.sort(), ['FAQPage', 'Organization', 'WebSite']);
  assert.ok(h.wordCount > 300);
  const hrefs = h.internalLinks.map((l) => l.href);
  assert.ok(hrefs.includes('https://acme.example/pricing'));
  assert.ok(hrefs.includes('https://acme.example/docs/getting-started'));
  assert.ok(hrefs.includes('https://acme.example/faq'));
  assert.equal(h.externalLinkCount, 1);
});

test('analyzeHtml tolerates invalid JSON-LD and client-rendered shells', () => {
  const html = '<html><head><title>App</title><script type="application/ld+json">{bad json,}</script><script src="/app.js"></script></head><body><div id="root"></div></body></html>';
  const h = analyzeHtml(html, 'https://spa.example/');
  assert.equal(h.jsonLdValidCount, 0);
  assert.equal(h.jsonLdInvalidCount, 1);
  assert.equal(h.wordCount, 0);
  assert.equal(h.hasScripts, true);
});

test('parseSitemap handles urlset and sitemapindex', () => {
  const urlset = '<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://acme.example/</loc></url><url><loc>https://acme.example/pricing</loc></url><url><loc><![CDATA[https://acme.example/faq]]></loc></url></urlset>';
  const a = parseSitemap(urlset);
  assert.equal(a.isXml, true);
  assert.equal(a.isIndex, false);
  assert.equal(a.locs.length, 3);
  const index = '<sitemapindex><sitemap><loc>https://acme.example/sitemap-1.xml</loc></sitemap></sitemapindex>';
  const b = parseSitemap(index);
  assert.equal(b.isIndex, true);
  assert.equal(b.locs[0], 'https://acme.example/sitemap-1.xml');
  const bad = parseSitemap('<html><body>nope</body></html>');
  assert.equal(bad.isXml, false);
});

test('grade thresholds', () => {
  assert.equal(gradeFor(100).grade, 'A');
  assert.equal(gradeFor(85).grade, 'A');
  assert.equal(gradeFor(84).grade, 'B');
  assert.equal(gradeFor(70).grade, 'B');
  assert.equal(gradeFor(69).grade, 'C');
  assert.equal(gradeFor(50).grade, 'C');
  assert.equal(gradeFor(49).grade, 'D');
  assert.equal(gradeFor(29).grade, 'F');
});

function perfectAuditInput() {
  return {
    inputUrl: 'https://acme.example/',
    finalUrl: 'https://acme.example/',
    homepage: { status: 200, contentType: 'text/html', html: HOME_HTML },
    robots: {
      status: 200,
      text: 'User-agent: *\nAllow: /\nSitemap: https://acme.example/sitemap.xml\n',
    },
    llms: {
      status: 200,
      contentType: 'text/plain',
      body: '# Acme Notes\n\n> Calm meeting notes for small teams.\n\n## Key pages\n' +
        Array.from({ length: 10 }, (_, i) => `- [Page ${i + 1}](https://acme.example/p${i + 1})`).join('\n') + '\n',
    },
    llmsFull: { status: 200 },
    sitemap: {
      source: 'robots',
      status: 200,
      xml: '<urlset><url><loc>https://acme.example/p1</loc></url><url><loc>https://acme.example/p2</loc></url></urlset>',
      urlCount: 2,
      sampleUrls: ['https://acme.example/p1', 'https://acme.example/p2'],
    },
    edge: [
      { name: 'OAI-SearchBot', httpStatus: 200, ok: true, words: 500 },
      { name: 'Claude-SearchBot', httpStatus: 200, ok: true, words: 500 },
      { name: 'PerplexityBot', httpStatus: 200, ok: true, words: 500 },
    ],
  };
}

test('buildAudit: a perfect site scores 100 and totals always add up to 100', () => {
  const r = buildAudit(perfectAuditInput());
  assert.equal(r.score, 100);
  assert.equal(r.grade, 'A');
  assert.equal(r.categories.reduce((s, c) => s + c.max, 0), 100);
  assert.equal(r.categories.reduce((s, c) => s + c.score, 0), 100);
  assert.equal(r.checks.every((c) => c.points <= c.max), true);
  assert.equal(r.priorityFixes.length, 0);
  assert.equal(r.access.search.length, 6);
  assert.equal(r.access.training.length, 8);
  assert.equal(r.access.edge.length, 3);
  assert.equal(r.access.edge.every((e) => e.reachable), true);
  assert.ok(r.snippets.llmsTxt.startsWith('# Acme Notes'));
  assert.ok(r.snippets.robotsTxt.includes('User-agent: OAI-SearchBot'));
  const schema = JSON.parse(r.snippets.schemaJsonLd);
  assert.equal(schema['@graph'][0]['@type'], 'Organization');
  assert.equal(schema['@graph'][1]['@type'], 'WebSite');
});

test('buildAudit: blocked crawlers, missing llms.txt, and edge blocks show up as failures', () => {
  const input = perfectAuditInput();
  input.robots.text = 'User-agent: OAI-SearchBot\nDisallow: /\n\nUser-agent: GPTBot\nDisallow: /\n';
  input.llms = { status: 404, contentType: 'text/html', body: '' };
  input.sitemap = { source: 'none', status: 404, xml: '', urlCount: 0, sampleUrls: [] };
  input.edge = [
    { name: 'OAI-SearchBot', httpStatus: 403, ok: false, words: 20, reason: 'HTTP 403' },
    { name: 'Claude-SearchBot', httpStatus: 200, ok: true, words: 500 },
    { name: 'PerplexityBot', httpStatus: 0, ok: null, words: 0, reason: 'the request failed or timed out' },
  ];
  const r = buildAudit(input);
  const byId = Object.fromEntries(r.checks.map((c) => [c.id, c]));
  assert.equal(byId['crawler-oai-searchbot'].status, 'fail');
  assert.equal(byId['crawler-oai-searchbot'].points, 0);
  assert.equal(byId['edge-oai-searchbot'].status, 'skipped');
  assert.equal(byId['edge-claude-searchbot'].status, 'pass');
  assert.equal(byId['edge-perplexitybot'].status, 'warn');
  assert.equal(byId['edge-perplexitybot'].points, 0);
  assert.equal(byId['llms-found'].status, 'fail');
  assert.equal(byId['sitemap'].status, 'fail');
  // Training crawler block does not affect score
  assert.equal(r.access.training.find((c) => c.name === 'GPTBot').allowed, false);
  assert.ok(r.score < 100);
  assert.equal(r.categories.reduce((s, c) => s + c.max, 0), 100);
  assert.ok(r.priorityFixes.length > 0);
  assert.ok(r.priorityFixes[0].lost >= r.priorityFixes[r.priorityFixes.length - 1].lost);
  assert.match(r.snippets.robotsNote, /OAI-SearchBot/);
});

test('buildAudit: score never exceeds 100 even with malformed inputs', () => {
  const r = buildAudit({ inputUrl: 'https://x.example/', finalUrl: 'https://x.example/', homepage: { html: '' } });
  assert.ok(r.score >= 0 && r.score <= 100);
  assert.equal(r.categories.reduce((s, c) => s + c.max, 0), 100);
  const g = generateRobotsSnippet(r);
  assert.ok(g.text.includes('User-agent: GPTBot'));
  assert.ok(g.text.includes('User-agent: PerplexityBot'));
  assert.ok(typeof generateLlmsTxt(r) === 'string');
});
