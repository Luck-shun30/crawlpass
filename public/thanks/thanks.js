// public/thanks/thanks.js — post-checkout page. Status comes from the server only.
const $ = (s) => document.querySelector(s);
const REF_RE = /^[a-f0-9]{10}$/;

const state = { ref: '', order: null, timer: null, attempts: 0, stopped: false };

function stopPolling() {
  state.stopped = true;
  if (state.timer) {
    window.clearInterval(state.timer);
    state.timer = null;
  }
}

function money(cents, currency) {
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: currency || 'USD' }).format((Number(cents) || 0) / 100);
  } catch {
    return `$${((Number(cents) || 0) / 100).toFixed(2)}`;
  }
}

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function row(label, value) {
  const r = el('div', 'thanks-row');
  r.append(el('span', '', label), el('span', '', value));
  return r;
}

function resolveRef() {
  const params = new URLSearchParams(location.search);
  const direct = (params.get('ref') || '').trim().toLowerCase();
  if (REF_RE.test(direct)) return direct;
  // RevenueCat appends ?app_user_id=cp_<ref> on the custom success redirect.
  for (const key of ['app_user_id', 'original_app_user_id']) {
    const v = (params.get(key) || '').trim().toLowerCase();
    const m = /^cp_([a-f0-9]{10})$/.exec(v);
    if (m) return m[1];
  }
  const m = /cp_([a-f0-9]{10})/.exec(params.get('app_user_id') || '');
  return m ? m[1] : '';
}

function showUnknown() {
  const panel = $('#statusPanel');
  panel.textContent = '';
  panel.append(
    el('span', 'thanks-badge', 'Order not found'),
    el('h2', '', 'We could not match this page to an order.'),
    el('p', '', 'If you completed a payment, email laks.agents@gmail.com from the address you used at checkout and include your receipt or order reference. We will find the payment and reply within one business day.'),
  );
}

function showRefunded(order) {
  const panel = $('#statusPanel');
  panel.textContent = '';
  panel.append(
    el('span', 'thanks-badge', 'Refunded'),
    el('h2', '', 'This order was refunded.'),
    el('p', '', 'The payment for this order has been refunded. If you did not request a refund, email laks.agents@gmail.com and we will look into it.'),
    row('Order', order.ref),
    row('Product', order.product),
    row('Amount', money(order.amountCents, order.currency)),
  );
}

function showPaid(order) {
  const panel = $('#statusPanel');
  panel.textContent = '';
  panel.append(el('span', 'thanks-badge ok', 'Payment confirmed'));
  if (order.isTest) panel.append(el('span', 'thanks-badge test', 'Test mode — no real charge'));
  panel.append(el('h2', '', 'Your order is confirmed.'));
  const next = el('div');
  next.append(
    row('Order', order.ref),
    row('Product', order.product),
    row('Amount paid', money(order.amountCents, order.currency)),
    row('Fulfillment', order.fulfillment === 'delivered' ? 'Delivered' : order.fulfillment === 'in_progress' ? 'In progress' : 'Starts within one business day'),
  );
  panel.append(next);
  const list = el('ul', 'thanks-list');
  const steps = [
    'Send us the website address and reply email below if you have not already.',
    'We confirm the scope and start the audit. Fix Packs are delivered within 2 business days; Pro Audit and Agency 5-Pack within 5 business days.',
    'You receive the documents and editable files by email, plus one re-scan after you deploy.',
  ];
  for (const s of steps) list.append(el('li', '', s));
  panel.append(list);
  const intake = $('#intakePanel');
  const form = $('#intakeForm');
  if (order.siteProvided) {
    intake.hidden = true;
  } else {
    intake.hidden = false;
    if (!form.dataset.wired) wireIntake(form, order);
  }
}

function showPending(order, final = false) {
  const panel = $('#statusPanel');
  panel.textContent = '';
  if (order.isTest) panel.append(el('span', 'thanks-badge test', 'Test mode — no real charge'));
  if (order.refundedAt) return showRefunded(order);
  if (final) {
    panel.append(
      el('h2', '', 'We have not received a payment confirmation yet.'),
      el('p', '', 'If you completed checkout, confirmation can take a few minutes. This page has stopped checking for now; reload it later, or email us and we will check manually.'),
      el('p', '', 'If you closed checkout without paying, you have not been charged.'),
      row('Order', order.ref),
      row('Product', order.product),
      row('Amount', money(order.amountCents, order.currency)),
    );
    $('#intakePanel').hidden = true;
    return;
  }
  panel.append(
    el('h2', '', 'Waiting for payment confirmation…'),
    el('p', '', 'Payments are confirmed by the payment provider, not by your browser. This page refreshes the status automatically every few seconds.'),
    row('Order', order.ref),
    row('Product', order.product),
    row('Amount', money(order.amountCents, order.currency)),
  );
}

async function fetchOrder() {
  const res = await fetch(`/api/order?ref=${encodeURIComponent(state.ref)}`, {
    headers: { accept: 'application/json' },
    cache: 'no-store',
  });
  const data = await res.json().catch(() => null);
  if (res.status === 404) return { missing: true };
  if (!res.ok || !data?.ok) throw new Error(data?.error?.message || 'Could not check the order.');
  return data.order;
}

async function refresh() {
  if (state.stopped) return;
  let order;
  try {
    order = await fetchOrder();
  } catch {
    if (state.attempts === 0) $('#statusText').textContent = 'Could not reach the order service. Retrying…';
    return;
  }
  if (order?.missing) {
    stopPolling();
    showUnknown();
    return;
  }
  state.order = order;
  state.attempts += 1;
  if (order.paid) {
    stopPolling();
    showPaid(order);
    return;
  }
  const final = state.attempts >= 40; // ~2 minutes at 3s intervals
  showPending(order, final);
  if (final) stopPolling();
}

function wireIntake(form, order) {
  form.dataset.wired = '1';
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('#intakeError');
    const email = $('#intakeEmail').value.trim();
    const site = $('#intakeSite').value.trim();
    const note = $('#intakeNote').value.trim();
    const company = $('#intakeCompany').value;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      errEl.textContent = 'Enter a valid email address so we can reply.';
      $('#intakeEmail').focus();
      return;
    }
    const submit = $('#intakeSubmit');
    submit.disabled = true;
    submit.textContent = 'Sending…';
    errEl.textContent = '';
    try {
      const res = await fetch('/api/order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ref: state.ref, email, site, note, company }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data?.error?.message || 'Could not save your details. Please email us instead.');
      const panel = $('#intakePanel');
      panel.textContent = '';
      panel.append(
        el('h2', '', 'Details received.'),
        el('p', '', `Thank you. We will reply to ${email} within one business day.`),
        el('p', 'thanks-note', 'If anything changes, reply to our email or write to laks.agents@gmail.com.'),
      );
    } catch (err) {
      errEl.textContent = err.message || 'Could not save your details.';
    } finally {
      submit.disabled = false;
      submit.textContent = 'Send details';
    }
  });
}

function boot() {
  state.ref = resolveRef();
  if (!state.ref) {
    showUnknown();
    return;
  }
  refresh();
  state.timer = window.setInterval(refresh, 3000);
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
else boot();
