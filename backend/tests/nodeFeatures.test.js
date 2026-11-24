const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { test } = require('node:test');
const { spawn } = require('node:child_process');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs/promises');
const contentDisposition = require('content-disposition');
const yaml = require('yaml');
const { parseCountryCode, applyCountryFlag, lookupCountryCode } = require('../nodeLocation');
const { parseUri } = require('../parser');
const { generateNodeShare, generateBase64Subscription } = require('../generator');
const tester = require('../tester');

const jpFlag = '\u{1f1ef}\u{1f1f5}';
const usFlag = '\u{1f1fa}\u{1f1f8}';

test('parses the actual provider response shapes and replaces an existing flag', () => {
  assert.equal(parseCountryCode('cloudflare', 'colo=LAX\r\nloc=CN\r\ntls=TLSv1.3\r\n'), 'CN');
  assert.equal(parseCountryCode('ip.sb', { country_code: 'JP' }), 'JP');
  assert.equal(parseCountryCode('ip-api', { status: 'success', countryCode: 'US' }), 'US');
  assert.equal(parseCountryCode('ip-api', { status: 'fail', countryCode: 'US' }), null);
  assert.equal(parseCountryCode('cloudflare', 'loc=XX'), null);
  assert.equal(parseCountryCode('cloudflare', 'loc=T1'), null);
  assert.equal(applyCountryFlag(`${usFlag} Example`, 'JP'), `${jpFlag} Example`);
  assert.equal(applyCountryFlag(`${jpFlag} Example`, 'JP'), `${jpFlag} Example`);
});

