// lib/scan.js — fetch orchestration for a live site scan. Node runtime only.
import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import {
  SEARCH_CRAWLERS,
  analyzeHtml,
  buildAudit,
  evaluateCrawler,
  normalizeUrl,
  parseRobots,
  parseSitemap,
} from './audit.js';
import { SITE } from './config.js';

export class ScanError extends Error {
  constructor(code, message, status = 422) {
    super(message);
    this.name = 'ScanError';
    this.code = code;
    this.status = status;
  }
}

export function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b, c] = ip.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // carrier-grade NAT
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF protocol assignments + TEST-NET-1
    if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
    if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
    if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
    return false;
  }
  const g = ipv6Groups(ip.toLowerCase());
  if (!g) return true; // unparseable IPv6: refuse to fetch
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g;
  if (g.every((x) => x === 0)) return true; // ::
  if (g.slice(0, 7).every((x) => x === 0) && g7 === 1) return true; // ::1
  if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g0 & 0xffc0) === 0xfec0) return true; // fec0::/10 deprecated site-local
  if (g0 === 0x2001 && g1 === 0x0000) return true; // 2001::/32 Teredo
  const embedsPrivateV4 = () => isPrivateIp([g6 >> 8, g6 & 255, g7 >> 8, g7 & 255].join('.'));
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && (g5 === 0 || g5 === 0xffff)) return embedsPrivateV4(); // IPv4-compatible / IPv4-mapped (dotted or hex form)
  if (g0 === 0x64 && g1 === 0xff9b) return embedsPrivateV4(); // NAT64 well-known prefix
  if (g0 === 0x2002) return isPrivateIp([g1 >> 8, g1 & 255, g2 >> 8, g2 & 255].join('.')); // 6to4
  return false;
}

