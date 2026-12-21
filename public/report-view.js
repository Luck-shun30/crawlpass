// public/report-view.js — shared report renderer for the home page and /r/ shared reports.

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const STATUS_LABEL = { pass: 'PASS', fail: 'FAIL', warn: 'WARN', skipped: 'N/A' };
const toNum = (v, fallback = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

function fmtDate(iso) {
  try {
    return new Date(iso).toLocaleString('en-US', {
      month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit',
    });
  } catch {
    return '';
  }
}

function hostOf(u) {
  try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return u || ''; }
}

function scoreTone(score) {
  if (score >= 85) return 'Excellent';
  if (score >= 70) return 'Good';
  if (score >= 50) return 'Needs work';
  return 'At risk';
}

function crawlerRows(list) {
  return list.map((c) => {
    const rule = c.rule
      ? `${c.rule} · ${c.group === 'specific' ? c.name + ' group' : c.group === 'wildcard' ? '* group' : 'default'}`
      : c.group === 'default' ? 'no robots.txt — allowed by default' : 'allowed — no matching rule';
    return `<li class="crawler ${c.allowed ? 'ok' : 'blocked'}">
      <span class="tick" aria-hidden="true"></span>
      <span class="crawler-name">${esc(c.name)}</span>
      <span class="crawler-role">${esc(c.operator)} · ${esc(c.role)}</span>
      <span class="crawler-rule">${c.allowed ? '✓ ' : '✕ '}${esc(rule)}</span>
    </li>`;
  }).join('');
}

function checksHTML(report) {
  const cats = report.categories || [];
  return cats.map((cat, idx) => {
    const items = (report.checks || []).filter((c) => c.category === cat.key);
    const rows = items.map((c) => {
      const st = STATUS_LABEL[c.status] ? c.status : 'skipped';
      return `<div class="check">
        <span class="badge badge-${st}">${STATUS_LABEL[st]}</span>
        <div>
          <p class="check-label">${esc(c.label)}<span class="check-pts">${toNum(c.points)}/${toNum(c.max)} pts</span></p>
          <p class="check-detail">${esc(c.detail)}</p>
          ${c.fix ? `<p class="check-fix"><strong>Fix:</strong> ${esc(c.fix)}</p>` : ''}
        </div>
      </div>`;
    }).join('');
    return `<section class="check-group" aria-label="${esc(cat.name)} checks">
      <h3><span>${String(idx + 1).padStart(2, '0')} — ${esc(cat.name)}</span><span class="cg-score">${toNum(cat.score)} / ${toNum(cat.max)}</span></h3>
      ${rows}
    </section>`;
  }).join('');
}

function generatorsHTML(report) {
  const s = report.snippets || {};
  return `<div class="tabs" role="tablist" aria-label="Generated files">
      <button class="tab" role="tab" id="tab-llms" aria-controls="genCode" aria-selected="true" data-gen="llmsTxt">llms.txt</button>
      <button class="tab" role="tab" id="tab-robots" aria-controls="genCode" aria-selected="false" data-gen="robotsTxt">robots.txt policy</button>
      <button class="tab" role="tab" id="tab-schema" aria-controls="genCode" aria-selected="false" data-gen="schemaJsonLd">JSON-LD schema</button>
    </div>
    <p class="gen-note" id="genNote"></p>
    <pre class="codeblock" tabindex="0"><code id="genCode"></code></pre>
    <div class="gen-actions">
      <button class="btn btn-small" type="button" id="copyGen">Copy</button>
      <button class="btn btn-small" type="button" id="downloadGen">Download</button>
      <span class="copy-status" id="copyStatus" role="status" aria-live="polite"></span>
    </div>`;
}

