import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { isIP } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createEvents } from '../src/events.mjs';

const host = 'receiver.example.test';
const url = 'https://' + host + '/callback?opaque=private-marker';
const key = (n = 32, fill = 1) => 'whsec_' + Buffer.alloc(n, fill).toString('base64');
const params = (target = url, secret = key()) => ({
  name: 'job.ready', arguments: {}, delivery: { mode: 'webhook', url: target, secret }, cursor: null,
});
const ok = { status: 204, body: '' };
const echo = body => ({ status: 200, body: JSON.stringify({ challenge: JSON.parse(body).challenge }) });

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('PRAGMA trusted_schema = OFF; PRAGMA foreign_keys = ON;');
  const f = {
    db, calls: [], time: Date.parse('2026-01-01T00:00:00Z'),
    respond: ({ body, json }) => json.type ? echo(body) : ok,
  };
  f.open = (overrides = {}) => createEvents({
    db, now: () => f.time, callbackHosts: [host],
    transport: async (target, options) => {
      const call = { target, ...options, json: JSON.parse(options.body) };
      f.calls.push(call);
      return f.respond(call);
    },
    ...overrides,
  });
  f.api = f.open();
  return f;
}

function signed(call, id, time, ...keys) {
  const ts = String(Math.floor(time / 1000));
  const message = call.headers['webhook-id'];
  const text = [message, ts, call.body].join('.');
  assert.equal(call.headers['Content-Type'], 'application/json');
  assert.equal(call.headers['X-MCP-Subscription-Id'], id);
  assert.equal(call.headers['webhook-timestamp'], ts);
  assert.equal(call.headers['webhook-signature'], keys.map(k =>
    'v1,' + createHmac('sha256', Buffer.from(k.slice(6), 'base64')).update(text).digest('base64')
  ).join(' '));
}

test('discovery and signed verification match the webhook contract', async t => {
  const { api, calls, time } = fixture(t);
  const { events } = api.list();
  assert.equal(events.length, 1);
  assert.equal(events[0].name, 'job.ready');
  assert.deepEqual(events[0].delivery, ['webhook']);
  assert.deepEqual(events[0].inputSchema, { type: 'object', properties: {}, additionalProperties: false });
  assert.deepEqual(events[0].payloadSchema, {
    type: 'object', properties: { job_id: { type: 'string' } },
    required: ['job_id'], additionalProperties: false,
  });
  const result = await api.subscribe('a', { ...params(), ttlMs: 120_000 });
  assert.match(result.id, /^sub_/);
  assert.deepEqual(result, { id: result.id, refreshBefore: '2026-01-01T00:02:00.000Z', cursor: null, truncated: false });
  const [call] = calls;
  assert.equal(call.target, url);
  assert.equal(call.json.type, 'verification');
  assert.ok(call.json.challenge.length >= 32);
  assert.deepEqual(Object.keys(call.json).sort(), ['challenge', 'type']);
  assert.ok(call.signal instanceof AbortSignal);
  signed(call, result.id, time, key());
  assert.equal(api.activeCount('a'), 1);
  assert.equal(api.activeCount('b'), 0);
});

test('only explicitly approved HTTPS hosts, strict keys and empty filters reach transport', async t => {
  const { api, calls, open } = fixture(t);
  for (const bad of ['*', '*.example.test', '127.0.0.1', '::1', 'localhost', 'a.local', host + ':443', url]) {
    assert.throws(() => open({ callbackHosts: [bad] }), { code: -32602 });
  }
  await assert.rejects(open({ callbackHosts: [] }).subscribe('a', params()), { code: -32602 });
  for (const target of [
    'http://' + host, 'https://sub.' + host, 'https://' + host + '.evil.test',
    'https://user@' + host, 'https://@' + host, 'https://' + host + ':444',
    'https://127.0.0.1', 'https://[::1]', 'https://' + host + '.', 'https://' + host + '\\@evil.test',
    url + '#', url + '#fragment', 'https://%72eceiver.example.test', null,
  ]) await assert.rejects(api.subscribe('a', params(target)), { code: -32602 });
  for (const secret of [key(23), key(65), key().slice(6), key() + '!', key() + '\n', 'whsec_', null]) {
    await assert.rejects(api.subscribe('a', params(url, secret)), { code: -32602 });
  }
  for (const change of [
    { name: 'other' }, { arguments: [] }, { arguments: null }, { arguments: { job_id: 'a' } },
    { delivery: { ...params().delivery, mode: 'polling' } }, { cursor: 'old' },
    { ttlMs: 0 }, { ttlMs: -1 }, { ttlMs: '1' }, { ttlMs: 1.1 },
  ]) await assert.rejects(api.subscribe('a', { ...params(), ...change }), { code: -32602 });
  await assert.rejects(api.subscribe('', params()), { code: -32602 });
  assert.throws(() => api.publish('a', { job_id: 1 }), { code: -32602 });
  assert.equal(calls.length, 0);
  for (const n of [24, 64]) await api.subscribe('a', params(url + n, key(n)));
  assert.equal(calls.length, 2);
});

