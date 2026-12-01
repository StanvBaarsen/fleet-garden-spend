// OpenRouter usage, read with a read-only management key (spend-worker/ holds it).
// Endpoints (openrouter.ai/docs, read 1 Dec 2026): GET /credits (balance and all-time use),
// GET /keys (each API key's use today, this week, this month), GET /activity (per day and
// model for the last 30 completed UTC days). All three need a management key; a read-only
// one cannot make model calls or change anything. Only names and dollar figures leave here.

const BASE = 'https://openrouter.ai/api/v1';

async function get(path, key, fetchImpl) {
  const response = await fetchImpl(`${BASE}${path}`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw Object.assign(new Error(`OpenRouter ${path} returned ${response.status}`), { upstream: response.status });
  return response.json();
}

export async function fetchOpenRouter({ key, fetch: fetchImpl = globalThis.fetch }) {
  const keys = [];
  for (let offset = 0; offset < 2000; offset += 100) {
    const page = await get(`/keys?offset=${offset}`, key, fetchImpl);
    const rows = Array.isArray(page?.data) ? page.data : [];
    keys.push(...rows);
    if (rows.length < 100) break;
  }
  const [credits, activity] = await Promise.all([get('/credits', key, fetchImpl), get('/activity', key, fetchImpl)]);
  // An account with real spend has keys and activity; none means the key sees the wrong
  // account or workspace, and showing $0 would be wrong rather than empty.
  if (!keys.length && !(Array.isArray(activity?.data) && activity.data.length) && !Number(credits?.data?.total_usage)) {
    throw new Error('The OpenRouter key sees no keys, usage or activity: it is probably for a different account or workspace than the one we spend on');
  }
  return { credits: credits?.data ?? {}, keys, activity: Array.isArray(activity?.data) ? activity.data : [] };
}

// What the probe logs: field names and counts only, never values.
export function shape({ credits, keys, activity }) {
  return { credits: Object.keys(credits), keys: keys.length, keyFields: Object.keys(keys[0] ?? {}), activity: activity.length, activityFields: Object.keys(activity[0] ?? {}),
    activityDates: [...new Set(activity.map(r => r.date))].sort().slice(0, 1).concat([...new Set(activity.map(r => r.date))].sort().slice(-1)) };
}

const money = v => Math.round((Number(v) || 0) * 100) / 100;

export function summarizeOpenRouter({ credits, keys, activity }, now = new Date()) {
  const byModel = new Map(), byDay = new Map(), dayModel = new Map();
  for (const row of activity) {
    const usd = Number(row.usage) || 0;
    if (!row.date || !row.model) continue;
    byModel.set(row.model, (byModel.get(row.model) ?? 0) + usd);
    byDay.set(row.date, (byDay.get(row.date) ?? 0) + usd);
    const k = `${row.date}|${row.model}`;
    dayModel.set(k, (dayModel.get(k) ?? 0) + usd);
  }
  const models = [...byModel].map(([model, usd]) => ({ model, usd: money(usd) })).sort((a, b) => b.usd - a.usd);
  const top = models.slice(0, 6).map(m => m.model);
  const days = [...byDay.keys()].sort().map(date => {
    const byModelToday = Object.fromEntries(top.map(m => [m, money(dayModel.get(`${date}|${m}`))]));
    const other = money(byDay.get(date) - Object.values(byModelToday).reduce((a, b) => a + b, 0));
    return { date, total: money(byDay.get(date)), byModel: byModelToday, other };
  });
  const apiKeys = keys.filter(k => !k.disabled).map(k => ({
    name: String(k.name || k.label || 'unnamed').slice(0, 80),
    today: money(k.usage_daily), week: money(k.usage_weekly), month: money(k.usage_monthly), total: money(k.usage),
    limit: k.limit == null ? null : money(k.limit), lastUsedAt: k.last_used_at ?? null,
  })).filter(k => k.month > 0 || k.today > 0).sort((a, b) => b.month - a.month || b.today - a.today).slice(0, 30);
  return {
    balance: credits.total_credits != null ? money(Number(credits.total_credits) - Number(credits.total_usage)) : null,
    totalPurchased: credits.total_credits != null ? money(credits.total_credits) : null,
    totalUsed: credits.total_usage != null ? money(credits.total_usage) : null,
    today: money(apiKeys.reduce((s, k) => s + k.today, 0)),
    keys: apiKeys, models: models.slice(0, 15), topModels: top, days,
  };
}
