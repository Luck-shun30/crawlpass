// public/r/page.js — loads a shared report by id and renders it.
import { renderReport } from '/report-view.js';

const $ = (s) => document.querySelector(s);

async function boot() {
  const loading = $('#sharedLoading');
  const errorBox = $('#sharedError');
  const section = $('#report');
  const id = new URLSearchParams(location.search).get('id') || '';
  if (!/^[a-f0-9]{10}$/.test(id)) {
    loading.hidden = true;
    errorBox.hidden = false;
    $('#sharedErrorMsg').textContent = 'This report link is missing its id. Run a fresh scan on the home page.';
    return;
  }
  try {
    const res = await fetch(`/api/report?id=${encodeURIComponent(id)}`, { headers: { accept: 'application/json' } });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || !data.report) {
      throw new Error(data?.error?.message || 'This report link is invalid or has expired.');
    }
    document.title = `${(new URL(data.report.url)).hostname.replace(/^www\./, '')} — AI Search Readiness report — CrawlPass`;
    loading.hidden = true;
    section.hidden = false;
    renderReport(section, data.report, { shared: true });
  } catch (err) {
    loading.hidden = true;
    errorBox.hidden = false;
    $('#sharedErrorMsg').textContent = err.message || 'Could not load this report.';
  }
}

boot();