test('failure, replay, redirects and oversized echoes never activate or disclose callback details', async t => {
  const f = fixture(t);
  for (const respond of [
    () => { throw Error(url + key()); },
    ({ body }) => ({ ...echo(body), status: 302 }),
    ({ body }) => ({ ...echo(body), status: 401 }),
    () => ({ status: 200, body: 'not json' }),
    () => echo(f.calls[0].body),
    ({ body }) => ({ status: 200, body: echo(body).body + ' '.repeat(8192) }),
  ]) {
    f.respond = respond;
    await assert.rejects(f.api.subscribe('a', params()), e => {
      assert.equal(e.code, -32015);
      assert.ok(e.data.reason);
      assert.doesNotMatch(e.stack + JSON.stringify(e), /private-marker|whsec_|receiver\.example/);
      return true;
    });
    assert.equal(f.api.activeCount('a'), 0);
  }
  assert.equal(f.calls.length, 6);
  assert.equal(new Set(f.calls.map(c => c.json.challenge)).size, f.calls.length);
  assert.equal(new Set(f.calls.map(c => c.headers['webhook-id'])).size, f.calls.length);
});

test('deadline aborts a hung transport, even when it ignores cancellation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t);
  f.respond = () => new Promise(() => {});
  const check = assert.rejects(f.api.subscribe('a', params()), { code: -32015, data: { reason: 'timeout' } });
  t.mock.timers.tick(10_000);
  await check;
  assert.equal(f.calls[0].signal.aborted, true);
  assert.equal(f.api.activeCount('a'), 0);
});

test('cache is scoped, bounded and stable across instances, rotation signs with both keys temporarily', async t => {
  const f = fixture(t);
  const first = await f.api.subscribe('a', params());
  const other = await f.api.subscribe('b', params());
  assert.notEqual(first.id, other.id);
  f.time += 60_000;
  const restarted = f.open();
  const freshKey = key(32, 2);
  const refresh = { ...params(url, freshKey), ttlMs: null };
  const renewed = await restarted.subscribe('a', refresh);
  assert.equal(first.id, renewed.id);
  assert.ok(Date.parse(renewed.refreshBefore) > Date.parse(first.refreshBefore));
  assert.equal(f.calls.length, 2);
  assert.equal(restarted.activeCount('a'), 1);
  assert.equal(restarted.publish('a', 'job_1'), 1);
  await restarted.flush();
  signed(f.calls[2], first.id, f.time, freshKey, key());
  f.time += 300_000;
  restarted.publish('a', 'job_2');
  await restarted.flush();
  signed(f.calls[3], first.id, f.time, freshKey);
  assert.equal((await restarted.subscribe('a', refresh)).id, first.id);
  assert.equal(f.calls[4].json.type, 'verification');
});

test('expiry and all unsubscribe forms cancel queued work and isolate owners', async t => {
  const f = fixture(t);
  const { api } = f;
  const a = await api.subscribe('a', { ...params(), ttlMs: 100 });
  const b = await api.subscribe('b', params());
  assert.deepEqual(api.unsubscribe('a', { id: b.id }), {});
  assert.equal(api.activeCount('b'), 1);
  api.publish('a', 'old');
  f.time += 100;
  assert.equal(api.activeCount('a'), 0);
  assert.equal(api.publish('a', 'missed'), 0);
  assert.equal((await api.subscribe('a', params())).id, a.id);
  await api.flush();
  assert.equal(f.calls.length, 3);
  const identity = params();
  delete identity.delivery.secret;
  for (const stop of [identity, { subscriptionId: a.id }, { id: a.id }]) {
    await api.subscribe('a', params());
    api.publish('a', 'cancel-' + f.calls.length);
    assert.deepEqual(api.unsubscribe('a', stop), {});
    assert.deepEqual(api.unsubscribe('a', stop), {});
    assert.equal(api.activeCount('a'), 0);
    await api.flush();
  }
  assert.ok(f.calls.every(c => c.json.type === 'verification'));
});