function ipv6Groups(ip) {
  let s = String(ip).split('%')[0].toLowerCase(); // drop zone id
  const v4 = s.match(/(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (v4) {
    const p = v4[1].split('.').map(Number);
    if (p.some((n) => n > 255)) return null;
    s = s.slice(0, -v4[1].length) + ((p[0] << 8) | p[1]).toString(16) + ':' + ((p[2] << 8) | p[3]).toString(16);
  }
  if (!s.includes(':')) return null;
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1 && head.length !== 8) return null;
  const missing = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (missing < 0) return null;
  const all = [...head, ...Array(missing).fill('0'), ...tail];
  if (all.length !== 8 || all.some((x) => !/^[0-9a-f]{1,4}$/.test(x))) return null;
  return all.map((x) => parseInt(x, 16));
}

async function assertPublicHost(url) {
  const host = url.hostname.toLowerCase();
  if (
    !host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') ||
    host.endsWith('.internal') || host.endsWith('.home.arpa')
  ) {
    throw new ScanError('URL_NOT_ALLOWED', 'Only public websites can be scanned.', 400);
  }
  if (net.isIP(host.replace(/^\[|\]$/g, ''))) {
    throw new ScanError('URL_NOT_ALLOWED', 'Enter a domain name, not an IP address.', 400);
  }
  let records;
  try {
    records = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw new ScanError('DNS_FAILED', `Could not find the domain "${host}". Check the spelling and try again.`, 422);
  }
  if (!records.length || records.some((r) => isPrivateIp(r.address))) {
    throw new ScanError('URL_NOT_ALLOWED', 'Only public websites can be scanned.', 400);
  }
}

// Every DNS answer is checked, and the socket is then opened to the exact address that
// passed this check. This closes the DNS-rebinding window between validation and connect.
export function pickVettedAddress(records) {
  if (!Array.isArray(records) || records.length === 0) {
    throw new ScanError('DNS_FAILED', 'Could not find that domain. Check the spelling and try again.', 422);
  }
  if (records.some((r) => !r || typeof r.address !== 'string' || isPrivateIp(r.address))) {
    throw new ScanError('URL_NOT_ALLOWED', 'Only public websites can be scanned.', 400);
  }
  const chosen = records[0];
  return {
    address: chosen.address,
    family: chosen.family || (net.isIPv6(chosen.address) ? 6 : 4),
    records: records.map((r) => ({ address: r.address, family: r.family || (net.isIPv6(r.address) ? 6 : 4) })),
  };
}

// Custom lookup for node:http/https. It resolves the name itself, refuses any answer set
// that contains a private address, and hands the socket only a vetted address.
function guardedLookup(hostname, options, callback) {
  const opts = typeof options === 'function' ? {} : options || {};
  const done = typeof options === 'function' ? options : callback;
  lookup(hostname, { all: true, verbatim: true })
    .then((records) => {
      let vetted;
      try {
        vetted = pickVettedAddress(records);
      } catch (err) {
        done(err);
        return;
      }
      if (opts.all) done(null, vetted.records);
      else done(null, vetted.address, vetted.family);
    })
    .catch((err) => {
      const e = new Error(`Could not resolve ${hostname}`);
      e.code = err?.code || 'ENOTFOUND';
      done(e);
    });
}

function fetchOnce(current, { timeoutMs, maxBytes, headers }) {
  return new Promise((resolve, reject) => {
    const isHttps = current.protocol === 'https:';
    const mod = isHttps ? https : http;
    const options = {
      protocol: current.protocol,
      hostname: current.hostname,
      port: current.port || (isHttps ? 443 : 80),
      path: `${current.pathname}${current.search}`,
      method: 'GET',
      headers: { 'user-agent': SITE.userAgent, ...headers, host: current.host },
      lookup: guardedLookup,
      agent: false,
      ...(isHttps ? { servername: current.hostname } : {}),
    };
    let settled = false;
    let timer = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn(value);
    };

    const req = mod.request(options, (res) => {
      const status = res.statusCode || 0;
      const location = res.headers?.location;
      if (status >= 300 && status < 400 && location) {
        res.on('error', () => {});
        res.resume();
        finish(resolve, { status, headers: res.headers, text: '', bytes: 0, truncated: false });
        return;
      }
      const chunks = [];
      let total = 0;
      let truncated = false;
      let ended = false;
      const complete = () => {
        if (ended) return;
        ended = true;
        const buf = Buffer.concat(chunks, total);
        finish(resolve, {
          status,
          headers: res.headers,
          text: new TextDecoder('utf-8').decode(buf),
          bytes: total,
          truncated,
        });
      };
      res.on('data', (chunk) => {
        if (ended) return;
        if (total >= maxBytes) { truncated = true; res.destroy(); return; }
        const remaining = maxBytes - total;
        if (chunk.length > remaining) {
          chunks.push(chunk.subarray(0, remaining));
          total += remaining;
          truncated = true;
          res.destroy();
          return;
        }
        chunks.push(chunk);
        total += chunk.length;
      });
      res.on('end', complete);
      res.on('close', () => {
        if (ended) return;
        if (res.complete || truncated) { complete(); return; }
        const err = new Error('Connection closed before the response completed');
        err.code = 'ECONNRESET';
        finish(reject, err);
      });
      res.on('error', (err) => {
        if (truncated) { complete(); return; }
        finish(reject, err);
      });
    });

    timer = setTimeout(() => {
      const err = new Error(`Request timed out after ${timeoutMs} ms`);
      err.name = 'TimeoutError';
      err.code = 'ETIMEDOUT';
      req.destroy(err);
      finish(reject, err);
    }, timeoutMs);
    req.on('error', (err) => finish(reject, err));
    req.end();
  });
}

