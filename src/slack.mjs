// The AI spend bot: answers questions in Slack when tagged in #ai-spend or messaged directly.
// Slack sends events to POST /slack/events; every request must carry a valid Slack signature
// (SLACK_SIGNING_SECRET), anything else gets a 401. Only members of the #ai-spend channel
// (SLACK_CHANNEL_ID) get answers, and only in that channel or in a DM, because the answers
// carry the company's AI spend. OpenAI's gpt-6.2-sol (OPENAI_API_KEY) answers from the latest summary in R2.
import { SETTINGS, loadSettings, setSetting } from './settings.mjs';
import { CHART_TOOL, chartSvg } from './chart.mjs';

const SLACK = 'https://slack.com/api';

async function loadOrHistory(env) {
  const [days, hourly] = await Promise.all(['openrouter/days.json', 'openrouter/hourly.json']
    .map(k => env.SPEND_BUCKET.get(k).then(o => o?.json()).catch(() => null)));
  return days || hourly ? { ...(days ?? {}), hourly } : null;
}
const enc = new TextEncoder();

export async function verifySlack(request, body, secret, now = Date.now()) {
  const ts = request.headers.get('x-slack-request-timestamp');
  const sig = request.headers.get('x-slack-signature') ?? '';
  if (!secret || !ts || Math.abs(now / 1000 - Number(ts)) > 300) return false;
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(`v0:${ts}:${body}`)));
  const want = `v0=${[...mac].map(b => b.toString(16).padStart(2, '0')).join('')}`;
  if (want.length !== sig.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ sig.charCodeAt(i);
  return diff === 0;
}

async function slack(env, method, params, fetchImpl = fetch) {
  const response = await fetchImpl(`${SLACK}/${method}`, {
    method: 'POST',
    // Form-encoded: Slack's read methods (conversations.members, .replies) ignore JSON bodies.
    headers: { authorization: `Bearer ${env.SLACK_BOT_TOKEN}`, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)])),
  });
  const json = await response.json();
  if (!json.ok) throw new Error(`Slack ${method}: ${json.error}`);
  return json;
}

async function channelMembers(env, fetchImpl) {
  const ids = [];
  let cursor;
  do {
    const page = await slack(env, 'conversations.members', { channel: env.SLACK_CHANNEL_ID, limit: 200, ...(cursor ? { cursor } : {}) }, fetchImpl);
    ids.push(...page.members);
    cursor = page.response_metadata?.next_cursor;
  } while (cursor);
  return new Set(ids);
}

// What Claude sees: the latest summary, trimmed to what questions need.
// The current week (from Monday) and month so far, with how much of each has passed to the
// hour, and a straight-line projection to the full period. Worked out here so the model never
// has to count days itself (it once counted 3 days on a Thursday and treated today as complete).
export function partialPeriods(latest, orDays, now = new Date()) {
  const DAY = 86400000, t = now.getTime();
  const iso = ms => new Date(ms).toISOString().slice(0, 10);
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const weekStart = today - ((now.getUTCDay() + 6) % 7) * DAY;
  const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  const monthDays = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1) - DAY).getUTCDate();
  const cardDays = latest?.data?.days ?? [];
  const sum = (days, from, pick) => days.filter(x => String(x.date).slice(0, 10) >= iso(from) && String(x.date).slice(0, 10) <= iso(today)).reduce((a, x) => a + pick(x), 0);
  const period = (from, length) => {
    const elapsed = (t - from) / DAY;
    const card = sum(cardDays, from, x => Object.values(x.byCategory ?? {}).reduce((a, b) => a + b, 0));
    const byVendor = Object.fromEntries((latest?.data?.categories ?? []).map(c => [c.name, sum(cardDays, from, x => x.byCategory?.[c.id] ?? 0)]));
    const or = sum(orDays ?? [], from, x => x.total ?? 0);
    const scale = length / elapsed, r = v => Math.round(v);
    return {
      start: iso(from), lengthDays: length, elapsedDays: Math.round(elapsed * 100) / 100,
      cardRealisedUsd: r(card), cardProjectedUsd: r(card * scale),
      cardByVendor: Object.fromEntries(Object.entries(byVendor).map(([k, v]) => [k, { realisedUsd: r(v), projectedUsd: r(v * scale) }])),
      openrouterUsageRealisedUsd: orDays ? r(or) : null, openrouterUsageProjectedUsd: orDays ? r(or * scale) : null,
    };
  };
  return { now: now.toISOString(), thisWeek: period(weekStart, 7), thisMonth: period(monthStart, monthDays) };
}