function ctaHTML(report, shared) {
  if (shared) {
    const link = `/?plan=fix-pack&site=${encodeURIComponent(report.url)}#get-fix`;
    return `<div class="cta-copy">
        <p class="label">Done-for-you option</p>
        <h3>Want these fixes shipped for you?</h3>
        <p>The Fix Pack includes a human-reviewed report, production-ready llms.txt, a split robots.txt policy, schema, metadata fixes, and a 30-day action list. Delivered in 2 business days for $79.</p>
      </div>
      <div class="cta-act">
        <a class="btn btn-primary" href="${link}">Request the Fix Pack — $79</a>
        <p class="cta-fine">Or run your own free scan in 10 seconds.</p>
      </div>`;
  }
  return `<div class="cta-copy">
      <p class="label">Done-for-you option</p>
      <h3>Want these fixes shipped for you?</h3>
      <p>The Fix Pack includes a human-reviewed report, production-ready llms.txt, a split robots.txt policy, schema, metadata fixes, and a 30-day action list. Delivered in 2 business days for $79.</p>
    </div>
    <div class="cta-act">
      <button class="btn btn-primary" type="button" data-open-lead="fix-pack">Request the Fix Pack — $79</button>
      <button class="btn btn-small" type="button" data-open-lead="pro-audit">See the $199 Pro Audit</button>
    </div>`;
}

