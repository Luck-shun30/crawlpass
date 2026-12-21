// lib/audit.js — deterministic, pure audit logic. No network, no I/O.
// Every function here can be tested with fixtures.

export const SEARCH_CRAWLERS = [
  {
    name: 'OAI-SearchBot', operator: 'OpenAI', role: 'ChatGPT Search index', edgeTest: true,
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36; compatible; OAI-SearchBot/1.4; +https://openai.com/searchbot',
  },
  { name: 'ChatGPT-User', operator: 'OpenAI', role: 'ChatGPT user-initiated browsing', edgeTest: false },
  {
    name: 'Claude-SearchBot', operator: 'Anthropic', role: 'Claude web search', edgeTest: true,
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36; compatible; Claude-SearchBot/1.0; +https://support.anthropic.com/',
  },
  {
    name: 'PerplexityBot', operator: 'Perplexity', role: 'Perplexity search index', edgeTest: true,
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36; compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot',
  },
  { name: 'Googlebot', operator: 'Google', role: 'Google Search (feeds AI Overviews)', edgeTest: false },
  { name: 'Bingbot', operator: 'Microsoft', role: 'Bing / Microsoft Copilot', edgeTest: false },
];

export const TRAINING_CRAWLERS = [
  { name: 'GPTBot', operator: 'OpenAI', role: 'Model training' },
  { name: 'ClaudeBot', operator: 'Anthropic', role: 'Model training' },
  { name: 'Google-Extended', operator: 'Google', role: 'Gemini training control' },
  { name: 'Applebot-Extended', operator: 'Apple', role: 'Apple Intelligence training' },
  { name: 'meta-externalagent', operator: 'Meta', role: 'Meta AI training' },
  { name: 'CCBot', operator: 'Common Crawl', role: 'Open dataset used for training' },
  { name: 'Bytespider', operator: 'ByteDance', role: 'Model training' },
  { name: 'Amazonbot', operator: 'Amazon', role: 'Alexa / Amazon AI' },
];

const RICH_SCHEMA_TYPES = new Set([
  'FAQPage', 'Article', 'NewsArticle', 'BlogPosting', 'Product', 'SoftwareApplication',
  'HowTo', 'Recipe', 'Event', 'Course', 'Review', 'AggregateRating', 'VideoObject',
  'BreadcrumbList', 'ItemList', 'Offer', 'QAPage', 'ProfilePage', 'JobPosting',
  'LocalBusiness', 'Organization', 'Service', 'WebPage', 'MedicalWebPage', 'Dataset',
]);

const ORG_TYPES = new Set([
  'Organization', 'LocalBusiness', 'Corporation', 'Person', 'NewsMediaOrganization',
  'OnlineBusiness', 'NGO', 'EducationalOrganization', 'GovernmentOrganization',
]);

// ---------------------------------------------------------------------------
// URL helpers
// ---------------------------------------------------------------------------

export function normalizeUrl(input) {
  let raw = String(input ?? '').trim();
  if (!raw) return null;
  if (raw.length > 2048) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = 'https://' + raw;
  let u;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;
  const host = u.hostname.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return null;
  if (host.endsWith('.internal') || host === '0.0.0.0' || host === '[::1]' || host === '::1') return null;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return null; // no raw IPv4
  if (host.includes(':') || host.startsWith('[')) return null; // no raw IPv6
  if (!host.includes('.')) return null;
  u.hash = '';
  return u.toString();
}

// ---------------------------------------------------------------------------
// robots.txt
// ---------------------------------------------------------------------------

export function parseRobots(text = '') {
  const groups = [];
  const sitemaps = [];
  const globalSignals = [];
  let current = null;
  let sawRule = false;

  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();

    if (key === 'user-agent' || key === 'useragent') {
      if (!current || sawRule) {
        current = { agents: [], rules: [], signals: [] };
        groups.push(current);
        sawRule = false;
      }
      if (value) current.agents.push(value.toLowerCase());
    } else if (key === 'allow' || key === 'disallow') {
      if (!current) {
        current = { agents: ['*'], rules: [], signals: [] };
        groups.push(current);
      }
      sawRule = true;
      if (!value) {
        // "Disallow:" with an empty value allows everything and does not
        // override other rules. Keep it out of matching.
        if (key === 'allow') current.rules.push({ allow: true, path: '' });
        continue;
      }
      current.rules.push({ allow: key === 'allow', path: value });
    } else if (key === 'sitemap') {
      if (value) sitemaps.push(value);
    } else if (key === 'content-signal' || key === 'content-signals') {
      if (value) {
        if (current) current.signals.push(value);
        else globalSignals.push(value);
      }
    }
  }
  return { groups, sitemaps: [...new Set(sitemaps)], globalSignals };
}

function ruleToRegex(pathPattern) {
  let core = String(pathPattern);
  let anchored = false;
  if (core.endsWith('$')) {
    anchored = true;
    core = core.slice(0, -1);
  }
  core = core.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  try {
    return new RegExp('^' + core + (anchored ? '$' : ''));
  } catch {
    return null;
  }
}

