import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once, EventEmitter } from 'node:events';
import { connect, createServer } from 'node:net';
import http from 'node:http';
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { parseConfig } from '../src/config.mjs';
import * as relay from '../src/relay.mjs';
import { serve } from '../src/server.mjs';
import { startTlsProxy } from '../src/tls.mjs';
import { hash, secret } from '../src/store.mjs';

const A = '127.0.0.1', B = '::1';
const header = 'x-real-ip';
const spoof = n => ({ [header]: '192.0.2.' + n, forwarded: 'for=192.0.2.' + n, 'x-forwarded-for': '192.0.2.' + n });
function certificate(t) {
  const dir = mkdtempSync(join(tmpdir(), 'limits-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const key = join(dir, 'key'), cert = join(dir, 'cert');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
    '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'ignore' });
  return { cert: readFileSync(cert), key: readFileSync(key) };
}
async function fixture(t, mode, limits = {}) {
  const listener = createServer().listen(0, '::'); await once(listener, 'listening');
  const { port } = listener.address(); await new Promise(r => listener.close(r));
  const local = mode === 'tls' || mode === 'lan';
  const development = mode === 'direct';
  const publicOrigin = local ? (mode === 'lan' ? 'http' : 'https') + '://192.168.1.1:' + port
    : development ? 'http://localhost' : 'https://localhost';
  const config = parseConfig({ publicOrigin, local, development, trustedLocalTlsProxy: !development, allowedClientOrigins: [publicOrigin],
    listen: (mode === 'tls' ? '192.168.1.1' : mode === 'lan' ? '[::]' : A) + ':' + port, dataDir: '.', ...limits });
  const capability = secret(), room = hash(capability);
  const tls = ['edge', 'tls'].includes(mode) ? certificate(t) : undefined;
  // 测试用双栈监听器把两条真实回环路径分别作为 A、B。
  if (local || mode === 'direct') config.listenHost = '::';
  const backend = await serve(config, { enroll: code => code === 'ok' && { room }, room: () => ({ max_channels: 2 }) },
    undefined, () => {}, config.localTls ? tls : undefined);
  t.after(backend.close);
  const edge = mode === 'edge' && await startTlsProxy({ publicOrigin, upstreamPort: port, host: '::', port: 0, ...tls, limits: config });
  if (edge) t.after(edge.close);
  const options = (host, headers) => ({ host, port: edge?.port ?? port, agent: false, headers: { host: config.publicHost, ...headers },
    ...(tls && { ca: tls.cert, servername: 'localhost' }) });
  const get = (host, headers, enroll = false) => new Promise((resolve, reject) => {
    const req = (tls ? https : http).request({ ...options(host, { 'content-type': 'application/json', ...headers }),
      method: enroll ? 'POST' : 'GET', path: enroll ? '/enroll' : '/healthz' }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject); req.end(enroll ? '{"code":"ok"}' : undefined);
  });
  async function ws(host, headers, control = false) {
    const target = control ? backend.loopbackPort ?? port : edge?.port ?? port;
    const url = (tls && !control ? 'wss://' : 'ws://') + (host === B ? '[::1]' : host) + ':' + target;
    const socket = new WebSocket(url + '/remote/socket', options(host, headers));
    t.after(() => socket.terminate()); await once(socket, 'open');
    if (control) {
      socket.send(JSON.stringify({ protocol: 'areal.relay.v1', role: 'host', capability, room }));
      assert.equal(JSON.parse((await once(socket, 'message'))[0]).type, 'ready');
    }
    return socket;
  }
  return { port, get, ws };
}

for (const mode of ['direct', 'edge']) test(mode + ' isolates enrollment before global budget despite spoofed headers', async t => {
  const { get } = await fixture(t, mode, { enrollPerSecond: 3, enrollPerSecondPerIp: 1 });
  assert.equal(await get(A, spoof(1), true), 201);
  for (let i = 2; i <= 6; i++) assert.equal(await get(A, spoof(i), true), 429);
  assert.equal(await get(B, spoof(1), true), 201);
});
for (const mode of ['lan', 'tls', 'edge']) test(mode + ' limits HTTP and pending by socket IP and preserves Host', async t => {
  const { get, ws } = await fixture(t, mode, { requestsPerSecondPerIp: 3, maxPendingPerIp: 1 });
  assert.equal(await get(A, spoof(1)), 200);
  await ws(A, spoof(2));
  await assert.rejects(ws(A, spoof(3)), /403|429|hang up/);
  await ws(B, spoof(1));
  if (mode !== 'lan') await ws(A, {}, true);
  for (let i = 4; i < 8; i++) await get(A, spoof(i));
  assert.equal(await get(A, spoof(8)), 429);
  assert.equal(await get(B, spoof(1)), 200);
});
test('trusted proxy validates one canonical address and charges upgrades per IP first', async t => {
  const { get, ws } = await fixture(t, 'proxy', { upgradePerSecond: 3, upgradePerSecondPerIp: 1 });
  for (const value of ['invalid', 'fe80::1%lo0', '192.0.2.1, 192.0.2.2', [A, B]]) assert.equal(await get(A, { [header]: value }), 429);
  await ws(A, spoof(1));
  for (let i = 0; i < 4; i++) await assert.rejects(ws(A, { [header]: '::ffff:c000:201' }), /403/);
  await ws(A, spoof(2)); await ws(A, {}, true);
});
test('pending timeout and close each return exactly one slot, retaining the other peer', async t => {
  const { ws } = await fixture(t, 'proxy', { maxPending: 2, maxPendingPerIp: 1, handshakeTimeoutMs: 300 });
  const first = await ws(A, spoof(1));
  await assert.rejects(ws(A, spoof(1)), /403/);
  assert.equal(JSON.parse((await once(first, 'message'))[0]).code, 'TIMEOUT');
  await once(first, 'close');
  const second = await ws(A, spoof(1));
  await assert.rejects(ws(A, spoof(1)), /403/);
  await ws(A, spoof(2));
  await assert.rejects(ws(A, spoof(3)), /403/);
  await assert.rejects(ws(A, spoof(1)), /403/);
  second.close(); await once(second, 'close'); await ws(A, spoof(1));
});
test('slow headers and failed upgrade restore both TCP limits exactly once', { timeout: 15000 }, async t => {
  const { port, ws, get } = await fixture(t, 'lan', { maxConnections: 2, maxConnectionsPerIp: 1 });
  const slow = connect(port, A); await once(slow, 'connect'); slow.write('GET / HTTP/1.1\r\n');
  await assert.rejects(get(A), /reset|hang up/i);
  await ws(B); await once(slow, 'close');
  const bad = connect(port, A); await once(bad, 'connect');
  bad.end('GET /remote/socket HTTP/1.1\r\nHost: 192.168.1.1:' + port + '\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
  let response = ''; bad.on('data', b => response += b); await once(bad, 'close'); assert.match(response, /400/);
  await ws(A); await assert.rejects(get(A), /reset|hang up/i);
});
test('address table is bounded under churn and preserves active leases', () => {
  const table = relay.ipLimits({ maxConnectionsPerIp: 1 });
  const socket = remoteAddress => Object.assign(new EventEmitter(), { remoteAddress });
  const pinned = socket(A); assert.ok(table.connect(pinned));
  for (let i = 1; i <= 4096; i++) {
    const s = socket('2001:db8::' + i.toString(16)); assert.ok(table.connect(s)); s.emit('close');
  }
  assert.ok(table.size <= 1024); assert.ok(!table.connect(socket(A)));
  pinned.emit('close'); assert.ok(table.connect(socket(A)));
});
test('both deployments enable early address limits and a single authoritative header', () => {
  const nginx = readFileSync('deploy/nginx.example.conf', 'utf8');
  assert.ok(nginx.includes("limit_req_zone $binary_remote_addr zone=requests:1m rate=50r/s;"));
  assert.ok(nginx.includes("limit_conn_zone $binary_remote_addr zone=connections:1m;"));
  assert.match(nginx, /limit_conn connections 32;/);
  assert.match(nginx, /limit_req zone=requests burst=50 nodelay;/);
  for (const key of ['Forwarded', 'X-Forwarded-For']) assert.ok(nginx.includes('proxy_set_header ' + key + ' "";'));
  assert.ok(nginx.includes('proxy_set_header X-Real-IP $remote_addr;'));
  const script = readFileSync('deploy/managed-install.sh', 'utf8');
  const js = script.split("config.json\" <<'JS'\n")[1].split('\nJS')[0];
  const cfg = JSON.parse(execFileSync(process.execPath, ['-', 'https://localhost'], { input: js }));
  assert.equal(cfg.trustedLocalTlsProxy, true); assert.equal(cfg.requestsPerSecondPerIp, 50); assert.equal(cfg.maxConnectionsPerIp, 32);
});

test('full table retains live rates only until the next window, even without a new HTTP request', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const table = relay.ipLimits({ maxConnectionsPerIp: 1 });
  const make = remoteAddress => Object.assign(new EventEmitter(), { remoteAddress });
  const active = make(A); table.connect(active);
  for (let i = 0; i < 4096; i++) {
    const socket = make('2001:db8::' + i.toString(16));
    const entry = table.connect(socket);
    if (entry) { entry.requests++; socket.emit('close'); }
  }
  assert.equal(table.size, 1024); assert.ok(!table.connect(make(B)));
  t.mock.timers.tick(1000);
  assert.ok(table.connect(make(B))); assert.equal(table.size, 2); assert.ok(!table.connect(make(A)));
});

test('managed TLS proxy filters headers and limits connections and requests before reaching upstream', async t => {
  const tls = certificate(t);
  const seen = [];
  const upstream = http.createServer((req, res) => { seen.push(req.headers); res.end(); }).listen(0, A);
  await once(upstream, 'listening'); t.after(() => upstream.close());
  const edge = await startTlsProxy({ publicOrigin: 'https://localhost', upstreamPort: upstream.address().port,
    host: '::', port: 0, ...tls, limits: { maxConnectionsPerIp: 1, requestsPerSecondPerIp: 1 } });
  t.after(edge.close);
  const probe = host => new Promise((resolve, reject) => {
    const req = https.get({ host, port: edge.port, agent: false, servername: 'localhost', ca: tls.cert,
      headers: { host: 'localhost', ...spoof(1) } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
  });
  const slow = connect(edge.port, A); await once(slow, 'connect');
  await assert.rejects(probe(A), /reset|hang up|disconnected/i);
  assert.equal(await probe(B), 200); assert.equal(await probe(B), 429);
  assert.equal(seen.length, 1); assert.equal(seen[0][header], B);
  assert.equal(seen[0].forwarded, undefined); assert.equal(seen[0]['x-forwarded-for'], undefined);
  slow.destroy();
});

test('untrusted peers cannot switch addresses and their rejected requests leave the global budget intact', () => {
  const limits = relay.ipLimits({ trustedLocalTlsProxy: true, maxConnectionsPerIp: 1, requestsPerSecondPerIp: 50 });
  const socket = remoteAddress => Object.assign(new EventEmitter(), { remoteAddress });
  const a = socket('192.0.2.8');
  const ip = limits.connect(a);
  for (let i = 1; i <= 250; i++) {
    const peer = limits.peer({ socket: a, headers: spoof(i) });
    assert.equal(peer, ip); assert.equal(limits.request(peer), i <= 50);
  }
  for (let i = 1; i <= 3; i++) {
    const peer = limits.peer({ socket: socket(A), headers: spoof(i) });
    for (let j = 0; j < 50; j++) assert.ok(limits.request(peer));
  }
  assert.ok(!limits.request(limits.peer({ socket: socket(A), headers: spoof(4) })));
});

test('proxy connection caps survive rejected upgrades, WS error and abrupt close', async t => {
  const { ws, get } = await fixture(t, 'proxy', { maxConnections: 3, maxConnectionsPerIp: 1, maxPending: 3 });
  const a = await ws(A, spoof(1));
  assert.equal(await get(A, spoof(1)), 429);
  const b = await ws(A, spoof(2));
  a.send(Buffer.from([0xff]), { binary: false }); assert.equal((await once(a, 'close'))[0], 1007);
  const replacement = await ws(A, spoof(1));
  await assert.rejects(ws(A, spoof(1)), /403/);
  const other = await ws(A, spoof(3));
  await assert.rejects(get(A, spoof(4)), /reset|hang up/i);
  other.terminate(); await once(other, 'close');
  await ws(A, spoof(3));
  assert.equal(b.readyState, WebSocket.OPEN); assert.equal(replacement.readyState, WebSocket.OPEN);
});
