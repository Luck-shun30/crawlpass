// lib/supabase.js — minimal Supabase REST helper (no SDK, uses anon key + RLS).
// Reads SUPABASE_URL and SUPABASE_ANON_KEY from the environment.

export function supabaseConfigured() {
  return Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_ANON_KEY);
}

function baseHeaders() {
  const key = process.env.SUPABASE_ANON_KEY;
  return {
    apikey: key,
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
  };
}

export async function insertRow(table, row) {
  if (!supabaseConfigured()) return false;
  const url = `${process.env.SUPABASE_URL.replace(/\/$/, '')}/rest/v1/${table}`;
  const res = await fetch(url, {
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
  const url = `${process.env.SUPABASE_URL.replace(/\/$/, '')}/rest/v1/${table}?${query}`;
  const res = await fetch(url, { headers: baseHeaders() });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Supabase select from ${table} failed: HTTP ${res.status} ${text.slice(0, 200)}`);
  }
  return res.json();
}