// Usage per hour from the Worker's own snapshots (openrouter/hourly.json): one row per stretch
// between two snapshots, normally one UTC hour. The last row is the hour in progress (partial).
// A row longer than 70 minutes means runs were missed; it is not split, but marked.
export function hourlyUsage(store, now = new Date(), hours = 168) {
  const snaps = [...(store?.snapshots ?? [])];
  if (store?.latest && (!snaps.length || store.latest.t > snaps.at(-1).t)) snaps.push(store.latest);
  const from = now.getTime() - hours * 3600000, r = v => Math.round(v * 100) / 100;
  const rows = [];
  for (let i = 0; i + 1 < snaps.length; i++) {
    const a = snaps[i], b = snaps[i + 1];
    if (b.t < from) continue;
    const minutes = Math.round((b.t - a.t) / 60000);
    const byKey = Object.entries(b.keys ?? {}).map(([k, v]) => [k, r(v - (a.keys?.[k] ?? v))]).filter(([, v]) => v > 0.5)
      .sort((x, y) => y[1] - x[1]).slice(0, 5);
    rows.push({ hourUtc: new Date(a.t).toISOString().slice(0, 13) + ':00Z', usd: r(b.used - a.used), minutesCovered: minutes,
      ...(i + 2 === snaps.length && b === store.latest && minutes < 60 ? { partial: true } : {}),
      ...(minutes > 70 ? { gap: true } : {}), topKeys: Object.fromEntries(byKey) });
  }
  return { recordedSince: snaps[0] ? new Date(snaps[0].t).toISOString() : null, hours: rows };
}

export function context(latest, orHistory = null, now = new Date()) {
  const d = latest?.data, or = latest?.openrouter?.data;
  const orDays = orHistory?.days?.length ? orHistory.days : or?.days;
  return JSON.stringify({
    updatedAt: latest?.updatedAt, revolutStatus: latest?.status, revolutError: latest?.error,
    partialPeriods: partialPeriods(latest, orDays, now),
    cardSpend: d && {
      currency: 'USD (converted at the rates given)', rates: d.rates, month: d.month,
      byVendorThisMonth: d.categories, months: d.months, weeks: d.weeks, days: d.days,
      charges: d.charges,
    },
    openrouterUsage: or ? { ...or, days: orHistory?.days?.length ? orHistory.days : or.days } : null,
    openrouterHourly: orHistory?.hourly ? hourlyUsage(orHistory.hourly, now) : null, openrouterStatus: latest?.openrouter?.status ?? 'off', openrouterError: latest?.openrouter?.error ?? null,
  });
}

