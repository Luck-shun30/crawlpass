// public/app.js — home page: scanner, chips, request form.
import { renderReport } from './report-view.js';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const reduceMotion = () => window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const VALID_PLANS = ['fix-pack', 'pro-audit', 'agency-pack', 'monitor'];
const PLAN_COPY = {
  'fix-pack': {
    title: 'Request the Fix Pack',
    intro: 'Done for you in 2 business days for $79. Tell us where to reply — we answer within one business day with next steps and an invoice link. No payment is taken on this site.',
  },
  'pro-audit': {
    title: 'Request the Pro Audit',
    intro: 'Fix Pack plus prompt testing across five AI engines, a competitor comparison, and a walkthrough. $199, delivered in 5 business days. We reply within one business day.',
  },
  'agency-pack': {
    title: 'Request the Agency 5-Pack',
    intro: 'Five Fix Packs for client sites with white-labeled summaries. $299, delivered in 5 business days. Tell us which sites to start with.',
  },
  monitor: {
    title: 'Join the Monitor list',
    intro: 'Monitor ($19/mo) sends weekly re-scans and alerts when a crawler block, schema break, or missing file appears. Billing is not open yet — leave your email and we will tell you when it is.',
  },
};

const state = { loading: false, report: null };

function hostOf(u) {
  try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return String(u || ''); }
}

function hideError() {
  $('#scanError')?.classList.remove('active');
}

function showError(title, message, actions = []) {
  const box = $('#scanError');
  if (!box) return;
  $('#errTitle').textContent = title;
  $('#errMsg').textContent = message;
  const wrap = $('#errActions');
  wrap.textContent = '';
  for (const a of actions) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = a.plan ? 'btn btn-small btn-primary' : 'btn btn-small';
    b.textContent = a.label;
    if (a.plan) b.addEventListener('click', () => openLead(a.plan));
    else if (a.run) b.addEventListener('click', () => runScan(a.run));
    wrap.appendChild(b);
  }
  box.classList.add('active');
}

const STATUS_STEPS = [
  'Fetching your homepage…',
  'Reading robots.txt and llms.txt…',
  'Testing AI crawler user agents at the edge…',
  'Checking schema, sitemap, and raw HTML…',
  'Scoring 30 checks…',
];

async function runScan(input, { push = true } = {}) {
  const raw = String(input || '').trim();
  if (!raw) {
    showError('Add a website address', 'Type a domain like yourdomain.com, then run the scan.');
    $('#urlInput')?.focus();
    return;
  }
  if (state.loading) return;
  state.loading = true;

  const btn = $('#scanBtn');
  const inputEl = $('#urlInput');
  const status = $('#scanStatus');
  const statusText = $('#scanStatusText');
  btn.disabled = true;
  btn.textContent = 'Scanning…';
  hideError();
  status.classList.add('active');
  statusText.textContent = STATUS_STEPS[0];
  let step = 0;
  const timer = window.setInterval(() => {
    step = Math.min(STATUS_STEPS.length - 1, step + 1);
    statusText.textContent = STATUS_STEPS[step];
  }, 850);

  try {
    const res = await fetch(`/api/scan?url=${encodeURIComponent(raw)}`, { headers: { accept: 'application/json' } });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || data.error) {
      const err = new Error(data?.error?.message || 'The scan failed. Try again in a moment.');
      err.code = data?.error?.code || '';
      throw err;
    }
    state.report = data;
    const section = $('#report');
    section.hidden = false;
    renderReport(section, data, { shared: false });
    if (inputEl) inputEl.value = hostOf(data.url);
    if (push) {
      try {
        const u = new URL(location.href);
        u.searchParams.set('url', data.url || raw);
        u.hash = '';
        history.replaceState(null, '', u);
      } catch { /* ignore */ }
    }
    section.scrollIntoView({ behavior: reduceMotion() ? 'auto' : 'smooth', block: 'start' });
  } catch (err) {
    const actions = [];
    if (err.code === 'SITE_BLOCKED') {
      actions.push({ label: 'Request a manual Fix Pack — $79', plan: 'fix-pack' });
    }
    actions.push({ label: 'Try stripe.com', run: 'stripe.com' });
    showError('Scan failed', err.message || 'The scan failed. Try again in a moment.', actions);
  } finally {
    window.clearInterval(timer);
    status.classList.remove('active');
    btn.disabled = false;
    btn.textContent = 'Run the scan';
    state.loading = false;
  }
}

// ---------- Lead dialog ----------
const dialog = () => $('#leadDialog');