async function safeFetch(target, { timeoutMs = 6000, maxBytes = 512_000, headers = {}, maxRedirects = 4 } = {}) {
  let current;
  try {
    current = new URL(target);
  } catch {
    throw new ScanError('INVALID_URL', 'Enter a valid public website address, like example.com.', 400);
  }
  if (current.protocol !== 'http:' && current.protocol !== 'https:') {
    throw new ScanError('URL_NOT_ALLOWED', 'Only http and https addresses can be scanned.', 400);
  }
  await assertPublicHost(current);

  for (let hop = 0; hop <= maxRedirects; hop++) {
    let res;
    try {
      res = await fetchOnce(current, { timeoutMs, maxBytes, headers });
    } catch (err) {
      if (err instanceof ScanError) throw err;
      if (err?.code === 'ENOTFOUND' || err?.code === 'EAI_AGAIN' || err?.code === 'EAI_NONAME') {
        throw new ScanError('DNS_FAILED', `Could not find the domain "${current.hostname}". Check the spelling and try again.`, 422);
      }
      if (err?.code === 'ETIMEDOUT' && err?.name !== 'TimeoutError') {
        const timeoutErr = new Error('Request timed out');
        timeoutErr.name = 'TimeoutError';
        throw timeoutErr;
      }
      throw err;
    }
    const location = res.headers?.location;
    if (res.status >= 300 && res.status < 400 && location) {
      let next;
      try { next = new URL(location, current); } catch { throw new ScanError('BAD_REDIRECT', 'The site redirected to an invalid address.'); }
      if (next.protocol !== 'http:' && next.protocol !== 'https:') throw new ScanError('URL_NOT_ALLOWED', 'The site redirected to a non-web address.', 400);
      await assertPublicHost(next);
      current = next;
      continue;
    }
    return {
      status: res.status,
      url: current.toString(),
      contentType: String(res.headers?.['content-type'] || '').toLowerCase(),
      text: res.text,
      bytes: res.bytes,
      truncated: res.truncated,
    };
  }
  throw new ScanError('TOO_MANY_REDIRECTS', 'The site redirected too many times.');
}

async function softFetch(url, opts) {
  try {
    return await safeFetch(url, opts);
  } catch (err) {
    return { status: 0, url, contentType: '', text: '', bytes: 0, error: err?.code || 'FETCH_FAILED' };
  }
}

const looksLikeHtml = (text, contentType) =>
  contentType.includes('text/html') || /^\s*<(!doctype html|html|head|body)\b/i.test(text.slice(0, 200));