const SYSTEM = `You are the AI spend bot in Cursive's Slack. Cursive is a post-training AI lab. You answer questions about the company's AI spend from the data below, which a Cloudflare Worker refreshes every 10 minutes.

The data has two independent sources:
- cardSpend: card charges from Revolut Business to AI vendors (OpenRouter, OpenAI, Anthropic, Cursor), converted to USD. OpenRouter card charges are credit top-ups, not usage. Each one costs more than the credit it buys: OpenRouter adds a 5.5% fee and then 20% UK VAT, so a charge is credit × 1.055 × 1.2 (about 1.266×). A $6,330 charge buys $5,000 of credit ($275 fee, $1,055 VAT); a £4,846 one is also $5,000 of credit. To compare top-ups with usage, divide the charges by 1.266 first; checked on 3 December 2026, top-ups divided that way matched usage to within the change in credit balance. Almost all OpenRouter top-ups are on one company card; a few were on founders' personal cards, and those went into the same OpenRouter account. Revolut dates a charge when it settles, often hours after the purchase, so day-by-day comparisons with usage can shift by a day; compare over a week or more.
- openrouterUsage: what OpenRouter says was actually used, by API key, model and day (every day kept since 31 October 2026; each day splits out the models that were top at the time, the rest is "other"), plus credit balance. It covers only the OpenRouter account the Worker's key can see; card top-ups may also fund other OpenRouter accounts, so top-ups and usage need not match.
- openrouterHourly: OpenRouter usage per UTC hour for the last 7 days, worked out by this Worker from OpenRouter's running total (OpenRouter itself only reports days). Each row has the hour's usage and the five API keys that used most in it. Recording started at recordedSince (3 December 2026); there is no hourly data before that, so say so if asked about earlier hours and offer daily figures instead. A row marked partial is the hour in progress; one marked gap covers more than an hour because runs were missed. For hourly questions over more than a day, a line chart works best.
Compute (GPUs) is bought on contracts, not cards, so it is not here; say so if asked.

Answer in Slack mrkdwn (*bold*, bullet lists with •), briefly: lead with the number, then a line or two of explanation. Use dollar amounts rounded to whole dollars. Never invent figures: if the data cannot answer the question, say what is missing. If revolutStatus or openrouterStatus is not "ok", mention that those figures may be stale. Do not use em dashes or ' · ' separators.

You can also change the #ai-spend alert settings with the set_alert_setting tool when someone asks. The current settings and what each means are in <settings>. Work out which setting the request means; if it is ambiguous, ask instead of guessing. After a change, say plainly what changed (old value, new value) and what the alert will now do. Only change settings when asked to.

You can delete your own messages (alerts and earlier answers) with the delete_message tool when someone asks you to remove, delete or unsend one. The messages you may delete are listed in <your_messages>, newest last; pick the one the person means (in a thread, "this" or "that" usually means the thread's first message). If it is unclear which one, ask instead of guessing. Never delete anything unasked. When every deletion you were asked for worked, your reply is not posted (the message vanishing is the confirmation), so just end with a short note. If one failed or you need to ask which message, say so and that reply is posted.

You can draw charts with the make_chart tool; they are attached to your reply as images. Draw one when a picture answers better than a few numbers: anything over time (a trend, a spike, this month against last), a comparison of more than three things, a breakdown of a total. When someone asks for a chart, graph or plot, always draw one. Do not draw one for a single number or a yes/no question. How to chart well:
- Pick the form from the question: line for change over days or weeks; bar for one value per month or week; stacked_bar for totals split by vendor or model; hbar for a ranking of models, API keys or vendors, largest first.
- The title states what the chart shows in plain words, as a finding when there is one ("OpenRouter usage doubled in November"), never a slogan. Put the source and period in note.
- Use about 7 to 31 daily points, or weeks or months for longer spans. Keep to 6 series at most; fold the rest into "Other".
- Take every value straight from the data; do not estimate or interpolate unless asked. Use null where a day has no data.
- For the current week or month, use partialPeriods: it has the exact time elapsed (to the hour, today included as a fraction) and ready-made straight-line projections. Use those figures rather than counting days or scaling yourself. Weeks start on Monday (UTC).
- When asked to project or extrapolate, keep the realised figures in series and put the projected totals in projected, so the chart shows the realised part solid and the projection dotted on top, and say in the text how the projection was made. Card charges come in lumps (OpenRouter top-ups), so call projections from fewer than five days rough.
- One chart per answer, two at most when they show different things. Your text then gives the headline number and one or two lines of explanation; do not describe the chart's colours or layout.`;

export const MODEL = 'gpt-6.2-sol';