test('verification is coalesced, cancellable, and leaves no open SQLite transaction', async t => {
  const f = fixture(t);
  const gate = Promise.withResolvers();
  f.respond = async ({ body }) => { await gate.promise; return echo(body); };
  const pending = [f.api.subscribe('a', params()), f.api.subscribe('a', params())];
  assert.equal(f.calls.length, 1);
  assert.equal(f.api.activeCount('a'), 0);
  f.db.exec('BEGIN; ROLLBACK');
  f.api.unsubscribe('a', params());
  gate.resolve();
  await Promise.all(pending.map(p => assert.rejects(p, { code: -32015 })));
  assert.equal(f.api.activeCount('a'), 0);
});

test('bounded subscriptions permit renewal at capacity and release slots on expiry', async t => {
  const f = fixture(t);
  for (let i = 0; i < 16; i++) await f.api.subscribe('a', { ...params(url + i), ttlMs: 100 });
  await assert.rejects(f.api.subscribe('a', params()), { code: -32000 });
  await f.api.subscribe('a', params(url + 1));
  assert.equal(f.calls.length, 16);
  f.time += 100;
  await f.api.subscribe('a', params());
  assert.equal(f.api.activeCount('a'), 2);
});

test('outbox survives recreation, isolates owners, signs exact bytes and deduplicates publication', async t => {
  const f = fixture(t);
  const { id } = await f.api.subscribe('a', params());
  await f.api.subscribe('b', params(url + '2'));
  f.db.exec('BEGIN');
  f.api.publish('a', 'rolled_back');
  f.db.exec('ROLLBACK');
  const job = 'job_雪"\\';
  assert.equal(f.api.publish('a', job), 1);
  assert.equal(f.api.publish('a', job), 0);
  assert.equal(f.calls.length, 2);
  const instant = new Date(f.time).toISOString();
  f.time += 7000;
  const restarted = f.open();
  await restarted.flush();
  assert.equal(restarted.publish('a', job), 0);
  await restarted.flush();
  assert.equal(f.calls.length, 3);
  const call = f.calls[2];
  assert.equal(call.target, url);
  assert.match(call.json.eventId, /^evt_/);
  assert.deepEqual(call.json, {
    eventId: call.headers['webhook-id'], name: 'job.ready', timestamp: instant, data: { job_id: job }, cursor: null,
  });
  signed(call, id, f.time, key());
});

test('republishing the queue head reaches only newly added listeners', async t => {
  const { api, calls } = fixture(t);
  assert.equal(api.publish('a', 'head'), 0);
  await api.subscribe('a', params());
  assert.equal(api.publish('a', 'head'), 1);
  await api.flush();
  await api.subscribe('a', params(url + '-second'));
  assert.equal(api.publish('a', 'head'), 1);
  await api.flush();
  assert.deepEqual(calls.filter(c => !c.json.type).map(c => c.target), [url, url + '-second']);
});

test('overlapping flushes claim once, recover abandoned work, and ignore stale completion', async t => {
  const f = fixture(t);
  await f.api.subscribe('a', params());
  f.api.publish('a', 'job');
  const gate = Promise.withResolvers();
  f.respond = () => gate.promise;
  const first = f.api.flush();
  assert.equal(first, f.api.flush());
  const restarted = f.open();
  await restarted.flush();
  f.db.exec('BEGIN; ROLLBACK');
  assert.equal(f.calls.length, 2);
  f.time += 30_001;
  f.respond = () => ({ status: 503, body: '' });
  await restarted.flush();
  assert.equal(f.calls.length, 3);
  gate.resolve({ status: 410, body: '' });
  await first;
  assert.equal(restarted.activeCount('a'), 1);
  f.time += 10_000;
  f.respond = () => ok;
  await restarted.flush();
  assert.equal(f.calls.length, 4);
  assert.equal(new Set(f.calls.slice(1).map(c => c.body)).size, 1);
});

test('exponential retries keep event identity and regenerate signatures, then stop', async t => {
  const f = fixture(t);
  const { id } = await f.api.subscribe('a', params());
  f.api.publish('a', 'one');
  f.respond = () => {
    if (f.calls.length === 2) throw Error('offline');
    return { status: f.calls.length === 3 ? 429 : 503, body: '' };
  };
  await f.api.flush();
  for (const delay of [5000, 10000, 20000, 40000]) {
    const count = f.calls.length;
    f.time += delay - 1;
    await f.api.flush();
    assert.equal(f.calls.length, count);
    f.time++;
    await f.api.flush();
    assert.equal(f.calls.length, count + 1);
    signed(f.calls.at(-1), id, f.time, key());
  }
  f.time += 1_000_000;
  await f.api.flush();
  assert.equal(f.calls.length, 6);
  assert.equal(new Set(f.calls.slice(1).map(c => c.body)).size, 1);
  assert.equal(new Set(f.calls.slice(1).map(c => c.headers['webhook-signature'])).size, 5);
});

