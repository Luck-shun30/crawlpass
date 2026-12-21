// lib/supabase.js — minimal Supabase REST helpers (no SDK).
// - Anon helpers (used by public scan/lead/report endpoints) rely on RLS.
// - Service helpers (orders/payment events) read SUPABASE_SERVICE_KEY; server only.
// Never log or return the keys.

export function supabaseConfigured() {
  return Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_ANON_KEY);
}

export function supabaseServiceConfigured() {
  return Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_KEY);
}

function baseHeaders() {
  const key = process.env.SUPABASE_ANON_KEY;
  return {
    apikey: key,
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
  };
}

function serviceHeaders(extra = {}) {
  const key = process.env.SUPABASE_SERVICE_KEY;
  return {
    apikey: key,
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
    ...extra,
  };
}

function restUrl(table, query = '') {
  const base = process.env.SUPABASE_URL.replace(/\/$/, '');
  return `${base}/rest/v1/${table}${query ? `?${query}` : ''}`;
}

async function serviceRequest(method, url, { body, headers } = {}) {
  if (!supabaseServiceConfigured()) throw new Error('Supabase service role is not configured');
  const res = await fetch(url, {
    method,
    headers: serviceHeaders(headers),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text().catch(() => '');
  if (!res.ok) {
    const err = new Error(`Supabase ${method} failed: HTTP ${res.status} ${text.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  if (!text) return null;
  try { return JSON.parse(text); } catch { return null; }
}

export async function insertRow(table, row) {
  if (!supabaseConfigured()) return false;
  const res = await fetch(restUrl(table), {
    method: 'POST',
    headers: { ...baseHeaders(), Prefer: 'return=minimal' },
    body: JSON.stringify(row),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Supabase insert into ${table} failed: HTTP ${res.status} ${text.slice(0, 200)}`);
  }
  return true;
}

export async function selectRows(table, query) {
  if (!supabaseConfigured()) return [];
  const res = await fetch(restUrl(table, query), { headers: baseHeaders() });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Supabase select from ${table} failed: HTTP ${res.status} ${text.slice(0, 200)}`);
  }
  return res.json();
}

// ---------- Service-role helpers (orders, payment events) ----------

export async function insertService(table, row, { onConflict, ignoreDuplicates = false, select = true, prefer } = {}) {
  const q = onConflict ? `on_conflict=${encodeURIComponent(onConflict)}` : '';
  const parts = [];
  if (ignoreDuplicates) parts.push('resolution=ignore-duplicates');
  else if (onConflict) parts.push('resolution=merge-duplicates');
  parts.push(`return=${select ? 'representation' : 'minimal'}`);
  const headers = { Prefer: prefer || parts.join(',') };
  return serviceRequest('POST', restUrl(table, q), { body: row, headers });
}

export async function selectService(table, query) {
  const rows = await serviceRequest('GET', restUrl(table, query));
  return Array.isArray(rows) ? rows : [];
}

export async function patchService(table, query, patch, { select = true, prefer } = {}) {
  const headers = { Prefer: prefer || `return=${select ? 'representation' : 'minimal'}` };
  return serviceRequest('PATCH', restUrl(table, query), { body: patch, headers });
}