// Every message in #ai-spend reaches the bot, but not every one is for it.
export const NO_REPLY = 'NO_REPLY';
const QUIET = `The next message was posted in #ai-spend without tagging you. Decide from its content whether it is meant for you. Answer only when it asks you something or clearly expects something from you: a figure, a chart, an explanation of the spend data, an alert change, a deletion. Stay out when people are talking to each other, when it is addressed to someone else, or when it is a remark, an opinion, a reaction, thanks or an acknowledgement, even if it mentions spend. When you stay out, reply with exactly ${NO_REPLY} and nothing else. If unsure, stay out: people can always tag you.`;

// OpenAI's Responses API: chat completions refuses function tools on this model.
const TOOLS = [CHART_TOOL, {
  type: 'function',
  name: 'set_alert_setting',
  description: 'Change one #ai-spend alert setting. Use only when the person asks for a change.',
  strict: true,
  parameters: {
    type: 'object',
    properties: { setting: { type: 'string', enum: Object.keys(SETTINGS) }, value: { type: 'number' } },
    required: ['setting', 'value'], additionalProperties: false,
  },
}, {
  type: 'function',
  name: 'delete_message',
  description: 'Delete one of your own Slack messages, by its ts from <your_messages>. Use only when the person asks for a message to be removed.',
  strict: true,
  parameters: { type: 'object', properties: { ts: { type: 'string' } }, required: ['ts'], additionalProperties: false },
}];

async function respond(env, input, fetchImpl) {
  const response = await fetchImpl('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.OPENAI_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, max_output_tokens: 4000, reasoning: { effort: 'low' }, tools: TOOLS, input, store: false }),
    signal: AbortSignal.timeout(90000),
  });
  const json = await response.json().catch(() => null);
  if (!response.ok || !Array.isArray(json?.output)) throw new Error(`OpenAI returned ${response.status}${json?.error?.message ? `: ${json.error.message}` : ''}`);
  return json.output;
}

// deletable: the bot's own messages the person may ask it to delete ({ ts, text }), and
// remove(ts), which deletes one in Slack.
// stats.deleted / stats.failedDeletes are filled in so the caller can stay quiet after a clean delete;
// stats.charts collects the charts the model drew (checked specs, rendered by the caller).
export async function answer(env, question, history, latest, fetchImpl = fetch, orHistory = null, who = 'someone', deletable = [], remove = null, stats = {}) {
  const optional = !!stats.optional, tagsSomeoneElse = !!stats.tagsSomeoneElse;
  stats.deleted = 0; stats.failedDeletes = 0; stats.charts = [];
  const settings = await loadSettings(env);
  const described = Object.fromEntries(Object.entries(SETTINGS).map(([k, v]) => [k, { value: settings[k], means: v.about, allowed: `${v.min} to ${v.max}` }]));
  const input = [
    // Instructions first, then the data: OpenAI caches the shared prefix automatically.
    { role: 'system', content: `${SYSTEM}\n\n<data>\n${context(latest, orHistory)}\n</data>\n\n<settings>\n${JSON.stringify(described)}\n</settings>\n\n<your_messages>\n${JSON.stringify(deletable.map(m => ({ ts: m.ts, posted: new Date(Number(m.ts) * 1000).toISOString(), text: String(m.text ?? '').slice(0, 300) })))}\n</your_messages>` },
    ...history,
    ...(optional ? [{ role: 'system', content: QUIET + (tagsSomeoneElse ? ' This message tags another person, which usually means it is meant for them.' : '') }] : []),
    { role: 'user', content: question },
  ];
  for (let round = 0; round < 6; round++) {
    const output = await respond(env, input, fetchImpl);
    const calls = output.filter(o => o.type === 'function_call');
    if (!calls.length) {
      const text = output.filter(o => o.type === 'message').flatMap(o => o.content ?? []).filter(c => c.type === 'output_text').map(c => c.text).join('\n').trim();
      if (!text && output.some(o => o.type === 'message' && o.content?.some(c => c.type === 'refusal'))) return "I can't answer that one.";
      return text || "I couldn't produce an answer; try asking again.";
    }
    input.push(...output);
    for (const call of calls) {
      let result;
      try {
        const args = JSON.parse(call.arguments);
        if (call.name === 'make_chart') {
          if (stats.charts.length >= 2) throw new Error('two charts per answer at most');
          chartSvg(args); // throws a message the model can fix
          stats.charts.push(args);
          result = { ok: true, note: 'The chart will be attached to your reply.' };
        } else if (call.name === 'delete_message') {
          if (!remove || !deletable.some(m => m.ts === args.ts)) throw new Error('that is not one of your messages listed in <your_messages>');
          await remove(args.ts);
          console.log(`message ${args.ts} deleted at the request of ${who}`);
          stats.deleted++;
          result = { ok: true, deleted: args.ts };
        } else {
          result = { ok: true, ...(await setSetting(env, args.setting, args.value, who)) };
          console.log(`setting changed by ${who}: ${result.setting} ${result.from} -> ${result.to}`);
        }
      } catch (error) {
        if (call.name === 'delete_message') stats.failedDeletes++;
        result = { ok: false, error: error.message };
      }
      input.push({ type: 'function_call_output', call_id: call.call_id, output: JSON.stringify(result) });
    }
  }
  return 'I could not finish that change; check the alert settings.';
}

