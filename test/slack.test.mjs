import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { verifySlack, handleSlack, handleAdminDelete, handleAsk } from '../src/slack.mjs';

const secret = 's3cret';
const signed = (body, ts = Math.floor(Date.now() / 1000), extra = {}) => new Request('https://x/slack/events', { method: 'POST', body,
  headers: { 'x-slack-request-timestamp': String(ts), 'x-slack-signature': `v0=${createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex')}`, ...extra } });

test('Slack signatures are checked', async () => {
  const body = '{"type":"url_verification","challenge":"abc"}';
  assert.equal(await verifySlack(signed(body), body, secret), true);
  assert.equal(await verifySlack(signed(body), body, 'wrong'), false);
  assert.equal(await verifySlack(signed(body, 1000), body, secret), false);
  const r = await handleSlack(signed(body), { SLACK_SIGNING_SECRET: secret }, { waitUntil() {} });
  assert.equal(await r.text(), 'abc');
  const bad = await handleSlack(new Request('https://x', { method: 'POST', body }), { SLACK_SIGNING_SECRET: secret }, { waitUntil() {} });
  assert.equal(bad.status, 401);
});

test('non-members are turned away; mentions outside the channel are ignored', async () => {
  const posts = [];
  const fakeFetch = async (url, init) => {
    const p = Object.fromEntries(new URLSearchParams(String(init.body)));
    if (url.endsWith('conversations.members')) return { json: async () => ({ ok: true, members: ['U1'] }) };
    if (url.endsWith('chat.postMessage')) { posts.push(p); return { json: async () => ({ ok: true }) }; }
    throw new Error(url);
  };
  const env = { SLACK_SIGNING_SECRET: secret, SLACK_CHANNEL_ID: 'C1', SLACK_BOT_TOKEN: 't' };
  const run = async event => { const jobs = []; await handleSlack(signed(JSON.stringify({ type: 'event_callback', event })), env, { waitUntil: p => jobs.push(p) }, fakeFetch); await Promise.all(jobs); };
  await run({ type: 'app_mention', channel: 'C1', user: 'U2', text: '<@B> spend?', ts: '1' });
  assert.match(posts[0].text, /Only members of #ai-spend/);
  await run({ type: 'app_mention', channel: 'C9', user: 'U1', text: 'spend?', ts: '2' });
  await run({ type: 'message', channel_type: 'im', bot_id: 'B', text: 'hi', ts: '3' });
  assert.equal(posts.length, 1);
});

test('every message in #ai-spend gets an answer in its thread; tagged ones only once', async () => {
  const posts = [], asked = [];
  const fakeFetch = async (url, init) => {
    const p = Object.fromEntries(new URLSearchParams(String(init.body)));
    if (url.endsWith('conversations.replies')) return { json: async () => ({ ok: true, messages: [{ ts: 'T1', user: 'U1', text: '<@BOT> november?' }, { ts: 'T2', bot_id: 'B', user: 'BOT', text: '$395,740' }, { ts: 'T3', user: 'U1', text: 'nov 1 too?' }] }) };
    if (url.endsWith('chat.postMessage')) { posts.push(p); return { json: async () => ({ ok: true }) }; }
    if (url.includes('openai.com')) { asked.push(JSON.parse(init.body)); return { ok: true, json: async () => ({ output: [{ type: 'message', content: [{ type: 'output_text', text: 'Yes: $318,592' }] }] }) }; }
    throw new Error(url);
  };
  const env = { SLACK_SIGNING_SECRET: secret, SLACK_CHANNEL_ID: 'C1', SLACK_BOT_TOKEN: 't', OPENAI_API_KEY: 'k', SPEND_BUCKET: { get: async () => null } };
  const run = async event => { const jobs = []; await handleSlack(signed(JSON.stringify({ type: 'event_callback', authorizations: [{ user_id: 'BOT' }], event })), env, { waitUntil: p => jobs.push(p) }, fakeFetch); await Promise.all(jobs); };
  await run({ type: 'message', channel: 'C1', channel_type: 'group', user: 'U1', text: 'nov 1 too?', ts: 'T3', thread_ts: 'T1' });
  assert.equal(posts.at(-1).thread_ts, 'T1');
  assert.deepEqual(asked[0].input.slice(1).map(m => m.role), ['user', 'assistant', 'system', 'user']);
  assert.match(asked[0].input.at(-2).content, /NO_REPLY/);
  await run({ type: 'message', channel: 'C1', channel_type: 'group', user: 'U1', text: 'spend today?', ts: 'T20' });
  assert.equal(posts.at(-1).thread_ts, 'T20');
  await run({ type: 'message', channel: 'C1', channel_type: 'group', user: 'U1', text: '<@BOT> hi', ts: 'T4', thread_ts: 'T1' });
  await run({ type: 'message', channel: 'C1', channel_type: 'group', subtype: 'channel_join', user: 'U1', text: 'joined', ts: 'T5' });
  assert.equal(posts.length, 2);
});

test('the bot deletes its own message when asked, and only its own', async () => {
  const deleted = [], posts = [];
  let round = 0;
  const fakeFetch = async (url, init) => {
    const p = Object.fromEntries(new URLSearchParams(String(init.body)));
    if (url.endsWith('auth.test')) return { json: async () => ({ ok: true, bot_id: 'B' }) };
    if (url.endsWith('conversations.history')) return { json: async () => ({ ok: true, messages: [{ ts: '100.1', bot_id: 'B', text: 'Spike alert' }, { ts: '100.2', user: 'U1', text: 'human' }, { ts: '100.3', bot_id: 'OTHER', text: 'other app' }] }) };
    if (url.endsWith('conversations.replies')) return { json: async () => ({ ok: true, messages: [{ ts: '100.1', bot_id: 'B', text: 'Spike alert' }, { ts: '100.5', user: 'U1', text: 'delete this' }] }) };
    if (url.endsWith('chat.delete')) { deleted.push(p.ts); return { json: async () => ({ ok: true }) }; }
    if (url.endsWith('chat.postMessage')) { posts.push(p); return { json: async () => ({ ok: true }) }; }
    if (url.includes('openai.com')) {
      const body = JSON.parse(init.body);
      const listed = JSON.parse(body.input[0].content.match(/<your_messages>\n(.*)\n<\/your_messages>/s)[1]);
      assert.deepEqual(listed.map(m => m.ts), ['100.1']);
      round++;
      if (round === 1) return { ok: true, json: async () => ({ output: [{ type: 'function_call', name: 'delete_message', call_id: 'c1', arguments: '{"ts":"100.3"}' }] }) };
      if (round === 2) {
        assert.match(body.input.at(-1).output, /not one of your messages/);
        return { ok: true, json: async () => ({ output: [{ type: 'function_call', name: 'delete_message', call_id: 'c2', arguments: '{"ts":"100.1"}' }] }) };
      }
      return { ok: true, json: async () => ({ output: [{ type: 'message', content: [{ type: 'output_text', text: 'Deleted the spike alert.' }] }] }) };
    }
    throw new Error(url);
  };
  const env = { SLACK_SIGNING_SECRET: secret, SLACK_CHANNEL_ID: 'C1', SLACK_BOT_TOKEN: 't', OPENAI_API_KEY: 'k', SPEND_BUCKET: { get: async () => null } };
  const jobs = [];
  await handleSlack(signed(JSON.stringify({ type: 'event_callback', authorizations: [{ user_id: 'BOT' }], event: { type: 'message', channel: 'C1', channel_type: 'group', user: 'U1', text: 'delete this', ts: '100.5', thread_ts: '100.1' } })), env, { waitUntil: p => jobs.push(p) }, fakeFetch);
  await Promise.all(jobs);
  assert.deepEqual(deleted, ['100.1']);
  // One attempt was refused, so the reply is posted; a clean delete would post nothing.
  assert.equal(posts.at(-1).text, 'Deleted the spike alert.');
});

test('a clean delete posts no reply', async () => {
  const deleted = [], posts = [];
  let round = 0;
  const fakeFetch = async (url, init) => {
    const p = Object.fromEntries(new URLSearchParams(String(init.body)));
    if (url.endsWith('auth.test')) return { json: async () => ({ ok: true, bot_id: 'B' }) };
    if (url.endsWith('conversations.history')) return { json: async () => ({ ok: true, messages: [{ ts: '100.1', bot_id: 'B', text: 'Spike alert' }] }) };
    if (url.endsWith('chat.delete')) { deleted.push(p.ts); return { json: async () => ({ ok: true }) }; }
    if (url.endsWith('chat.postMessage')) { posts.push(p); return { json: async () => ({ ok: true }) }; }
    if (url.includes('openai.com')) return { ok: true, json: async () => ({ output: round++ === 0
      ? [{ type: 'function_call', name: 'delete_message', call_id: 'c1', arguments: '{"ts":"100.1"}' }]
      : [{ type: 'message', content: [{ type: 'output_text', text: 'Deleted.' }] }] }) };
    throw new Error(url);
  };
  const env = { SLACK_SIGNING_SECRET: secret, SLACK_CHANNEL_ID: 'C1', SLACK_BOT_TOKEN: 't', OPENAI_API_KEY: 'k', SPEND_BUCKET: { get: async () => null } };
  const jobs = [];
  await handleSlack(signed(JSON.stringify({ type: 'event_callback', authorizations: [{ user_id: 'BOT' }], event: { type: 'message', channel: 'C1', channel_type: 'group', user: 'U1', text: 'delete the spike alert', ts: '100.9' } })), env, { waitUntil: p => jobs.push(p) }, fakeFetch);
  await Promise.all(jobs);
  assert.deepEqual(deleted, ['100.1']);
  assert.equal(posts.length, 0);
});

test('the bot stays out of untagged messages not meant for it, but always answers tags', async () => {
  const posts = [], asked = [];
  const fakeFetch = async (url, init) => {
    const p = Object.fromEntries(new URLSearchParams(String(init.body)));
    if (url.endsWith('chat.postMessage')) { posts.push(p); return { json: async () => ({ ok: true }) }; }
    if (url.includes('openai.com')) { const body = JSON.parse(init.body); asked.push(body); const quiet = body.input.some(m => m.role === 'system' && /NO_REPLY/.test(m.content)); return { ok: true, json: async () => ({ output: [{ type: 'message', content: [{ type: 'output_text', text: quiet ? 'NO_REPLY' : 'Here you go' }] }] }) }; }
    return { json: async () => ({ ok: true, messages: [], members: ['U1'] }) };
  };
  const env = { SLACK_SIGNING_SECRET: secret, SLACK_CHANNEL_ID: 'C1', SLACK_BOT_TOKEN: 't', OPENAI_API_KEY: 'k', SPEND_BUCKET: { get: async () => null } };
  const run = async event => { const jobs = []; await handleSlack(signed(JSON.stringify({ type: 'event_callback', authorizations: [{ user_id: 'BOT' }], event })), env, { waitUntil: p => jobs.push(p) }, fakeFetch); await Promise.all(jobs); };
  await run({ type: 'message', channel: 'C1', channel_type: 'group', user: 'U1', text: '<@U9> did you top up openrouter yourself?', ts: 'T1' });
  assert.equal(posts.length, 0);
  assert.match(asked[0].input.at(-2).content, /tags another person/);
  await run({ type: 'app_mention', channel: 'C1', user: 'U1', text: '<@BOT> spend today?', ts: 'T2' });
  assert.equal(posts.length, 1);
  assert.ok(!asked[1].input.some(m => m.role === 'system' && /NO_REPLY/.test(m.content)));
});

test('admin delete needs the token and only calls chat.delete', async () => {
  const calls = [];
  const fakeFetch = async (url, init) => { calls.push([url, Object.fromEntries(new URLSearchParams(String(init.body)))]); return { json: async () => ({ ok: true }) }; };
  const env = { ADMIN_TOKEN: 'secret-token', SLACK_BOT_TOKEN: 't', SLACK_CHANNEL_ID: 'C1' };
  const req = (auth, body) => new Request('https://x/admin/delete', { method: 'POST', headers: { authorization: auth }, body: JSON.stringify(body) });
  assert.equal((await handleAdminDelete(req('Bearer wrong-token!', { ts: '1.2' }), env, fakeFetch)).status, 401);
  assert.equal((await handleAdminDelete(req('Bearer secret-token', { ts: '1.2' }), {}, fakeFetch)).status, 401);
  assert.equal((await handleAdminDelete(req('Bearer secret-token', { ts: 'x' }), env, fakeFetch)).status, 400);
  assert.equal((await handleAdminDelete(req('Bearer secret-token', { ts: '1796301092.885919' }), env, fakeFetch)).status, 200);
  assert.deepEqual(calls, [['https://slack.com/api/chat.delete', { channel: 'C1', ts: '1796301092.885919' }]]);
});

test('stan-bot /ask needs its token and returns text, charts as PNG and requested deletions', async () => {
  const spec = { type: 'bar', title: 'Weekly spend', labels: ['a', 'b'], series: [{ name: 'Card', values: [1, 2] }] };
  let round = 0;
  const fakeFetch = async url => {
    if (!url.includes('openai.com')) throw new Error(url);
    round++;
    if (round === 1) return { ok: true, json: async () => ({ output: [{ type: 'function_call', name: 'make_chart', call_id: 'c1', arguments: JSON.stringify(spec) }] }) };
    return { ok: true, json: async () => ({ output: [{ type: 'message', content: [{ type: 'output_text', text: 'Here is the chart.' }] }] }) };
  };
  const env = { ASK_TOKEN: 'ask-token', OPENAI_API_KEY: 'k', SPEND_BUCKET: { get: async () => null } };
  const req = (auth, body) => new Request('https://x/ask', { method: 'POST', headers: { authorization: auth }, body: JSON.stringify(body) });
  const render = async () => new Uint8Array([137, 80, 78, 71]);
  assert.equal((await handleAsk(req('Bearer nope', { question: 'hi' }), env, fakeFetch, render)).status, 401);
  assert.equal((await handleAsk(req('Bearer ask-token', { question: 'hi' }), {}, fakeFetch, render)).status, 401);
  assert.equal((await handleAsk(req('Bearer ask-token', {}), env, fakeFetch, render)).status, 400);
  const r = await (await handleAsk(req('Bearer ask-token', { question: 'weekly chart', history: [{ role: 'user', content: 'x' }, { role: 'system', content: 'ignored' }] }), env, fakeFetch, render)).json();
  assert.equal(r.text, 'Here is the chart.');
  assert.deepEqual(r.charts, [{ title: 'Weekly spend', png: 'iVBORw==' }]);
  assert.deepEqual(r.deleted, []);
  assert.equal(r.quiet, false);
});