test('location requests use the authenticated local tunnel and never fall back to a direct request', async t => {
  const proxy = http.createServer();
  t.after(() => proxy.close());
  const authorizations = [];
  proxy.on('connect', (request, socket) => {
    authorizations.push([request.url, request.headers['proxy-authorization']]);
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    socket.once('data', () => {
      const body = JSON.stringify({ status: 'success', countryCode: 'JP' });
      socket.end(`HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
    });
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const port = proxy.address().port;
  assert.equal(await lookupCountryCode('ip-api', { port, username: 'geo-1', password: 'secret' }), 'JP');
  assert.deepEqual(authorizations, [['ip-api.com:80', `Basic ${Buffer.from('geo-1:secret').toString('base64')}`]]);
  proxy.close();
  await once(proxy, 'close');
  assert.equal(await lookupCountryCode('ip-api', { port, username: 'geo-1', password: 'secret' }), null);
});

test('only successful, unlocated nodes query location; lookup failure leaves the name and test status intact', async t => {
  const proxy = http.createServer();
  t.after(() => proxy.close());
  let requests = 0;
  proxy.on('connect', (request, socket) => {
    const countryCode = ++requests === 1 ? 'JP' : 'XX';
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    socket.once('data', () => {
      const body = JSON.stringify({ status: 'success', countryCode });
      socket.end(`HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
    });
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const port = proxy.address().port;
  const usedConfig = [];
  const ports = [port === 1 ? 2 : 1, port];
  t.mock.method(tester, 'ensureTempDir', () => {});
  t.mock.method(tester, 'getFreePort', async () => ports.shift());
  t.mock.method(tester, 'startMihomoWithNodes', async (nodes, options) => {
    usedConfig.push(options.locationProxy);
    return { ok: true };
  });
  t.mock.method(tester, 'testSingleProxyWithRetry', async name => ({ delay: name === 'Offline' ? -1 : 100 }));
  const results = await tester.testNodes([
    { id: 'one', name: `${usFlag} First` }, { id: 'two', name: 'Offline' },
    { id: 'three', name: 'Unresolved' }, { id: 'four', name: `${jpFlag} Known`, countryCode: 'JP' }
  ], { locationProvider: 'ip-api', concurrency: 1 });
  assert.equal(usedConfig[0].users.size, 4);
  assert.equal(requests, 2);
  assert.deepEqual(results.map(r => [r.name, r.status, r.countryCode]), [
    [`${jpFlag} First`, 'alive', 'JP'], ['Offline', 'failed', undefined],
    ['Unresolved', 'alive', undefined], [`${jpFlag} Known`, 'alive', undefined]
  ]);
});

test('standard share links round-trip credentials, network options, and flagged names', () => {
  const base = { name: `${jpFlag} ${String.fromCodePoint(0x8282, 0x70b9)}`, server: 'proxy.example', port: 443 };
  const cases = [
    { type: 'ss', cipher: 'aes-128-gcm', password: 'with:punctuation%', server: '2001:db8::1', plugin: 'v2ray-plugin', 'plugin-opts': { tls: true, host: 'a=b%' } },
    { type: 'ss', cipher: '2022-blake3-aes-128-gcm', password: 'abc+=/:' },
    { type: 'ssr', cipher: 'aes-128-cfb', password: 'secret', protocol: 'auth_sha1_v4', obfs: 'plain', 'protocol-param': 'example' },
    { type: 'vmess', uuid: 'sample-uuid', network: 'grpc', 'grpc-opts': { 'grpc-service-name': 'test/service' }, tls: true, 'skip-cert-verify': false },
    { type: 'vless', uuid: 'sample-uuid', tls: true, network: 'grpc', 'grpc-opts': { 'grpc-service-name': 'test/service' }, encryption: 'sample', 'client-fingerprint': 'chrome', 'reality-opts': { 'public-key': 'key', 'short-id': 'ab' } },
    { type: 'trojan', password: 'pass:#@%', network: 'ws', 'ws-opts': { path: '/test', headers: { Host: 'example.com' } }, 'skip-cert-verify': false },
    { type: 'tuic', uuid: 'sample-uuid', password: 'pass:#@%', alpn: ['h3'], 'skip-cert-verify': false },
    { type: 'hysteria2', password: 'secret', 'skip-cert-verify': false, obfs: 'salamander', 'obfs-password': 'hello world' },
    { type: 'anytls', password: 'secret', 'idle-session-timeout': 30, 'min-idle-session': 1 },
    { type: 'http', tls: true, username: 'test', password: 'pass:#@%' },
    { type: 'socks5', username: 'test', password: 'pass:#@%' }
  ];
  for (const fields of cases) {
    const source = { ...base, ...fields };
    const result = generateNodeShare(source);
    assert.equal(result.format, 'uri', source.type);
    const parsed = parseUri(result.content);
    for (const [key, value] of Object.entries(source)) assert.deepEqual(parsed?.[key], value, `${source.type}: ${key}`);
  }
});

test('unrepresentable options use a clean single-node Mihomo YAML while Base64 subscriptions still emit existing schemes', () => {
  const source = { type: 'wireguard', name: 'Example', server: 'proxy.example', port: 51820,
    'private-key': 'private', 'public-key': 'public', 'remote-dns-resolve': true };
  const share = generateNodeShare({ ...source, id: 'node1', subId: 'sub1', countryCode: 'US', inCombinedSub: true });
  assert.equal(share.format, 'yaml');
  assert.deepEqual(yaml.parse(share.content), { proxies: [source] });
  const base64 = generateBase64Subscription([source]);
  assert.match(Buffer.from(base64, 'base64').toString(), /^wireguard:\/\//);
});

test('Clash responses expose a UTF-8 filename and copying nodes requires authentication', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sub-hub-api-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const backend = path.join(root, 'backend');
  await fs.cp(path.join(__dirname, '..'), backend, { recursive: true });
  const port = await tester.getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, [path.join(backend, 'server.js')], {
    env: { ...process.env, PORT: String(port), NODE_PATH: path.join(__dirname, '../../node_modules') },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const exit = once(server, 'exit');
  const body = (data, token) => ({
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(data)
  });

  try {
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Server did not start')), 4000);
      server.on('exit', code => { clearTimeout(timeout); reject(new Error(`Server exited: ${code}`)); });
      server.stdout.on('data', data => {
        if (data.toString().includes(baseUrl)) {
          clearTimeout(timeout);
          resolve();
        }
      });
    });
    const { token } = await (await fetch(`${baseUrl}/api/auth/login`, body({ username: 'admin', password: 'admin123456' }))).json();
    const name = String.fromCodePoint(0x6d4b, 0x8bd5);
    const configData = {
      subscriptions: [],
      nodes: [{ id: 'sample', name, type: 'socks5', server: 'proxy.example', port: 1080, inCombinedSub: true }],
      profiles: [{ id: 'profile', token: 'profile-token', name, enabled: true }]
    };
    assert.equal((await fetch(`${baseUrl}/api/system/config/import`, body({ configData, mode: 'overwrite' }, token))).status, 200);
    for (const [format, extension] of [['clash', 'yaml'], ['base64', 'txt']]) {
      const profile = await fetch(`${baseUrl}/sub/profile-token?format=${format}`);
      assert.equal(profile.status, 200);
      const header = profile.headers.get('content-disposition');
      assert.ok(header.includes(`filename="subscription.${extension}"; filename*=UTF-8''`));
      assert.equal(contentDisposition.parse(header).parameters.filename, `${name}.${extension}`);
    }
    const shareUrl = `${baseUrl}/api/nodes/sample/share`;
    assert.equal((await fetch(shareUrl)).status, 401);
    const share = await fetch(shareUrl, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(share.status, 200);
    assert.equal(share.headers.get('cache-control'), 'no-store');
    assert.equal(parseUri((await share.json()).content).name, name);
  } finally {
    server.kill();
    await exit;
  }
});

test('refreshing an existing subscription enables location lookups only while nodes lack a region', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sub-hub-refresh-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const backend = path.join(root, 'backend');
  await fs.cp(path.join(__dirname, '..'), backend, { recursive: true });

  const script = `
    const assert = require('node:assert/strict');
    const { once, EventEmitter } = require('node:events');
    const { applyCountryFlag } = require('./backend/nodeLocation');
    const db = require('./backend/db');
    const tester = require('./backend/tester');
    const fetcher = require('./backend/fetcher');
    const sub = db.addSubscription({ name: 'Existing', url: 'https://example.test/sub', ip: 'example.test' });
    db.updateSettings({ nodeLocationProvider: 'ip.sb' });
    db.setSubscriptionNodes(sub.id, [{
      id: 'old', name: 'Known', type: 'socks5', server: 'known.example', port: 1080, countryCode: 'US'
    }]);
    const upstream = [
      'socks5://known.example:1080#Known',
      'socks5://new.example:1080#New'
    ];
    require('axios').get = async () => ({ data: upstream.join('\\n') });
    const lookups = [];
    tester.testNodes = async (nodes, { locationProvider }) => {
      lookups.push(locationProvider);
      return nodes.map(node => {
        const result = { id: node.id, status: 'alive', delay: 50, inCombinedSub: true };
        if (!node.countryCode && locationProvider) {
          result.countryCode = 'JP';
          result.name = applyCountryFlag(node.name, 'JP');
        }
        return result;
      });
    };
    const events = new EventEmitter();
    fetcher.setBroadcast((type, payload) => events.emit(type, payload));
    (async () => {
      for (const [index, options] of [{}, { auto: true }, {}].entries()) {
        if (index === 1) upstream.push('socks5://later.example:1080#Later');
        const completed = once(events, 'test_completed');
        assert.equal((await fetcher.fetchSubscription(sub.id, options)).success, true);
        await completed;
        const expected = [['US', applyCountryFlag('Known', 'US')], ['JP', applyCountryFlag('New', 'JP')]];
        if (index >= 1) expected.push(['JP', applyCountryFlag('Later', 'JP')]);
        assert.deepEqual(db.getNodes({ subId: sub.id }).map(n => [n.countryCode, n.name]), expected);
      }
      assert.deepEqual(lookups, ['ip.sb', 'ip.sb', null]);
      console.log('refresh assertions passed');
    })().catch(err => { console.error(err); process.exitCode = 1; });
  `;
  const child = spawn(process.execPath, ['-e', script], {
    cwd: root,
    env: { ...process.env, NODE_PATH: path.join(__dirname, '../../node_modules') },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 10000
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', text => { stdout += text; });
  child.stderr.setEncoding('utf8').on('data', text => { stderr += text; });
  const [code] = await once(child, 'close');
  assert.equal(code, 0, stderr);
  assert.match(stdout, /refresh assertions passed/);
});