export function renderReport(container, report, { shared = false } = {}) {
  const access = report.access || {};
  const site = report.site || {};
  const cats = report.categories || [];
  const checks = report.checks || [];
  const passed = checks.filter((c) => c.status === 'pass').length;
  const counted = checks.filter((c) => c.status !== 'skipped').length;
  const edge = access.edge || [];
  const edgeText = edge.map((e) => {
    if (!e.robotsAllowed) return `${e.name}: blocked in robots.txt`;
    return e.reachable ? `${e.name}: reached your page (HTTP ${e.httpStatus || 200})` : `${e.name}: ${e.reason || 'blocked'}`;
  }).join(' · ');
  const circumference = 2 * Math.PI * 88;
  const score = Math.max(0, Math.min(100, Math.round(toNum(report.score))));
  const offset = circumference * (1 - score / 100);

  const html = `
  <div class="report-shell">
    <div class="report-head grid">
      <div class="c1-8">
        <p class="label">Scan report · ${esc(fmtDate(report.scannedAt))}</p>
        <p class="report-url">${esc(hostOf(report.url))}</p>
        <p class="muted small" style="margin:0">${esc(report.url)} · scanned in ${(Math.max(0, toNum(report.elapsedMs)) / 1000).toFixed(1)}s · ${passed} of ${counted} scored checks passed</p>
      </div>
      <div class="c9-12 report-actions">
        ${shared ? `<a class="btn btn-small" href="/">Scan your own site</a>` : `<button class="btn btn-small" type="button" id="shareReport">Share report</button>`}
        <span class="share-out" id="shareOut" role="status" aria-live="polite"></span>
      </div>
    </div>

    <div class="score-band grid">
      <div class="c1-5 score-block">
        <div class="dial" id="scoreDial" data-score="${score}">
          <svg viewBox="0 0 200 200" role="img" aria-label="Readiness score: ${score} out of 100">
            <circle class="track" cx="100" cy="100" r="88"></circle>
            <circle class="arc" id="scoreArc" cx="100" cy="100" r="88" stroke-dasharray="${circumference.toFixed(1)}" stroke-dashoffset="${circumference.toFixed(1)}" data-target="${offset.toFixed(1)}"></circle>
          </svg>
          <div class="dial-center">
            <span class="score-num" id="scoreNum" data-target="${score}">0</span>
            <span class="score-of">OUT OF 100</span>
          </div>
        </div>
        <div class="grade-wrap">
          <span class="grade-badge">GRADE ${esc(report.grade)}</span>
          <span class="grade-label">${esc(report.gradeLabel)}</span>
        </div>
        <p class="grade-copy">${esc(report.gradeLine)}</p>
      </div>

      <div class="c6-12 score-side">
        <p class="label">Score by area</p>
        <ul class="cats">
          ${cats.map((c) => {
            const pct = Math.max(0, Math.min(100, toNum(c.pct)));
            return `<li>
            <span class="cat-name">${esc(c.name)}</span>
            <span class="cat-score">${toNum(c.score)} / ${toNum(c.max)}</span>
            <span class="cat-bar ${pct < 50 ? 'low' : ''}" aria-hidden="true"><i data-w="${pct}" style="width:0%"></i></span>
          </li>`;
          }).join('')}
        </ul>

        <p class="label">Fix these first</p>
        ${(report.priorityFixes || []).length
          ? `<ol class="fixes">
              ${report.priorityFixes.map((f) => {
                const lost = toNum(f.lost);
                return `<li>
                <div class="fix-head"><strong>${esc(f.label)}</strong><span class="fix-lost">${lost > 0 ? `+${lost} pts available` : 'polish'}</span></div>
                <p class="fix-detail">${esc(f.detail)}</p>
                <p class="fix-how">${esc(f.fix)}</p>
              </li>`;
              }).join('')}
            </ol>`
          : `<p class="muted" style="margin:0">No failed or partial checks on the homepage. Check your key inner pages, or request a Pro Audit for prompt-level citation testing.</p>`}
      </div>
    </div>

    <div class="grid" style="margin-top:56px">
      <div class="c1-6">
        <div class="crawler-block">
          <h3>AI search crawlers</h3>
          <p class="crawler-intro">These crawlers fetch pages for AI answers and citations. Blocking one removes you from that engine's answers. Scored: 3 pts each in robots.txt, 2 pts for passing the edge test.</p>
          <ul class="crawler-list">${crawlerRows(access.search || [])}</ul>
        </div>
      </div>
      <div class="c7-12">
        <div class="crawler-block">
          <h3>Training crawlers</h3>
          <p class="crawler-intro">Not scored. Blocking training is your choice and does not control whether AI search can cite you.</p>
          <ul class="crawler-list">${crawlerRows(access.training || [])}</ul>
        </div>
      </div>
      <div class="c1-12">
        <p class="edge-note"><strong>Edge test.</strong> We fetched your homepage with the real user agents of OAI-SearchBot, Claude-SearchBot, and PerplexityBot. ${esc(edgeText || 'No edge results.')}.</p>
        ${(access.contentSignals || []).length ? `<p class="edge-note"><strong>Content-Signal found in robots.txt:</strong> <span class="mono">${esc(access.contentSignals.join(' | '))}</span></p>` : ''}
        <div class="legend" aria-hidden="true"><span><i></i> allowed</span><span><i class="acc"></i> blocked</span></div>
      </div>
    </div>

    <div class="grid" style="margin-top:56px">
      <div class="c4-12">
        <p class="label">All checks</p>
        <div class="check-groups">${checksHTML(report)}</div>
      </div>
    </div>

    <div class="grid" style="margin-top:64px" id="generators">
      <div class="c1-4">
        <p class="label">Ready-to-paste files</p>
        <h3 class="section-title" style="font-size:clamp(2rem,3.2vw,2.8rem)">Turn the findings into <em>files.</em></h3>
        <p class="muted" style="margin-top:16px;max-width:32ch;font-size:16px">Generated from your live site during this scan. Review and replace placeholder links before you publish.</p>
      </div>
      <div class="c5-12">
        <div class="gen-wrap">${generatorsHTML(report)}</div>
      </div>
    </div>

    <div class="grid" style="margin-top:56px">
      <div class="c1-12">
        <div class="cta-inner" id="get-fix">${ctaHTML(report, shared)}</div>
      </div>
    </div>
  </div>`;

  container.innerHTML = html;
  wireReport(container, report, { shared });
}