function openLead(plan, site) {
  const dlg = dialog();
  if (!dlg) return;
  const chosen = VALID_PLANS.includes(plan) ? plan : 'fix-pack';
  const copy = PLAN_COPY[chosen];
  $('#leadTitle').textContent = copy.title;
  $('#leadIntro').textContent = copy.intro;
  $('#leadPlan').value = chosen;
  const siteValue = site || state.report?.url || ($('#urlInput')?.value ? `https://${$('#urlInput').value.replace(/^https?:\/\//, '')}` : '');
  if (siteValue && !$('#leadSite').value) $('#leadSite').value = siteValue.replace(/^https?:\/\//, '').replace(/\/$/, '');
  $('#leadForm').hidden = false;
  $('#leadMain').hidden = false;
  $('#leadSuccess').hidden = true;
  $('#leadError').textContent = '';
  if (typeof dlg.showModal === 'function') {
    if (!dlg.open) dlg.showModal();
  } else {
    dlg.setAttribute('open', '');
  }
  window.setTimeout(() => $('#leadEmail')?.focus(), 40);
}

function closeLead() {
  const dlg = dialog();
  if (!dlg) return;
  if (typeof dlg.close === 'function' && dlg.open) dlg.close();
  else dlg.removeAttribute('open');
}

function wireLeadDialog() {
  const dlg = dialog();
  if (!dlg) return;
  $('#leadClose')?.addEventListener('click', closeLead);
  $('#leadDone')?.addEventListener('click', closeLead);
  dlg.addEventListener('click', (e) => { if (e.target === dlg) closeLead(); });
  $('#leadPlan')?.addEventListener('change', (e) => {
    const copy = PLAN_COPY[e.target.value];
    if (copy) {
      $('#leadTitle').textContent = copy.title;
      $('#leadIntro').textContent = copy.intro;
    }
  });

  $('#leadForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('#leadError');
    const email = $('#leadEmail').value.trim();
    const site = $('#leadSite').value.trim();
    const plan = $('#leadPlan').value;
    const note = $('#leadNote').value.trim();
    const company = $('#leadCompany').value;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      errEl.textContent = 'Enter a valid email address so we can reply.';
      $('#leadEmail').focus();
      return;
    }
    const submit = $('#leadSubmit');
    submit.disabled = true;
    submit.textContent = 'Sending…';
    errEl.textContent = '';
    try {
      const res = await fetch('/api/lead', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, site, plan, note, company }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data?.error?.message || 'Could not send the request. Try again, or email us directly.');
      $('#leadSuccessEmail').textContent = email;
      $('#leadMain').hidden = true;
      $('#leadSuccess').hidden = false;
      $('#leadForm').reset();
    } catch (err) {
      errEl.textContent = err.message || 'Could not send the request.';
    } finally {
      submit.disabled = false;
      submit.textContent = 'Send request';
    }
  });
}

function wireStatic() {
  $('#scanForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    runScan($('#urlInput').value);
  });
  for (const chip of $$('.chip')) {
    chip.addEventListener('click', () => {
      const url = chip.dataset.try;
      if ($('#urlInput')) $('#urlInput').value = url;
      runScan(url);
    });
  }
  // Any button that opens the request form (pricing rows, report CTA).
  document.addEventListener('click', (e) => {
    const btn = e.target.closest?.('[data-open-lead]');
    if (btn) openLead(btn.dataset.openLead);
  });
}

function boot() {
  wireStatic();
  wireLeadDialog();
  const params = new URLSearchParams(location.search);
  const plan = params.get('plan');
  const site = params.get('site');
  const siteClean = site ? site.replace(/^https?:\/\//, '').replace(/\/$/, '') : '';
  const checkout = params.get('checkout');
  if (checkout === 'soon' || checkout === 'unavailable') {
    // Online checkout is not open yet (or the payment provider was unreachable).
    // Explain it in the pricing section and fall back to the request form.
    const note = $('#checkoutNote');
    if (note) {
      note.textContent = 'Online checkout is opening shortly. Send a request and we will reply within one business day with a secure payment link. Nothing has been charged.';
      note.hidden = false;
    }
    if (plan && VALID_PLANS.includes(plan)) openLead(plan, siteClean || undefined);
    try {
      const u = new URL(location.href);
      u.searchParams.delete('checkout');
      u.searchParams.delete('plan');
      u.searchParams.delete('site');
      history.replaceState(null, '', `${u.pathname}${u.search}#pricing`);
    } catch { /* ignore */ }
  } else if (plan && VALID_PLANS.includes(plan)) {
    if (siteClean && $('#leadSite')) $('#leadSite').value = siteClean;
    openLead(plan, siteClean || undefined);
  }
  const url = params.get('url');
  if (url) {
    if ($('#urlInput')) $('#urlInput').value = url.replace(/^https?:\/\//, '').replace(/\/$/, '');
    runScan(url, { push: false });
  }
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
else boot();