export function evaluateCrawler(parsed, agentName, path = '/') {
  const agent = agentName.toLowerCase();
  const named = parsed.groups.filter((g) => g.agents.includes(agent));
  const wildcard = parsed.groups.filter((g) => g.agents.includes('*'));
  const selected = named.length ? named : wildcard;
  const groupKind = named.length ? 'specific' : wildcard.length ? 'wildcard' : 'default';

  if (!selected.length) return { allowed: true, rule: null, group: 'default' };

  let best = null;
  for (const g of selected) {
    for (const r of g.rules) {
      if (!r.path || r.path === '/') {
        // Keep "/" as a normal rule; skip only empty paths.
      }
      const re = ruleToRegex(r.path);
      if (!re) continue;
      if (!re.test(path)) continue;
      const len = r.path.length;
      if (
        !best ||
        len > best.len ||
        (len === best.len && r.allow && !best.allow)
      ) {
        best = { allow: r.allow, path: r.path, len };
      }
    }
  }
  if (!best) return { allowed: true, rule: null, group: groupKind };
  return {
    allowed: best.allow,
    rule: (best.allow ? 'Allow: ' : 'Disallow: ') + best.path,
    group: groupKind,
  };
}

export function analyzeRobots(robotsText) {
  const exists = typeof robotsText === 'string' && robotsText.trim().length > 0;
  const parsed = parseRobots(exists ? robotsText : '');
  const describe = (list, kind) =>
    list.map((c) => {
      const res = evaluateCrawler(parsed, c.name, '/');
      return {
        name: c.name,
        operator: c.operator,
        role: c.role,
        kind,
        allowed: res.allowed,
        rule: res.rule,
        group: res.group,
        explicitlyNamed: res.group === 'specific',
        edgeTest: Boolean(c.edgeTest),
      };
    });
  const search = describe(SEARCH_CRAWLERS, 'search');
  const training = describe(TRAINING_CRAWLERS, 'training');
  const signals = [...parsed.globalSignals];
  for (const g of parsed.groups) {
    for (const s of g.signals) if (!signals.includes(s)) signals.push(s);
  }
  return {
    exists,
    sizeBytes: exists ? new TextEncoder().encode(robotsText).length : 0,
    search,
    training,
    sitemaps: parsed.sitemaps,
    contentSignals: signals,
    blockedSearchCount: search.filter((c) => !c.allowed).length,
    blockedTrainingCount: training.filter((c) => !c.allowed).length,
    namedSearchCount: search.filter((c) => c.explicitlyNamed).length,
  };
}

// ---------------------------------------------------------------------------
// llms.txt
// ---------------------------------------------------------------------------

export function analyzeLlms({ status = 0, contentType = '', body = '' } = {}) {
  const text = typeof body === 'string' ? body : '';
  const ct = String(contentType || '').toLowerCase();
  const found = status >= 200 && status < 300 && text.length > 0;
  const head = text.slice(0, 600).trimStart().toLowerCase();
  const looksHtml =
    head.startsWith('<!doctype html') || head.startsWith('<html') || head.startsWith('<?xml') ||
    (ct.includes('text/html') && !head.startsWith('# '));
  const textLike = ct.includes('text/plain') || ct.includes('text/markdown') || ct.includes('text/x-markdown') || ct === '';
  const firstLine = text.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim() ?? '';
  const hasTitle = /^#\s+\S/.test(firstLine);
  const valid = found && !looksHtml && hasTitle && textLike;

  let summary = '';
  const firstLines = text.split(/\r?\n/).slice(0, 12);
  for (const l of firstLines) {
    const m = l.trim().match(/^>\s*(.+)$/);
    if (m) { summary = m[1].trim(); break; }
  }
  const sections = (text.match(/^##\s+\S/gm) || []).length;
  const links = text.match(/\[[^\]\n]+\]\((https?:\/\/[^)\s]+|\/[^)\s]*)\)/g) || [];
  const linkCount = links.length;

  const issues = [];
  if (!found) {
    issues.push(status ? `Returned HTTP ${status}` : 'File not found');
  } else if (looksHtml) {
    issues.push('Returned an HTML page instead of a markdown file (soft 404)');
  } else {
    if (!hasTitle) issues.push('The first line must be an H1 title ("# Brand Name")');
    if (!textLike) issues.push(`Served as ${ct || 'unknown content type'} instead of text/plain or text/markdown`);
    if (!summary) issues.push('Add a one-line blockquote summary ("> ...") under the title');
    if (sections === 0) issues.push('Add "## Section" headings to group links');
    if (linkCount < 3) issues.push('Include links to your key pages');
  }

  return {
    found,
    valid,
    looksHtml,
    contentType: ct,
    sizeBytes: new TextEncoder().encode(text).length,
    hasTitle,
    title: hasTitle ? firstLine.replace(/^#\s+/, '') : '',
    summary,
    sections,
    linkCount,
    issues,
  };
}

// ---------------------------------------------------------------------------
// HTML
// ---------------------------------------------------------------------------

const stripTags = (s = '') => s.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();

function decodeEntities(s = '') {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}

function collectTypes(node, out) {
  if (!node) return;
  if (Array.isArray(node)) {
    for (const item of node) collectTypes(item, out);
    return;
  }
  if (typeof node !== 'object') return;
  const t = node['@type'];
  if (typeof t === 'string') out.push(t);
  else if (Array.isArray(t)) for (const x of t) if (typeof x === 'string') out.push(x);
  if (node['@graph']) collectTypes(node['@graph'], out);
  for (const key of Object.keys(node)) {
    if (key === '@graph' || key === '@type') continue;
    const v = node[key];
    if (v && typeof v === 'object') collectTypes(v, out);
  }
}