test('permanent errors and redirects never retry, 410 retires the subscription', async t => {
  const f = fixture(t);
  await f.api.subscribe('a', params());
  for (const status of [302, 400, 413, 410]) {
    const count = f.calls.length;
    f.respond = () => ({ status, body: 'x'.repeat(9000) });
    f.api.publish('a', String(status));
    await f.api.flush();
    f.time += 100_000;
    await f.api.flush();
    assert.equal(f.calls.length, count + 1);
    assert.equal(f.api.activeCount('a'), status === 410 ? 0 : 1);
  }
});

test('removing an approved host blocks persisted callbacks', async t => {
  const f = fixture(t);
  await f.api.subscribe('a', params());
  f.api.publish('a', 'queued');
  const locked = f.open({ callbackHosts: [] });
  assert.equal(locked.activeCount('a'), 0);
  assert.equal(locked.publish('a', 'new'), 0);
  await locked.flush();
  assert.equal(f.calls.length, 1);
});

test('database failures yield sanitized JSON-RPC errors and release the savepoint', async t => {
  const { db, api } = fixture(t);
  db.exec(`CREATE TRIGGER reject_subscription BEFORE INSERT ON ev_subscriptions
    BEGIN SELECT RAISE(ABORT, 'private-marker'); END`);
  await assert.rejects(api.subscribe('a', params()), { code: -32603, message: 'Event operation failed' });
  db.exec('BEGIN; ROLLBACK; DROP TRIGGER reject_subscription;');
  assert.equal(api.activeCount('a'), 0);
  await api.subscribe('a', params());
  db.exec('PRAGMA query_only = ON');
  assert.throws(() => api.publish('a', 'job'), { code: -32603 });
  await assert.rejects(api.flush(), { code: -32603 });
});

test('production transport rejects mixed and nonpublic DNS, pins public IP and resolves again on send', async t => {
  const f = fixture(t);
  let addresses = [];
  const lookups = t.mock.method(dns, 'lookup', async () =>
    addresses.map(address => ({ address, family: isIP(address) })));
  const sockets = [];
  const request = t.mock.method(https, 'request', (target, options, receive) => {
    const req = new EventEmitter();
    req.end = body => {
      let pinned;
      options.lookup(target.hostname, {}, (error, ip, family) => { pinned = [error, ip, family]; });
      sockets.push({ target, options, pinned });
      const res = Readable.from([Buffer.from(echo(body).body)]);
      res.statusCode = 200;
      receive(res);
    };
    return req;
  });
  const api = f.open({ transport: undefined });
  for (const address of [
    '0.0.0.0', '10.0.0.1', '100.64.0.1', '127.0.0.1', '169.254.169.254', '172.20.1.1',
    '192.168.0.1', '192.0.2.1', '198.18.1.1', '203.0.113.1', '224.0.0.1', '255.255.255.255',
    '::1', '::ffff:127.0.0.1', 'fe80::1', 'fd00::1', '64:ff9b::a00:1', '2001::1',
    '2001:db8::1', '2002:7f00:1::1', '3fff::1', 'ff02::1',
  ]) {
    addresses = ['8.8.8.8', address];
    await assert.rejects(api.subscribe('a', params()), { code: -32015 });
  }
  assert.equal(request.mock.callCount(), 0);
  addresses = ['2606:4700:4700::1111'];
  await api.subscribe('a', params());
  const [socket] = sockets;
  assert.deepEqual(socket.pinned, [null, addresses[0], 6]);
  assert.equal(socket.target.href, url);
  assert.equal(socket.options.servername, host);
  assert.equal(socket.options.agent, false);
  assert.equal(socket.options.rejectUnauthorized, true);
  assert.equal(socket.options.method, 'POST');
  const before = lookups.mock.callCount();
  addresses = ['127.0.0.1'];
  api.publish('a', 'job_1');
  await api.flush();
  assert.equal(lookups.mock.callCount(), before + 1);
  assert.equal(request.mock.callCount(), 1);
  f.time += 5000;
  addresses = ['8.8.8.8'];
  await api.flush();
  assert.deepEqual(sockets[1].pinned, [null, addresses[0], 4]);
});