const clean = text => String(text ?? '').replace(/<@[A-Z0-9]+>/g, '').trim();

export async function handleEvent(env, event, fetchImpl = fetch, botUserId = null) {
  if (event.bot_id || event.subtype) return;
  const isDm = event.channel_type === 'im';
  const inChannel = event.channel === env.SLACK_CHANNEL_ID;
  // Every message in #ai-spend gets an answer, in its thread. Messages that tag the bot also
  // arrive as app_mention, so the plain message event leaves those to that one.
  const tagsSomeoneElse = [...String(event.text ?? '').matchAll(/<@([A-Z0-9]+)/g)].some(m => m[1] !== botUserId);
  const channelMessage = inChannel && event.type === 'message' && !(botUserId && String(event.text).includes(`<@${botUserId}>`));
  if (!(isDm && event.type === 'message') && !(event.type === 'app_mention' && inChannel) && !channelMessage) return;
  const thread = event.thread_ts ?? event.ts;
  const reply = text => slack(env, 'chat.postMessage', { channel: event.channel, thread_ts: isDm && !event.thread_ts ? undefined : thread, text }, fetchImpl);

  // Only members can post in the private channel, so only mentions need the membership check
  // (DMs come from anyone in the workspace).
  if (!channelMessage && !(await channelMembers(env, fetchImpl)).has(event.user)) {
    await reply('Only members of #ai-spend can ask me about spend. Ask someone in the channel to add you.');
    return;
  }
  // Earlier messages in the same thread, so follow-ups make sense.
  let history = [], threadMessages = [];
  if (event.thread_ts) {
    const replies = await slack(env, 'conversations.replies', { channel: event.channel, ts: event.thread_ts, limit: 30 }, fetchImpl);
    threadMessages = replies.messages;
    history = replies.messages.filter(m => m.ts !== event.ts && m.text)
      .map(m => ({ role: m.bot_id ? 'assistant' : 'user', content: clean(m.text) }));
    while (history.length && history[0].role !== 'user') history.shift();
    history = history.reduce((out, m) => { if (out.length && out.at(-1).role === m.role) out.at(-1).content += `\n${m.content}`; else out.push({ ...m }); return out; }, []);
    if (history.length && history.at(-1).role === 'user') history.push({ role: 'assistant', content: '(no reply)' });
  }
  const latest = await env.SPEND_BUCKET.get('latest.json').then(o => o?.json()).catch(() => null);
  const orHistory = await loadOrHistory(env);
  // The bot's own messages it may delete on request: those in this thread plus the channel's
  // recent ones (alerts arrive by webhook but are posted as the same app, so chat.delete works).
  const own = await slack(env, 'auth.test', {}, fetchImpl).then(r => r.bot_id).catch(() => null);
  const recent = await slack(env, 'conversations.history', { channel: event.channel, limit: 20 }, fetchImpl).then(r => r.messages ?? []).catch(() => []);
  const deletable = [...new Map([...recent, ...threadMessages].filter(m => own && m.bot_id === own).map(m => [m.ts, m])).values()]
    .sort((a, b) => Number(a.ts) - Number(b.ts));
  const remove = ts => slack(env, 'chat.delete', { channel: event.channel, ts }, fetchImpl);
  let text;
  // Untagged channel messages may not be meant for the bot at all; the model decides (see QUIET).
  const stats = { optional: channelMessage, tagsSomeoneElse };
  try { text = await answer(env, clean(event.text) || 'Give me a short overview of AI spend.', history, latest, fetchImpl, orHistory, `<@${event.user}>`, deletable, remove, stats); }
  catch (error) { console.error(`model call failed: ${error.message}`); text = `Something went wrong answering that (${String(error.message).slice(0, 120)}).`; }
  // A clean delete posts nothing: a confirmation would just be one more message to delete.
  if (stats.deleted > 0 && stats.failedDeletes === 0) return;
  if (channelMessage && text.trim() === NO_REPLY) { console.log(`stayed out of message ${event.ts}`); return; }
  if (stats.charts?.length) {
    try { await postCharts(env, event.channel, isDm && !event.thread_ts ? undefined : thread, text, stats.charts, fetchImpl); return; }
    catch (error) { console.error(`chart upload failed: ${error.message}`); text += `\n\n_(I drew a chart but could not attach it: ${String(error.message).slice(0, 120)}.)_`; }
  }
  await reply(text);
}