export function analyzeHtml(html = '', pageUrl = 'https://example.com/') {
  const src = String(html || '');
  const attr = (tag, name) => {
    const re = new RegExp(`<${tag}\\b[^>]*?\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
    const m = src.match(re);
    return m ? decodeEntities((m[1] ?? m[2] ?? m[3] ?? '').trim()) : '';
  };
  const meta = (key) => {
    const re = new RegExp(
      `<meta\\b[^>]*?(?:name|property|itemprop)\\s*=\\s*["']${key}["'][^>]*?>`,
      'i'
    );
    const tag = src.match(re)?.[0];
    if (!tag) return '';
    const c = tag.match(/\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    return c ? decodeEntities((c[1] ?? c[2] ?? c[3] ?? '').trim()) : '';
  };

  const title = decodeEntities((src.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '')).replace(/\s+/g, ' ').trim();

  let lang = '';
  const htmlTag = src.match(/<html\b[^>]*>/i)?.[0] ?? '';
  const langMatch = htmlTag.match(/\blang\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
  if (langMatch) lang = (langMatch[1] ?? langMatch[2] ?? langMatch[3] ?? '').trim();

  const canonical = decodeEntities(
    src.match(/<link\b[^>]*?rel\s*=\s*["']?canonical["']?[^>]*?>/i)?.[0]?.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i)?.slice(1).find(Boolean) ?? ''
  );

  const h1s = [...src.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)]
    .map((m) => decodeEntities(stripTags(m[1])))
    .filter(Boolean);
  // An <h1> that is closed on the same tag or missing a close tag is rare; ignore.

  const og = {
    title: meta('og:title'),
    description: meta('og:description'),
    image: meta('og:image'),
    url: meta('og:url'),
  };

  // JSON-LD
  const jsonLdBlocks = [];
  for (const m of src.matchAll(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    const raw = m[1].trim();
    const types = [];
    try {
      const parsed = JSON.parse(raw);
      collectTypes(parsed, types);
      jsonLdBlocks.push({ valid: true, types: [...new Set(types)] });
    } catch {
      jsonLdBlocks.push({ valid: false, types: [], error: 'Invalid JSON' });
    }
  }
  const jsonLdTypes = [...new Set(jsonLdBlocks.filter((b) => b.valid).flatMap((b) => b.types))];

  // Visible text without scripts, styles, noscript, svg, templates.
  const withoutHidden = src
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<template\b[\s\S]*?<\/template>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');
  const bodyHtml = withoutHidden.match(/<body\b[^>]*>([\s\S]*)<\/body>/i)?.[1] ?? withoutHidden;
  const visibleText = decodeEntities(stripTags(bodyHtml));
  const wordCount = visibleText ? visibleText.split(/\s+/).filter((w) => /[a-z0-9]/i.test(w)).length : 0;

  // Internal links from raw HTML (what a non-JS crawler can follow).
  const internal = new Map();
  let externalCount = 0;
  let base;
  try { base = new URL(pageUrl); } catch { base = new URL('https://example.com/'); }
  for (const m of src.matchAll(/<a\b[^>]*href\s*=\s*["']([^"'#][^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const href = decodeEntities(m[1].trim());
    if (!href || /^(mailto:|tel:|javascript:|data:)/i.test(href)) continue;
    let abs;
    try { abs = new URL(href, base); } catch { continue; }
    if (abs.protocol !== 'http:' && abs.protocol !== 'https:') continue;
    if (abs.hostname !== base.hostname) { externalCount++; continue; }
    abs.hash = '';
    const key = abs.toString().replace(/\/$/, '') || abs.origin;
    const text = decodeEntities(stripTags(m[2])).slice(0, 120);
    if (!internal.has(key)) internal.set(key, text);
  }
  const internalLinks = [...internal.entries()].slice(0, 80).map(([href, text]) => ({ href, text }));

  return {
    title,
    description: meta('description'),
    canonical,
    lang,
    h1s,
    h1Count: h1s.length,
    og,
    ogCount: Object.values(og).filter(Boolean).length,
    jsonLdBlocks,
    jsonLdTypes,
    jsonLdValidCount: jsonLdBlocks.filter((b) => b.valid).length,
    jsonLdInvalidCount: jsonLdBlocks.filter((b) => !b.valid).length,
    hasScripts: /<script\b/i.test(src),
    wordCount,
    internalLinks,
    externalLinkCount: externalCount,
    bytes: new TextEncoder().encode(src).length,
  };
}

// ---------------------------------------------------------------------------
// Sitemap
// ---------------------------------------------------------------------------

export function parseSitemap(xml = '') {
  const text = String(xml || '');
  const isXml = /<urlset\b|<sitemapindex\b/i.test(text);
  const isIndex = /<sitemapindex\b/i.test(text);
  const locs = [...text.matchAll(/<loc>\s*(?:<!\[CDATA\[)?\s*([^<\]\s]+)\s*(?:\]\]>)?\s*<\/loc>/gi)]
    .map((m) => decodeEntities(m[1].trim()))
    .filter((u) => /^https?:\/\//i.test(u));
  return { isXml, isIndex, locs: [...new Set(locs)] };
}

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

export function gradeFor(score) {
  if (score >= 85) return { grade: 'A', label: 'AI-ready leader', line: 'AI search engines can reach, read, and understand your site.' };
  if (score >= 70) return { grade: 'B', label: 'Solid, with gaps', line: 'The foundation is there. A few fixes remove the friction.' };
  if (score >= 50) return { grade: 'C', label: 'Losing citations', line: 'AI engines can reach you, but they get little help understanding the site.' };
  if (score >= 30) return { grade: 'D', label: 'Mostly invisible', line: 'Key signals are missing or blocked. Fixes are simple and high leverage.' };
  return { grade: 'F', label: 'Invisible to AI search', line: 'AI engines are blocked or get an empty page. Start with the blockers.' };
}

export function buildAudit({
  inputUrl,
  finalUrl,
  homepage, // { status, contentType, html, bytes }
  robots, // { status, text } — status 0 means network error / not found
  llms, // { status, contentType, body }
  llmsFull, // { status }
  sitemap, // { source, status, xml, childCount, urlCount, sampleUrls }
  edge = [], // [{ name, httpStatus, ok, words, reason }] — homepage fetched as each AI search crawler
  elapsedMs = 0,
} = {}) {
  const checks = [];
  const add = (c) => {
    checks.push({ status: 'fail', points: 0, ...c });
    return checks[checks.length - 1];
  };

  // ---------------- 01 Access ----------------
  const robotsText = robots?.status === 200 && robots?.text ? robots.text : null;
  const access = analyzeRobots(robotsText);
  const robotsNotFound = robots?.status === 404;
  const robotsBlockedByEdge = !robotsText && robots?.status && ![404, 410].includes(robots.status);

  add({
    id: 'robots-exists',
    category: 'access',
    label: 'robots.txt exists',
    points: access.exists ? 1 : 0,
    max: 1,
    status: access.exists ? 'pass' : 'warn',
    detail: access.exists
      ? `Found (${access.sizeBytes.toLocaleString('en-US')} bytes).`
      : robotsBlockedByEdge
        ? `Could not read robots.txt (HTTP ${robots.status}).`
        : 'No robots.txt found. Crawlers are allowed by default, but you have no explicit policy.',
    fix: access.exists ? null : 'Add a robots.txt that names your AI crawler policy, then list your sitemap.',
  });

  for (const c of access.search) {
    const blocked = !c.allowed;
    add({
      id: `crawler-${c.name.toLowerCase()}`,
      category: 'access',
      label: `${c.name} allowed in robots.txt`,
      points: blocked ? 0 : 3,
      max: 3,
      status: blocked ? 'fail' : 'pass',
      detail: blocked
        ? `Blocked from "/" by "${c.rule}" in a ${c.group === 'specific' ? c.name : '*'} group. ${c.operator} — ${c.role}.`
        : c.rule
          ? `Allowed by "${c.rule}" in a ${c.group === 'specific' ? c.name : '*'} group. ${c.operator} — ${c.role}.`
          : `Allowed (${c.group === 'default' ? 'no robots.txt' : c.group === 'specific' ? 'no matching rule in the ' + c.name + ' group' : 'no matching rule in the * group'}). ${c.operator} — ${c.role}.`,
      fix: blocked
        ? `Unblock ${c.name}: remove "Disallow: /" from its group or add "User-agent: ${c.name}\\nAllow: /". ${c.role}.`
        : null,
    });
  }

  // Edge reachability: robots.txt says "allow", but a CDN or WAF can still block the bot.
  for (const c of access.search.filter((x) => x.edgeTest)) {
    const e = edge.find((x) => x.name === c.name);
    const robotsBlocked = !c.allowed;
    const ok = !robotsBlocked && e?.ok === true;
    add({
      id: `edge-${c.name.toLowerCase()}`,
      category: 'access',
      label: `${c.name} reaches the page past the edge`,
      points: ok ? 2 : 0,
      max: 2,
      status: ok ? 'pass' : robotsBlocked ? 'skipped' : !e || e.ok === null || e.ok === undefined ? 'warn' : 'fail',
      detail: robotsBlocked
        ? 'Blocked in robots.txt already, so the edge test does not apply.'
        : !e
          ? 'Edge request was not tested.'
          : e.ok === null || e.ok === undefined
            ? `Could not verify (${e.reason || 'request failed'}).`
            : e.ok
              ? `Fetched the homepage as ${c.name}: HTTP ${e.httpStatus}, ${e.words} words. No CDN or firewall block.`
              : `Fetched the homepage as ${c.name}: ${e.reason || `HTTP ${e.httpStatus}`}. robots.txt allows this crawler, but your edge refuses it.`,
      fix: ok || robotsBlocked
        ? null
        : 'Allow verified AI search bots in your CDN, WAF, or bot-protection settings (for example Cloudflare Bot Fight Mode or "Block AI bots"). Keep the rule narrow so Googlebot and Bingbot stay allowed.',
    });
  }

  // ---------------- 02 llms.txt ----------------
  const l = analyzeLlms(llms || {});
  const llmsUrl = safeOrigin(finalUrl) + '/llms.txt';
  add({
    id: 'llms-found',
    category: 'llms',
    label: 'llms.txt published',
    points: l.found ? 8 : 0,
    max: 8,
    status: l.found ? 'pass' : 'fail',
    detail: l.found
      ? `Found at /llms.txt (HTTP ${llms.status}, ${l.contentType || 'no content type'}, ${l.sizeBytes.toLocaleString('en-US')} bytes).`
      : llms?.status && llms.status !== 404
        ? `/llms.txt returned HTTP ${llms.status}.`
        : 'No /llms.txt file. This is an emerging convention that gives AI engines a clean map of your key pages.',
    fix: l.found ? null : 'Publish an llms.txt at your domain root. Generate a starter below from this scan.',
  });
  add({
    id: 'llms-valid',
    category: 'llms',
    label: 'llms.txt is a valid markdown file',
    points: l.valid ? 6 : 0,
    max: 6,
    status: l.valid ? 'pass' : l.found ? 'fail' : 'skipped',
    detail: !l.found
      ? 'Nothing to validate yet.'
      : l.valid
        ? 'Markdown format, starts with an H1 title.'
        : `Not valid: ${l.issues.join('; ')}.`,
    fix: l.found && !l.valid ? l.issues[0] : null,
  });
  add({
    id: 'llms-structure',
    category: 'llms',
    label: 'llms.txt has a summary and sections',
    points: (l.summary ? 1 : 0) + (l.sections > 0 ? 1 : 0),
    max: 2,
    status: l.found && l.summary && l.sections > 0 ? 'pass' : l.found ? 'fail' : 'skipped',
    detail: !l.found
      ? 'Nothing to check yet.'
      : `Blockquote summary: ${l.summary ? 'yes' : 'no'}. Sections (##): ${l.sections}.`,
    fix: l.found && (!l.summary || !l.sections) ? 'Add a one-line "> summary" and "## Key pages" sections.' : null,
  });
  add({
    id: 'llms-links',
    category: 'llms',
    label: 'llms.txt links key pages',
    points: l.linkCount >= 3 ? 2 : 0,
    max: 2,
    status: l.found && l.linkCount >= 3 ? 'pass' : l.found ? 'fail' : 'skipped',
    detail: l.found ? `${l.linkCount} markdown link${l.linkCount === 1 ? '' : 's'} found.` : 'Nothing to check yet.',
    fix: l.found && l.linkCount < 3 ? 'Link at least 3–10 key pages (products, docs, pricing, about).' : null,
  });
  add({
    id: 'llms-depth',
    category: 'llms',
    label: 'llms.txt covers 10+ pages',
    points: l.linkCount >= 10 ? 2 : 0,
    max: 2,
    status: l.found && l.linkCount >= 10 ? 'pass' : l.found ? 'warn' : 'skipped',
    detail: l.found ? `${l.linkCount} links.` : 'Nothing to check yet.',
    fix: l.found && l.linkCount < 10 ? 'Add the rest of your important pages: docs, pricing, case studies, FAQ.' : null,
  });

  // ---------------- 03 Schema ----------------
  const h = analyzeHtml(homepage?.html || '', finalUrl || inputUrl || 'https://example.com/');
  const types = h.jsonLdTypes;
  const hasOrg = types.some((t) => ORG_TYPES.has(t));
  const hasWebsite = types.includes('WebSite');
  const richTypes = types.filter((t) => RICH_SCHEMA_TYPES.has(t) && t !== 'Organization' && t !== 'LocalBusiness');
  add({
    id: 'jsonld-present',
    category: 'schema',
    label: 'Valid JSON-LD on the homepage',
    points: h.jsonLdValidCount > 0 ? 8 : 0,
    max: 8,
    status: h.jsonLdValidCount > 0 ? 'pass' : h.jsonLdInvalidCount > 0 ? 'fail' : 'fail',
    detail: h.jsonLdValidCount > 0
      ? `${h.jsonLdValidCount} valid block${h.jsonLdValidCount === 1 ? '' : 's'}: ${types.join(', ') || 'no types found'}.`
      : h.jsonLdInvalidCount > 0
        ? `${h.jsonLdInvalidCount} JSON-LD block${h.jsonLdInvalidCount === 1 ? '' : 's'} found but the JSON does not parse.`
        : 'No JSON-LD structured data in the raw HTML.',
    fix: h.jsonLdValidCount > 0
      ? null
      : h.jsonLdInvalidCount > 0
        ? 'Fix the JSON syntax in your existing ld+json block (trailing commas and smart quotes are common causes).'
        : 'Add a JSON-LD block naming your Organization and WebSite. See the generator below.',
  });
  add({
    id: 'schema-org',
    category: 'schema',
    label: 'Organization / entity schema',
    points: hasOrg ? 4 : 0,
    max: 4,
    status: hasOrg ? 'pass' : 'fail',
    detail: hasOrg ? `Found: ${types.filter((t) => ORG_TYPES.has(t)).join(', ')}.` : 'No Organization, LocalBusiness, or Person type found.',
    fix: hasOrg ? null : 'Add an Organization (or LocalBusiness) object with name, url, logo, and sameAs links to your profiles.',
  });
  add({
    id: 'schema-website',
    category: 'schema',
    label: 'WebSite schema',
    points: hasWebsite ? 3 : 0,
    max: 3,
    status: hasWebsite ? 'pass' : 'fail',
    detail: hasWebsite ? 'WebSite type found.' : 'No WebSite type found.',
    fix: hasWebsite ? null : 'Add a WebSite object with name and url so engines can connect pages to one site.',
  });
  add({
    id: 'schema-rich',
    category: 'schema',
    label: 'Content schema (FAQ, Article, Product…)',
    points: richTypes.length > 0 ? 5 : 0,
    max: 5,
    status: richTypes.length > 0 ? 'pass' : 'fail',
    detail: richTypes.length > 0 ? `Found: ${richTypes.join(', ')}.` : 'No FAQPage, Article, Product, HowTo, or similar content type found on the homepage.',
    fix: richTypes.length > 0 ? null : 'Mark up the content you already have: FAQPage for Q&A sections, Article for posts, Product for product pages.',
  });

  // ---------------- 04 Page basics ----------------
  const titleLen = h.title.length;
  add({
    id: 'title',
    category: 'page',
    label: 'Descriptive <title>',
    points: titleLen >= 15 && titleLen <= 65 ? 3 : 0,
    max: 3,
    status: titleLen >= 15 && titleLen <= 65 ? 'pass' : titleLen ? 'warn' : 'fail',
    detail: titleLen ? `"${h.title}" (${titleLen} chars).` : 'No <title> tag found.',
    fix: titleLen >= 15 && titleLen <= 65 ? null : 'Write a 15–65 character title that states what you do and for whom.',
  });
  const descLen = h.description.length;
  add({
    id: 'meta-description',
    category: 'page',
    label: 'Meta description',
    points: descLen >= 50 && descLen <= 160 ? 3 : 0,
    max: 3,
    status: descLen >= 50 && descLen <= 160 ? 'pass' : descLen ? 'warn' : 'fail',
    detail: descLen ? `${descLen} characters.` : 'No meta description.',
    fix: descLen >= 50 && descLen <= 160 ? null : 'Write a 50–160 character description that answers "what is this and who is it for".',
  });
  add({
    id: 'canonical',
    category: 'page',
    label: 'Canonical URL',
    points: h.canonical ? 2 : 0,
    max: 2,
    status: h.canonical ? 'pass' : 'fail',
    detail: h.canonical ? h.canonical : 'No <link rel="canonical"> found.',
    fix: h.canonical ? null : 'Add a canonical link that points to the preferred URL.',
  });
  add({
    id: 'lang',
    category: 'page',
    label: 'Language declared',
    points: h.lang ? 2 : 0,
    max: 2,
    status: h.lang ? 'pass' : 'fail',
    detail: h.lang ? `<html lang="${h.lang}">` : 'No lang attribute on <html>.',
    fix: h.lang ? null : 'Add lang="en" (or your language) to the <html> tag.',
  });
  add({
    id: 'h1',
    category: 'page',
    label: 'Single clear H1',
    points: h.h1Count === 1 ? 2 : 0,
    max: 2,
    status: h.h1Count === 1 ? 'pass' : h.h1Count === 0 ? 'fail' : 'warn',
    detail: h.h1Count === 0 ? 'No <h1> in the raw HTML.' : `${h.h1Count} <h1> tags: ${h.h1s.slice(0, 3).map((x) => `"${x}"`).join(', ')}${h.h1Count > 3 ? '…' : ''}.`,
    fix: h.h1Count === 1 ? null : h.h1Count === 0 ? 'Put one descriptive <h1> in the server-rendered HTML.' : 'Keep one <h1> per page; use <h2> for sections.',
  });
  add({
    id: 'open-graph',
    category: 'page',
    label: 'Open Graph tags',
    points: h.ogCount >= 3 ? 3 : 0,
    max: 3,
    status: h.ogCount >= 3 ? 'pass' : h.ogCount > 0 ? 'warn' : 'fail',
    detail: `${h.ogCount} of 4 core tags (title, description, image, url).`,
    fix: h.ogCount >= 3 ? null : 'Add og:title, og:description, og:image, and og:url.',
  });
  add({
    id: 'html-content',
    category: 'page',
    label: 'Content readable without JavaScript',
    points: h.wordCount >= 300 ? 5 : 0,
    max: 5,
    status: h.wordCount >= 300 ? 'pass' : 'fail',
    detail: `${h.wordCount.toLocaleString('en-US')} words in the raw HTML${h.wordCount < 100 && h.hasScripts ? ' — the page looks client-rendered, so crawlers that do not run JavaScript see almost nothing.' : '.'}`,
    fix: h.wordCount >= 300 ? null : 'Render your core text on the server (SSR or static HTML) so non-JS crawlers can read it.',
  });

  // ---------------- 05 Discovery ----------------
  const sm = parseSitemap(sitemap?.xml || '');
  const smFound = sitemap?.status === 200 && sm.isXml;
  const smUrls = Math.max(sm.locs.length, sitemap?.urlCount || 0);
  add({
    id: 'sitemap',
    category: 'discovery',
    label: 'XML sitemap available',
    points: smFound ? 6 : 0,
    max: 6,
    status: smFound ? 'pass' : 'fail',
    detail: smFound
      ? `Found via ${sitemap?.source === 'robots' ? 'robots.txt' : '/sitemap.xml'} (${sm.isIndex ? 'sitemap index' : 'url set'}).`
      : sitemap?.status === 200
        ? 'Sitemap URL returned something that is not valid XML.'
        : 'No working sitemap found in robots.txt or at /sitemap.xml.',
    fix: smFound ? null : 'Publish /sitemap.xml with your canonical URLs and declare it in robots.txt as "Sitemap: https://yourdomain.com/sitemap.xml".',
  });
  add({
    id: 'sitemap-urls',
    category: 'discovery',
    label: 'Sitemap lists URLs',
    points: smFound && smUrls > 0 ? 3 : 0,
    max: 3,
    status: smFound && smUrls > 0 ? 'pass' : smFound ? 'warn' : 'skipped',
    detail: smFound ? `${smUrls} URL${smUrls === 1 ? '' : 's'} found${sitemap?.urlCount > sm.locs.length ? ' across child sitemaps' : ''}.` : 'No sitemap to read.',
    fix: smFound && smUrls === 0 ? 'Make sure the sitemap contains <loc> entries with absolute URLs.' : null,
  });
  add({
    id: 'internal-links',
    category: 'discovery',
    label: 'Crawlable internal links',
    points: h.internalLinks.length >= 3 ? 3 : 0,
    max: 3,
    status: h.internalLinks.length >= 3 ? 'pass' : 'fail',
    detail: `${h.internalLinks.length} internal link${h.internalLinks.length === 1 ? '' : 's'} in the raw HTML.`,
    fix: h.internalLinks.length >= 3 ? null : 'Use real <a href> links in the server-rendered navigation so crawlers can discover your pages.',
  });
  const isHttps = /^https:\/\//i.test(finalUrl || '');
  add({
    id: 'https',
    category: 'discovery',
    label: 'Served over HTTPS',
    points: isHttps ? 3 : 0,
    max: 3,
    status: isHttps ? 'pass' : 'fail',
    detail: isHttps ? 'Final URL uses HTTPS.' : 'Site is served over plain HTTP.',
    fix: isHttps ? null : 'Install a TLS certificate and redirect HTTP to HTTPS.',
  });

  // ---------------- Totals ----------------
  const categoriesDef = [
    { key: 'access', name: 'AI crawler access', max: 25 },
    { key: 'llms', name: 'llms.txt', max: 20 },
    { key: 'schema', name: 'Structured data', max: 20 },
    { key: 'page', name: 'Page readability', max: 20 },
    { key: 'discovery', name: 'Discovery', max: 15 },
  ];
  const categories = categoriesDef.map((c) => {
    const items = checks.filter((x) => x.category === c.key);
    const score = items.reduce((s, x) => s + x.points, 0);
    const max = items.reduce((s, x) => s + x.max, 0) || c.max;
    return { ...c, max, score, pct: Math.round((score / (max || c.max)) * 100) };
  });
  const score = Math.max(0, Math.min(100, Math.round(categories.reduce((s, c) => s + c.score, 0))));
  const g = gradeFor(score);

  // Priority fixes: failed checks sorted by weight lost, blockers first.
  const priorityFixes = checks
    .filter((c) => (c.status === 'fail' || c.status === 'warn') && c.fix)
    .map((c) => ({ id: c.id, label: c.label, category: c.category, lost: c.max - c.points, status: c.status, detail: c.detail, fix: c.fix }))
    .sort((a, b) => b.lost - a.lost)
    .slice(0, 5);

  // Pages for the llms.txt generator: sitemap first, then internal links.
  const pages = [];
  const seen = new Set();
  const origin = safeOrigin(finalUrl);
  for (const u of sitemap?.sampleUrls || []) {
    if (!u.startsWith(origin)) continue;
    const clean = u.split('#')[0];
    if (seen.has(clean)) continue;
    seen.add(clean);
    pages.push({ url: clean, text: '' });
  }
  for (const link of h.internalLinks) {
    if (seen.has(link.href)) continue;
    seen.add(link.href);
    pages.push({ url: link.href, text: link.text });
  }

  const report = {
    inputUrl,
    url: finalUrl,
    origin,
    scannedAt: new Date().toISOString(),
    elapsedMs,
    score,
    grade: g.grade,
    gradeLabel: g.label,
    gradeLine: g.line,
    categories,
    checks,
    priorityFixes,
    access: {
      robotsStatus: robots?.status ?? 0,
      robotsSizeBytes: access.sizeBytes,
      search: access.search,
      training: access.training,
      sitemaps: access.sitemaps,
      contentSignals: access.contentSignals,
      blockedSearchCount: access.blockedSearchCount,
      blockedTrainingCount: access.blockedTrainingCount,
      namedSearchCount: access.namedSearchCount,
      edge: access.search
        .filter((c) => c.edgeTest)
        .map((c) => {
          const e = edge.find((x) => x.name === c.name) || { ok: null, reason: 'not tested' };
          return {
            name: c.name,
            robotsAllowed: c.allowed,
            reachable: c.allowed ? e.ok === true : false,
            httpStatus: e.httpStatus ?? 0,
            words: e.words ?? 0,
            reason: c.allowed ? e.reason || '' : 'Blocked in robots.txt',
          };
        }),
    },
    llms: {
      status: llms?.status ?? 0,
      contentType: l.contentType,
      found: l.found,
      valid: l.valid,
      title: l.title,
      summary: l.summary,
      sections: l.sections,
      linkCount: l.linkCount,
      issues: l.issues,
      llmsFullStatus: llmsFull?.status ?? 0,
      preview: l.found ? (llms.body || '').slice(0, 6000) : '',
    },
    site: {
      title: h.title,
      description: h.description,
      h1: h.h1s[0] || '',
      lang: h.lang,
      og: h.og,
      jsonLdTypes: h.jsonLdTypes,
      jsonLdValidCount: h.jsonLdValidCount,
      wordCount: h.wordCount,
      internalLinkCount: h.internalLinks.length,
      internalLinks: h.internalLinks.slice(0, 24),
      sitemapUrlCount: smUrls,
      pages: pages.slice(0, 60),
      https: isHttps,
    },
  };

  // Ready-to-paste files, generated from the report so every caller gets them.
  const robotsSnippet = generateRobotsSnippet(report);
  report.snippets = {
    llmsTxt: generateLlmsTxt(report),
    robotsTxt: robotsSnippet.text,
    robotsNote: robotsSnippet.note,
    schemaJsonLd: generateSchemaSnippet(report),
  };
  return report;
}

function safeOrigin(url) {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// Generators (return ready-to-paste files)
// ---------------------------------------------------------------------------

export function generateLlmsTxt(report) {
  const site = report?.site || {};
  const name = (site.title || '').split(/\s+[—–|·-]\s+/)[0].trim() || new URL(report.url).hostname.replace(/^www\./, '');
  const summary = site.description || `Official website for ${name}.`;
  const origin = report.origin || '';
  const home = origin + '/';
  const pages = (site.pages || []).filter((p) => p.url !== home && p.url !== origin && p.url !== origin + '/index.html');

  const labelFor = (p) => {
    const t = (p.text || '').trim();
    if (t && t.length >= 2 && t.length <= 60 && !/^(home|menu|read more|learn more|click here|more|→)$/i.test(t)) return t;
    try {
      const u = new URL(p.url);
      const seg = u.pathname.split('/').filter(Boolean).pop() || 'home';
      return decodeURIComponent(seg).replace(/[-_]+/g, ' ').replace(/\.\w+$/, '').replace(/\b\w/g, (c) => c.toUpperCase());
    } catch {
      return 'Page';
    }
  };

  const seenLabel = new Set();
  const lines = [];
  for (const p of pages) {
    const label = labelFor(p);
    const key = label.toLowerCase();
    if (seenLabel.has(key) && seenLabel.size >= 3) continue;
    seenLabel.add(key);
    const desc = p.text && p.text !== label ? `: ${p.text}` : '';
    lines.push(`- [${label}](${p.url})${desc}`);
    if (lines.length >= 20) break;
  }

  const out = [
    `# ${name}`,
    '',
    `> ${summary}`,
    '',
    '## Key pages',
    '',
    `- [Home](${home}): Main entry point`,
    ...lines,
    '',
    '## About',
    '',
    `- [About](${origin}/about): Company, team, and mission`,
    '- [Contact](mailto:hello@example.com): Replace with your real contact page or address',
    '',
  ];
  return out.join('\n');
}

export function generateRobotsSnippet(report) {
  const access = report.access;
  const blockedSearch = access.search.filter((c) => !c.allowed).map((c) => c.name);
  const lines = [
    '# --- AI search crawlers: allow (keep your site eligible for AI answers) ---',
  ];
  for (const c of SEARCH_CRAWLERS) {
    lines.push('User-agent: ' + c.name);
    lines.push('Allow: /');
    lines.push('');
  }
  lines.push('# --- AI training crawlers: your choice. Disallow a bot to opt out of model training,');
  lines.push('# or delete these lines to allow it. None of these control AI search visibility. ---');
  for (const c of TRAINING_CRAWLERS) {
    lines.push('User-agent: ' + c.name);
    lines.push('Disallow: /');
    lines.push('');
  }
  if (report.site?.sitemapUrlCount > 0) {
    lines.push(`Sitemap: ${report.origin}/sitemap.xml`);
    lines.push('');
  }
  const note = blockedSearch.length
    ? `These crawlers are blocked on your live site today: ${blockedSearch.join(', ')}. Remove those blocks first.`
    : 'Your live site allows all six search crawlers today. Keep it that way.';
  return { text: lines.join('\n'), note };
}

export function generateSchemaSnippet(report) {
  const site = report?.site || {};
  const origin = report.origin;
  const name = (site.title || '').split(/\s+[—–|·-]\s+/)[0].trim() || new URL(report.url).hostname.replace(/^www\./, '');
  const graph = {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'Organization',
        '@id': `${origin}/#organization`,
        name,
        url: origin + '/',
        description: site.description || undefined,
        logo: site.og?.image || undefined,
      },
      {
        '@type': 'WebSite',
        '@id': `${origin}/#website`,
        name,
        url: origin + '/',
        description: site.description || undefined,
        publisher: { '@id': `${origin}/#organization` },
        inLanguage: site.lang || 'en',
      },
    ],
  };
  return JSON.stringify(graph, null, 2)
    .replace(/\n\s*"description": [^,\n]*,\n(\s*"logo")/g, '\n$1')
    .replace(/,\n\s*"logo": [^,\n]*\n(\s*})/g, '\n$1')
    .replace(/,\n\s*"inLanguage": "[^"]*"\n(\s*})/g, '\n$1');
}
