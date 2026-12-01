// Card spend on AI vendors, read from Revolut Business expenses (an expenses:read key).
// Only charges from the tracked vendors below leave this module, without who paid; every
// other card expense (travel, food, office) is dropped before anything is cached or served.

const REVOLUT = 'https://b2b.revolut.com/api/1.0';
const FX = 'https://api.frankfurter.dev/v1/latest?base=GBP&symbols=USD,EUR';
const MINUTE = 60000;
const PAGE = 500;

// Order matters: the first match wins. No compute category: compute is bought on contracts
// and invoices, not cards, so a card-only figure would mislead.
export const categories = [
  { id: 'openrouter', name: 'OpenRouter', note: 'Experiments: judges, rollouts, helpers', match: /openrouter/i },
  { id: 'openai', name: 'OpenAI', note: 'API and ChatGPT', match: /openai|chatgpt/i },
  { id: 'anthropic', name: 'Anthropic', note: 'Claude API and Claude Code', match: /anthropic|claude/i },
  { id: 'cursor', name: 'Cursor', note: 'Coding agent', match: /cursor/i },
];
export const categorize = merchant => categories.find(c => c.match.test(merchant ?? ''))?.id ?? null;

const startOfMonth = (date, offset = 0) => new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + offset, 1));

// Revolut returns newest first; walk back with `to` until the window is covered.
export async function fetchExpenses({ key, from, to, fetch = globalThis.fetch }) {
  const seen = new Map();
  let cursor = to.toISOString();
  for (let page = 0; page < 40; page++) {
    const url = `${REVOLUT}/expenses?${new URLSearchParams({ from: from.toISOString(), to: cursor, count: String(PAGE) })}`;
    const response = await fetch(url, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw Object.assign(new Error(`Revolut returned ${response.status}`), { upstream: response.status });
    const rows = await response.json();
    if (!Array.isArray(rows)) throw new Error('Revolut returned an unexpected response');
    for (const row of rows) seen.set(row.id, row);
    if (rows.length < PAGE) return [...seen.values()];
    const oldest = rows.reduce((min, r) => r.expense_date < min ? r.expense_date : min, rows[0].expense_date);
    if (oldest >= cursor) throw new Error('Revolut pagination did not advance');
    cursor = oldest;
  }
  throw new Error('Too many expense pages');
}

export async function fetchRates({ fetch = globalThis.fetch } = {}) {
  const response = await fetch(FX, { signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(`Exchange rates returned ${response.status}`);
  const body = await response.json();
  const gbp = body?.rates?.USD, eur = gbp / body?.rates?.EUR;
  if (!(gbp > 0) || !(eur > 0)) throw new Error('Exchange rates missing');
  return { date: body.date, toUsd: { USD: 1, GBP: gbp, EUR: eur } };
}

// Pure: raw expenses + rates -> what the page shows.
// `from` sets how far back the daily and monthly history goes (default: the start of last month).
export function summarize(expenses, rates, now = new Date(), budgets = {}, from = null) {
  const thisMonth = startOfMonth(now), lastMonth = startOfMonth(now, -1);
  const historyFrom = from && from < lastMonth ? startOfMonth(from) : lastMonth;
  const charges = [], unconverted = new Set();
  for (const e of expenses) {
    if (e.transaction_type !== 'card_payment' || e.state === 'reverted') continue;
    const category = categorize(e.merchant);
    if (!category) continue;
    const { amount, currency } = e.spent_amount ?? {};
    const rate = rates.toUsd[currency];
    if (typeof amount !== 'number' || !rate) { unconverted.add(currency ?? 'unknown'); continue; }
    charges.push({ id: e.id, at: e.expense_date, category, vendor: e.merchant, amount, currency, usd: Math.round(amount * rate * 100) / 100 });
  }
  if (unconverted.size) throw new Error(`No exchange rate for ${[...unconverted].join(', ')}`);
  charges.sort((a, b) => b.at.localeCompare(a.at));

  const day = d => d.slice(0, 10);
  const daysInMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
  const elapsedDays = (now - thisMonth) / (24 * 60 * MINUTE);
  const lastMonthSamePoint = new Date(lastMonth.getTime() + (now - thisMonth));
  const sum = list => Math.round(list.reduce((s, c) => s + c.usd, 0) * 100) / 100;

  const month = categories.map(cat => {
    const mine = charges.filter(c => c.category === cat.id);
    const current = mine.filter(c => Date.parse(c.at) >= thisMonth.getTime());
    const previous = mine.filter(c => Date.parse(c.at) >= lastMonth.getTime() && Date.parse(c.at) < thisMonth.getTime());
    const total = sum(current);
    return {
      id: cat.id, name: cat.name, note: cat.note, total,
      // Straight-line run rate; meaningless in the first day, so held back until then.
      projected: elapsedDays >= 1 ? Math.round(total / elapsedDays * daysInMonth) : null,
      lastMonthToDate: sum(previous.filter(c => Date.parse(c.at) < lastMonthSamePoint.getTime())),
      lastMonthTotal: sum(previous),
      last24h: sum(mine.filter(c => Date.parse(c.at) > now.getTime() - 24 * 60 * MINUTE)),
      budget: Number.isFinite(budgets[cat.id]) ? budgets[cat.id] : null,
    };
  });

  const days = [];
  for (let d = new Date(historyFrom); d <= now; d = new Date(d.getTime() + 24 * 60 * MINUTE)) {
    const key = d.toISOString().slice(0, 10);
    const today = charges.filter(c => day(c.at) === key);
    days.push({ date: key, byCategory: Object.fromEntries(categories.map(cat => [cat.id, sum(today.filter(c => c.category === cat.id))])) });
  }

  const months = [];
  for (let m = new Date(historyFrom); m <= now; m = startOfMonth(m, 1)) {
    const end = startOfMonth(m, 1).getTime();
    const inMonth = charges.filter(c => Date.parse(c.at) >= m.getTime() && Date.parse(c.at) < end);
    months.push({ month: m.toISOString().slice(0, 7), byCategory: Object.fromEntries(categories.map(cat => [cat.id, sum(inMonth.filter(c => c.category === cat.id))])), partial: end > now.getTime() });
  }

  const weeks = [];
  const monday = d => { const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())); x.setUTCDate(x.getUTCDate() - (x.getUTCDay() + 6) % 7); return x; };
  for (let w = monday(historyFrom); w <= now; w = new Date(w.getTime() + 7 * 24 * 60 * MINUTE)) {
    const end = w.getTime() + 7 * 24 * 60 * MINUTE;
    const inWeek = charges.filter(c => Date.parse(c.at) >= Math.max(w.getTime(), historyFrom.getTime()) && Date.parse(c.at) < end);
    weeks.push({ start: w.toISOString().slice(0, 10), byCategory: Object.fromEntries(categories.map(cat => [cat.id, sum(inWeek.filter(c => c.category === cat.id))])), partial: end > now.getTime() || w < historyFrom });
  }

  return {
    currency: 'USD', rates: { date: rates.date, GBP: rates.toUsd.GBP, EUR: rates.toUsd.EUR },
    month: { start: thisMonth.toISOString(), days: daysInMonth, elapsedDays: Math.round(elapsedDays * 10) / 10 },
    categories: month, days, months, weeks,
    recent: charges.slice(0, 40).map(({ id, ...c }) => c),
    // Every AI charge since the start of the history, for the page's drill-down.
    charges: charges.filter(c => Date.parse(c.at) >= historyFrom.getTime()).slice(0, 3000).map(({ id, ...c }) => c),
  };
}

export function createSpend({ key, budgets = {}, fetch = globalThis.fetch, interval = 10 * MINUTE }) {
  let state = { status: 'loading', updatedAt: null, error: null, data: null };
  let timer;
  async function refresh() {
    try {
      const now = new Date();
      const [expenses, rates] = await Promise.all([fetchExpenses({ key, from: startOfMonth(now, -1), to: now, fetch }), fetchRates({ fetch })]);
      state = { status: 'ok', updatedAt: now.toISOString(), error: null, data: summarize(expenses, rates, now, budgets) };
    } catch (error) {
      // Keep the last good figures visible, but say plainly that they are not current.
      state = { ...state, status: 'error', error: error.upstream === 403 || error.upstream === 401 ? 'Revolut refused the API key' : error.message };
      console.error('Spend refresh failed:', state.error);
    }
  }
  return {
    start() { void refresh(); timer = setInterval(refresh, interval); timer.unref?.(); },
    stop() { clearInterval(timer); },
    refresh,
    snapshot: () => state,
  };
}