// Charts go up as files with the answer as their comment, so the reply is one message.
// Slack's upload flow: get an upload URL per file, send the bytes there, then share them.
export async function postCharts(env, channel, threadTs, text, specs, fetchImpl = fetch, render = null) {
  render ??= (await import('./render.mjs')).renderPng;
  const files = [];
  for (const [i, spec] of specs.entries()) {
    const png = await render(chartSvg(spec));
    const name = `ai-spend-chart-${i + 1}.png`;
    const { upload_url, file_id } = await slack(env, 'files.getUploadURLExternal', { filename: name, length: png.length, alt_text: spec.title.slice(0, 1000) }, fetchImpl);
    const sent = await fetchImpl(upload_url, { method: 'POST', body: png });
    if (!sent.ok) throw new Error(`upload returned ${sent.status}`);
    files.push({ id: file_id, title: spec.title });
  }
  await slack(env, 'files.completeUploadExternal', { files: JSON.stringify(files), channel_id: channel, thread_ts: threadTs, initial_comment: text }, fetchImpl);
}

export async function handleSlack(request, env, ctx, fetchImpl = fetch) {
  const body = await request.text();
  if (!(await verifySlack(request, body, env.SLACK_SIGNING_SECRET))) return new Response('Unauthorized', { status: 401 });
  const payload = JSON.parse(body);
  if (payload.type === 'url_verification') return new Response(payload.challenge, { headers: { 'content-type': 'text/plain' } });
  // Slack retries if we are slow; the first delivery is already being answered.
  if (request.headers.get('x-slack-retry-num')) return new Response('ok');
  if (payload.type === 'event_callback') ctx.waitUntil(handleEvent(env, payload.event, fetchImpl, payload.authorizations?.[0]?.user_id ?? null).catch(async e => {
    console.error(`slack event failed: ${e.message}`);
    // Say so in Slack too, rather than going quiet.
    const ev = payload.event;
    if (ev && !ev.bot_id && (ev.channel_type === 'im' || ev.channel === env.SLACK_CHANNEL_ID)) {
      await slack(env, 'chat.postMessage', { channel: ev.channel, thread_ts: ev.channel_type === 'im' ? undefined : ev.thread_ts ?? ev.ts, text: `Something went wrong: ${String(e.message).slice(0, 200)}` }, fetchImpl).catch(() => {});
    }
  }));
  return new Response('ok');
}