export async function scanSite(input, { maxElapsedMs = 20_000 } = {}) {
  const started = Date.now();
  const normalized = normalizeUrl(input);
  if (!normalized) {
    throw new ScanError('INVALID_URL', 'Enter a valid public website address, like example.com.', 400);
  }

  // Respect an explicit opt-out for CrawlPassBot before fetching anything else.
  const startOrigin = new URL(normalized).origin;
  const preRobots = await softFetch(`${startOrigin}/robots.txt`, {
    timeoutMs: 5000, maxBytes: 120_000, headers: { accept: 'text/plain,*/*;q=0.5' },
  });
  if (preRobots.status === 200 && preRobots.text.trim() && !looksLikeHtml(preRobots.text, preRobots.contentType)) {
    const verdict = evaluateCrawler(parseRobots(preRobots.text), 'CrawlPassBot', '/');
    if (!verdict.allowed) {
      throw new ScanError(
        'OPTED_OUT',
        'This site\'s robots.txt asks CrawlPassBot not to scan it, so we stopped. Email us if you want a manual Fix Pack instead.',
        422
      );
    }
  }

  let home;
  try {
    home = await safeFetch(normalized, {
      timeoutMs: 8500,
      maxBytes: 900_000,
      headers: { accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5' },
    });
  } catch (err) {
    if (err instanceof ScanError) throw err;
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      throw new ScanError('TIMEOUT', 'The site took too long to answer (more than 8 seconds). Try again, or scan a faster page.', 504);
    }
    throw new ScanError('UNREACHABLE', 'Could not connect to that site. Check the address and try again.', 422);
  }

  if ([401, 403, 406, 429, 503].includes(home.status) && looksLikeHtml(home.text, home.contentType)) {
    // A block page is itself a finding. Still report it clearly.
    throw new ScanError(
      'SITE_BLOCKED',
      `The site answered HTTP ${home.status} to our scanner. Bot protection or a firewall refused an automated request. That is worth fixing: AI crawlers often get the same treatment. Request a Fix Pack and we will analyze it manually.`,
      422
    );
  }
  if (home.status >= 400) {
    throw new ScanError('HTTP_ERROR', `The page answered HTTP ${home.status}. Check that the address is correct and public.`, 422);
  }
  if (looksLikeHtml(home.text, home.contentType) === false && !home.text.includes('<')) {
    throw new ScanError('NOT_HTML', 'That address does not return an HTML page. Try the homepage of the site.', 422);
  }

  let finalUrl, origin;
  try {
    finalUrl = home.url;
    origin = new URL(finalUrl).origin;
  } catch {
    throw new ScanError('INVALID_URL', 'The site returned an invalid address.', 422);
  }

  // Fetch the homepage as real AI search crawlers to catch CDN/WAF blocks that robots.txt
  // never mentions. Compared with the baseline fetch above.
  const baseline = analyzeHtml(home.text, finalUrl);
  const edgePromise = Promise.all(
    SEARCH_CRAWLERS.filter((c) => c.edgeTest).map(async (c) => {
      const res = await softFetch(finalUrl, {
        timeoutMs: 6000,
        maxBytes: 300_000,
        headers: { accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5', 'user-agent': c.userAgent },
      });
      if (!res.status) return { name: c.name, httpStatus: 0, ok: null, words: 0, reason: 'the request failed or timed out' };
      const words = analyzeHtml(res.text, finalUrl).wordCount;
      const challenge = /just a moment|attention required|checking your browser|enable javascript and cookies to continue|cf-chl|access denied/i.test(res.text.slice(0, 4000)) && words < 250;
      let ok = true;
      let reason = '';
      if ([401, 403, 406, 429, 503].includes(res.status)) {
        ok = false;
        reason = `HTTP ${res.status}${challenge ? ' (bot challenge page)' : ''}`;
      } else if (challenge) {
        ok = false;
        reason = 'a bot challenge page was returned instead of your content';
      } else if (res.status >= 400) {
        ok = false;
        reason = `HTTP ${res.status}`;
      } else if (baseline.wordCount >= 200 && words < baseline.wordCount * 0.2) {
        ok = false;
        reason = `only ${words} words returned vs ${baseline.wordCount} for a normal browser fetch`;
      }
      return { name: c.name, httpStatus: res.status, ok, words, reason };
    })
  );

  // Sub-resources in parallel on the final origin.
  const [robotsFresh, llmsRes, llmsFullRes, defaultSitemapRes, edge] = await Promise.all([
    origin === startOrigin ? Promise.resolve(null) : softFetch(`${origin}/robots.txt`, { timeoutMs: 5000, maxBytes: 120_000, headers: { accept: 'text/plain,*/*;q=0.5' } }),
    softFetch(`${origin}/llms.txt`, { timeoutMs: 5000, maxBytes: 200_000, headers: { accept: 'text/plain,text/markdown,*/*;q=0.5' } }),
    softFetch(`${origin}/llms-full.txt`, { timeoutMs: 4000, maxBytes: 2048, headers: { accept: 'text/plain,text/markdown,*/*;q=0.5' } }),
    softFetch(`${origin}/sitemap.xml`, { timeoutMs: 5000, maxBytes: 400_000, headers: { accept: 'application/xml,text/xml,*/*;q=0.5' } }),
    edgePromise,
  ]);
  const robotsRes = robotsFresh || preRobots;

  const robots =
    robotsRes.status === 200 && robotsRes.text.trim() && !looksLikeHtml(robotsRes.text, robotsRes.contentType)
      ? { status: 200, text: robotsRes.text }
      : { status: robotsRes.status, text: '' };

  const llms = {
    status: llmsRes.status,
    contentType: llmsRes.contentType,
    body: llmsRes.status === 200 ? llmsRes.text : '',
  };
  const llmsFull = { status: llmsFullRes.status };

  // Sitemap: prefer the one declared in robots.txt, fall back to /sitemap.xml.
  const declared = robots.text ? parseRobots(robots.text).sitemaps : [];
  let sitemap = { source: 'none', status: 0, xml: '', urlCount: 0, sampleUrls: [], isIndex: false };

  const trySitemap = async (url, source) => {
    const res = await softFetch(url, { timeoutMs: 5000, maxBytes: 400_000, headers: { accept: 'application/xml,text/xml,*/*;q=0.5' } });
    if (res.status !== 200) return null;
    if (looksLikeHtml(res.text, res.contentType) && !/<urlset\b|<sitemapindex\b/i.test(res.text)) return null;
    const parsed = parseSitemap(res.text);
    if (!parsed.isXml) return null;
    const out = { source, status: 200, xml: res.text, urlCount: parsed.locs.length, sampleUrls: parsed.locs.slice(0, 60), isIndex: parsed.isIndex };
    if (parsed.isIndex && parsed.locs.length > 0 && Date.now() - started < maxElapsedMs - 5000) {
      const children = await Promise.all(
        parsed.locs.slice(0, 2).map((u) => softFetch(u, { timeoutMs: 4000, maxBytes: 400_000, headers: { accept: 'application/xml,text/xml,*/*;q=0.5' } }))
      );
      const urls = [];
      let count = 0;
      for (const child of children) {
        if (child.status !== 200) continue;
        const p = parseSitemap(child.text);
        count += p.locs.length;
        for (const u of p.locs) if (urls.length < 60) urls.push(u);
      }
      if (count > 0) { out.urlCount = count; out.sampleUrls = urls; }
    }
    return out;
  };

  let fromRobots = null;
  for (const smUrl of declared.slice(0, 2)) {
    if (Date.now() - started > maxElapsedMs - 4000) break;
    fromRobots = await trySitemap(smUrl, 'robots');
    if (fromRobots) break;
  }
  if (fromRobots) sitemap = fromRobots;
  else if (defaultSitemapRes.status === 200) {
    const parsed = parseSitemap(defaultSitemapRes.text);
    if (parsed.isXml) {
      sitemap = { source: 'default', status: 200, xml: defaultSitemapRes.text, urlCount: parsed.locs.length, sampleUrls: parsed.locs.slice(0, 60), isIndex: parsed.isIndex };
      if (parsed.isIndex && parsed.locs.length > 0 && Date.now() - started < maxElapsedMs - 5000) {
        const children = await Promise.all(
          parsed.locs.slice(0, 2).map((u) => softFetch(u, { timeoutMs: 4000, maxBytes: 400_000, headers: { accept: 'application/xml,text/xml,*/*;q=0.5' } }))
        );
        const urls = [];
        let count = 0;
        for (const child of children) {
          if (child.status !== 200) continue;
          const p = parseSitemap(child.text);
          count += p.locs.length;
          for (const u of p.locs) if (urls.length < 60) urls.push(u);
        }
        if (count > 0) { sitemap.urlCount = count; sitemap.sampleUrls = urls; }
      }
    }
  }

  const report = buildAudit({
    inputUrl: normalized,
    finalUrl,
    homepage: { status: home.status, contentType: home.contentType, html: home.text, bytes: home.bytes },
    robots,
    llms,
    llmsFull,
    sitemap,
    edge,
    elapsedMs: Date.now() - started,
  });
  report.elapsedMs = Date.now() - started;
  report.meta = {
    scanner: SITE.name,
    version: SITE.version,
    truncated: {
      homepage: home.truncated,
      llms: Boolean(llmsRes.truncated),
      robots: Boolean(robotsRes.truncated),
      sitemap: Boolean(defaultSitemapRes.truncated),
    },
  };
  return report;
}