function wireReport(root, report, { shared }) {
  const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // Signature motion: score dial sweep + numeral count, once per render.
  const arc = root.querySelector('#scoreArc');
  const num = root.querySelector('#scoreNum');
  const bars = [...root.querySelectorAll('.cat-bar i')];
  const targetScore = Math.max(0, Math.min(100, Math.round(toNum(report.score))));
  const animate = () => {
    if (arc) arc.style.strokeDashoffset = arc.dataset.target;
    for (const b of bars) b.style.width = `${b.dataset.w}%`;
  };
  if (reduce) {
    animate();
    if (num) num.textContent = String(targetScore);
  } else {
    requestAnimationFrame(() => requestAnimationFrame(animate));
    if (num) {
      const start = performance.now();
      const dur = 900;
      const step = (now) => {
        const t = Math.min(1, (now - start) / dur);
        const eased = 1 - Math.pow(1 - t, 3);
        num.textContent = String(Math.round(targetScore * eased));
        if (t < 1) requestAnimationFrame(step);
        else num.textContent = String(targetScore);
      };
      requestAnimationFrame(step);
    }
  }

  // Generators: tabs, copy, download.
  const s = report.snippets || {};
  const notes = {
    llmsTxt: 'Starter file built from your homepage metadata and the pages we discovered. Replace placeholder links (About, Contact) and review before publishing at /llms.txt.',
    robotsTxt: s.robotsNote || 'Merge these groups with your existing robots.txt. Rules for search crawlers come first.',
    schemaJsonLd: 'Paste inside <script type="application/ld+json"> in your <head>. Add your logo URL and sameAs links to your public profiles.',
  };
  const files = { llmsTxt: 'llms.txt', robotsTxt: 'robots-snippet.txt', schemaJsonLd: 'schema.jsonld' };
  const codeEl = root.querySelector('#genCode');
  const noteEl = root.querySelector('#genNote');
  const statusEl = root.querySelector('#copyStatus');
  let current = 'llmsTxt';

  const selectTab = (key) => {
    current = key;
    for (const t of root.querySelectorAll('.tab')) t.setAttribute('aria-selected', String(t.dataset.gen === key));
    if (codeEl) codeEl.textContent = s[key] || '';
    if (noteEl) noteEl.textContent = notes[key] || '';
    if (statusEl) statusEl.textContent = '';
  };
  for (const t of root.querySelectorAll('.tab')) {
    t.addEventListener('click', () => selectTab(t.dataset.gen));
    t.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      const tabs = [...root.querySelectorAll('.tab')];
      const i = tabs.indexOf(t);
      const next = tabs[(i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
      next.focus();
      selectTab(next.dataset.gen);
    });
  }
  selectTab('llmsTxt');

  const copyBtn = root.querySelector('#copyGen');
  if (copyBtn) {
    copyBtn.addEventListener('click', async () => {
      const text = s[current] || '';
      let ok = false;
      try {
        await navigator.clipboard.writeText(text);
        ok = true;
      } catch {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        try { ok = document.execCommand('copy'); } catch { ok = false; }
        ta.remove();
      }
      if (statusEl) statusEl.textContent = ok ? `Copied ${files[current]}` : 'Copy failed — select the text and copy it.';
    });
  }
  const dlBtn = root.querySelector('#downloadGen');
  if (dlBtn) {
    dlBtn.addEventListener('click', () => {
      const blob = new Blob([s[current] || ''], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = files[current];
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
  }

  // Share
  const shareBtn = root.querySelector('#shareReport');
  const shareOut = root.querySelector('#shareOut');
  if (shareBtn && !shared) {
    shareBtn.addEventListener('click', async () => {
      shareBtn.disabled = true;
      shareBtn.textContent = 'Saving…';
      try {
        const res = await fetch('/api/report', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ report }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.id) throw new Error(data?.error?.message || 'Could not create a share link.');
        const link = `${location.origin}/r/?id=${data.id}`;
        let copied = false;
        try { await navigator.clipboard.writeText(link); copied = true; } catch { copied = false; }
        if (shareOut) shareOut.innerHTML = `${copied ? 'Link copied: ' : 'Share link: '}<a href="/r/?id=${encodeURIComponent(data.id)}">${esc(link)}</a>`;
        shareBtn.textContent = 'Link ready';
      } catch (err) {
        if (shareOut) shareOut.textContent = err.message || 'Sharing failed. Try again.';
        shareBtn.disabled = false;
        shareBtn.textContent = 'Share report';
      }
    });
  }
}