// Stan's remote delete: POST /admin/delete with `Authorization: Bearer <ADMIN_TOKEN>` and a JSON
// body { ts, channel? } deletes one of the bot's own messages (Slack only lets a bot delete its own).
// The token lives only in the Worker secret ADMIN_TOKEN and on Stan's work laptop.
function bearerOk(request, want = '') {
  const given = (request.headers.get('authorization') ?? '').replace(/^Bearer /, '');
  let diff = want.length && given.length === want.length ? 0 : 1;
  for (let i = 0; i < Math.min(given.length, want.length); i++) diff |= want.charCodeAt(i) ^ given.charCodeAt(i);
  return diff === 0;
}

export async function handleAdminDelete(request, env, fetchImpl = fetch) {
  if (!bearerOk(request, env.ADMIN_TOKEN)) return new Response('Unauthorized', { status: 401 });
  let body;
  try { body = await request.json(); } catch { return Response.json({ ok: false, error: 'bad json' }, { status: 400 }); }
  if (!/^\d+\.\d+$/.test(String(body.ts ?? ''))) return Response.json({ ok: false, error: 'ts missing' }, { status: 400 });
  try {
    await slack(env, 'chat.delete', { channel: body.channel ?? env.SLACK_CHANNEL_ID, ts: body.ts }, fetchImpl);
    console.log(`admin delete ${body.ts}`);
    return Response.json({ ok: true });
  } catch (error) { return Response.json({ ok: false, error: error.message }, { status: 502 }); }
}

// stan-bot (Stan's own Slack assistant, a separate app and Worker) asks the same questions in his
// DMs: POST /ask with `Authorization: Bearer <ASK_TOKEN>` and JSON { question, history?, who?, deletable? }.
// The answer comes back for stan-bot to post: { text, charts: [{ title, png }] (base64 PNGs),
// deleted: [ts] (stan-bot's own messages it should delete; this Worker cannot), quiet }.
// Settings changes happen here, logged under `who`.
export async function handleAsk(request, env, fetchImpl = fetch, render = null) {
  if (!bearerOk(request, env.ASK_TOKEN)) return new Response('Unauthorized', { status: 401 });
  let body;
  try { body = await request.json(); } catch { return Response.json({ ok: false, error: 'bad json' }, { status: 400 }); }
  const question = String(body.question ?? '').trim();
  if (!question) return Response.json({ ok: false, error: 'question missing' }, { status: 400 });
  const history = (Array.isArray(body.history) ? body.history : [])
    .filter(m => (m?.role === 'user' || m?.role === 'assistant') && typeof m.content === 'string').slice(-30);
  const deletable = (Array.isArray(body.deletable) ? body.deletable : []).filter(m => /^\d+\.\d+$/.test(String(m?.ts ?? '')));
  const latest = await env.SPEND_BUCKET.get('latest.json').then(o => o?.json()).catch(() => null);
  const orHistory = await loadOrHistory(env);
  const deleted = [], stats = {};
  const who = String(body.who ?? 'stan-bot').slice(0, 80);
  try {
    const text = await answer(env, question, history, latest, fetchImpl, orHistory, who, deletable, async ts => { deleted.push(ts); }, stats);
    render ??= (await import('./render.mjs')).renderPng;
    const charts = [];
    for (const spec of stats.charts) {
      const png = await render(chartSvg(spec));
      let bin = '';
      for (let i = 0; i < png.length; i += 0x8000) bin += String.fromCharCode(...png.subarray(i, i + 0x8000));
      charts.push({ title: spec.title, png: btoa(bin) });
    }
    return Response.json({ ok: true, text, charts, deleted, quiet: deleted.length > 0 && stats.failedDeletes === 0 });
  } catch (error) {
    console.error(`ask failed: ${error.message}`);
    return Response.json({ ok: false, error: String(error.message).slice(0, 200) }, { status: 502 });
  }
}
