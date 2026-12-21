// lib/config.js — brand constants. Update here only.
export const SITE = {
  name: 'CrawlPass',
  domain: 'crawlpass-eta.vercel.app',
  url: 'https://crawlpass-eta.vercel.app',
  email: 'laks.agents@gmail.com',
  version: '1.0.0',
  tagline: 'Your pass into AI answers.',
  userAgent: 'CrawlPassBot/1.0 (+https://crawlpass-eta.vercel.app/bot) AI-search readiness scanner',
  description:
    'Free AI Search Readiness scan. See whether ChatGPT, Claude, Perplexity, Copilot, and Google AI can crawl, read, and cite your website — and get the exact files to fix it.',
};

export const PRICING = {
  fixPack: { id: 'fix-pack', name: 'Fix Pack', price: 79, turnaround: '2 business days' },
  proAudit: { id: 'pro-audit', name: 'Pro Audit', price: 199, turnaround: '5 business days' },
  agencyPack: { id: 'agency-pack', name: 'Agency 5-Pack', price: 299, turnaround: '5 business days' },
  monitor: { id: 'monitor', name: 'Monitor', price: 19, cadence: 'monthly' },
};
