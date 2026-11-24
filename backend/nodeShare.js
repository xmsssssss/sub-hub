const TRANSPORT_FIELDS = {
  ws: ['path', 'headers'],
  grpc: ['grpc-service-name'],
  h2: ['host', 'path']
};
const LINK_FIELDS = {
  vmess: ['uuid', 'alterId', 'cipher', 'network', 'tls', 'servername', 'ws-opts', 'grpc-opts', 'h2-opts'],
  vless: ['uuid', 'flow', 'encryption', 'network', 'tls', 'servername', 'client-fingerprint', 'reality-opts', 'ws-opts', 'grpc-opts'],
  trojan: ['password', 'sni', 'network', 'ws-opts', 'grpc-opts'],
  ss: ['cipher', 'password', 'plugin', 'plugin-opts'],
  ssr: ['cipher', 'password', 'protocol', 'protocol-param', 'obfs', 'obfs-param'],
  hysteria2: ['password', 'auth', 'sni', 'obfs', 'obfs-password', 'alpn'],
  hysteria: ['password', 'auth', 'sni', 'up', 'down', 'protocol', 'obfs', 'alpn'],
  anytls: ['password', 'sni', 'client-fingerprint', 'alpn', 'idle-session-check-interval', 'idle-session-timeout', 'min-idle-session'],
  tuic: ['uuid', 'password', 'sni', 'alpn', 'congestion-controller', 'udp-relay-mode'],
  socks5: ['username', 'password'],
  http: ['username', 'password', 'tls']
};

function hasOnlyFields(value, keys) {
  return Object.keys(value || {}).every(key => keys.includes(key));
}

function canUseLink(node) {
  if (!Object.hasOwn(LINK_FIELDS, node.type)) return false;
  const fields = LINK_FIELDS[node.type];
  if (!hasOnlyFields(node, ['name', 'type', 'server', 'port', 'udp', 'skip-cert-verify', ...fields])) return false;
  if (node.udp === false) return false;
  if (node['skip-cert-verify'] === true && ['ss', 'ssr', 'http', 'socks5'].includes(node.type)) return false;
  if (node.type === 'vmess' && node.network && !['tcp', 'ws', 'grpc', 'h2'].includes(node.network)) return false;
  if (['vless', 'trojan'].includes(node.type) && node.network && !['tcp', 'ws', 'grpc'].includes(node.network)) return false;
  if (node['reality-opts'] && (!node.tls || !hasOnlyFields(node['reality-opts'], ['public-key', 'short-id']))) return false;
  if (node.type === 'ss') {
    if (!node.plugin && node['plugin-opts']) return false;
    if (node.plugin && (node.plugin.includes(';') || !Object.entries(node['plugin-opts'] || {}).every(
      ([key, value]) => !/[;=]/.test(key) && (value === true || typeof value === 'string' && !value.includes(';'))
    ))) return false;
  }
  if (node.type === 'ssr' && String(node.server).includes(':')) return false;
  for (const [transport, fields] of Object.entries(TRANSPORT_FIELDS)) {
    const options = node[`${transport}-opts`];
    if (options && (node.network !== transport || !hasOnlyFields(options, fields))) return false;
  }
  if (!hasOnlyFields(node['ws-opts']?.headers, ['Host', 'host'])) return false;
  if (Array.isArray(node['h2-opts']?.host) && node['h2-opts'].host.length > 1) return false;
  return true;
}

function queryOptions(params, fields) {
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined && value !== null && value !== '') params.set(key, Array.isArray(value) ? value.join(',') : String(value));
  }
}

function vmessLink(node) {
  const ws = node['ws-opts'];
  const h2 = node['h2-opts'];
  const host = ws?.headers?.Host || ws?.headers?.host || (Array.isArray(h2?.host) ? h2.host[0] : h2?.host) || '';
  const payload = {
    v: '2', ps: node.name, add: node.server, port: node.port, id: node.uuid, aid: node.alterId || 0,
    scy: node.cipher || 'auto', net: node.network || 'tcp', type: 'none', host,
    path: ws?.path || node['grpc-opts']?.['grpc-service-name'] || h2?.path || '',
    tls: node.tls ? 'tls' : '', sni: node.servername || ''
  };
  if (node['skip-cert-verify'] !== undefined) payload.allowInsecure = Boolean(node['skip-cert-verify']);
  return node.uuid ? `vmess://${Buffer.from(JSON.stringify(payload)).toString('base64')}` : null;
}

function formatNodeUri(node, { legacy = false } = {}) {
  if (typeof node.server !== 'string' || !node.server || !Number.isInteger(Number(node.port)) || node.port < 1 || node.port > 65535 || (!legacy && !canUseLink(node))) return null;
  const host = node.server.includes(':') && !node.server.startsWith('[') ? `[${node.server}]` : node.server;
  const authority = `${host}:${node.port}`;
  const name = encodeURIComponent(Buffer.from(String(node.name || node.type)).toString('utf8'));
  const encode = value => encodeURIComponent(Buffer.from(String(value ?? '')).toString('utf8'));
  const params = new URLSearchParams();
  const link = (scheme, auth = '') => `${scheme}://${auth ? `${auth}@` : ''}${authority}${params.size ? '?' + params : ''}#${name}`;
  const insecure = node['skip-cert-verify'] === undefined ? null : Number(Boolean(node['skip-cert-verify']));
  const transport = {
    type: node.network,
    path: node['ws-opts']?.path,
    host: node['ws-opts']?.headers?.Host || node['ws-opts']?.headers?.host,
    serviceName: node['grpc-opts']?.['grpc-service-name']
  };

  switch (node.type) {
    case 'vmess':
      return vmessLink(node);
    case 'vless':
      queryOptions(params, {
        ...transport, encryption: node.encryption || 'none', flow: node.flow, sni: node.servername,
        security: node.tls ? (node['reality-opts'] ? 'reality' : 'tls') : 'none',
        pbk: node['reality-opts']?.['public-key'], sid: node['reality-opts']?.['short-id'],
        fp: node['client-fingerprint'], allowInsecure: insecure
      });
      return node.uuid ? link('vless', encode(node.uuid)) : null;
    case 'trojan':
      queryOptions(params, { ...transport, sni: node.sni, allowInsecure: insecure });
      return node.password ? link('trojan', encode(node.password)) : null;
    case 'ss': {
      if (!node.cipher || node.password === undefined) return null;
      if (node.plugin) {
        const options = Object.entries(node['plugin-opts'] || {}).map(([key, value]) => value === true ? key : `${key}=${value}`);
        params.set('plugin', [node.plugin, ...options].join(';'));
      }
      const auth = String(node.cipher).startsWith('2022-') ? `${encode(node.cipher)}:${encode(node.password)}`
        : Buffer.from(`${node.cipher}:${node.password}`).toString('base64url');
      return `ss://${auth}@${authority}${params.size ? '/?' + params : ''}#${name}`;
    }
    case 'ssr': {
      if (!node.cipher || !node.protocol || !node.obfs || node.password === undefined) return null;
      const b64 = value => Buffer.from(String(value ?? '')).toString('base64url');
      queryOptions(params, { remarks: b64(node.name), obfsparam: b64(node['obfs-param']), protoparam: b64(node['protocol-param']) });
      return `ssr://${b64(`${node.server}:${node.port}:${node.protocol}:${node.cipher}:${node.obfs}:${b64(node.password)}/?${params}`)}`;
    }
    case 'hysteria2':
      queryOptions(params, { sni: node.sni, obfs: node.obfs, 'obfs-password': node['obfs-password'], alpn: node.alpn, insecure });
      return node.password || node.auth ? link('hysteria2', encode(node.password || node.auth)) : null;
    case 'hysteria':
      queryOptions(params, { auth: node.auth || node.password, sni: node.sni, upmbps: node.up, downmbps: node.down, protocol: node.protocol, obfs: node.obfs, alpn: node.alpn, insecure });
      return link('hysteria');
    case 'anytls':
      queryOptions(params, {
        sni: node.sni, alpn: node.alpn, insecure, fp: node['client-fingerprint'],
        'idle-session-check-interval': node['idle-session-check-interval'],
        'idle-session-timeout': node['idle-session-timeout'], 'min-idle-session': node['min-idle-session']
      });
      return node.password ? link('anytls', encode(node.password)) : null;
    case 'tuic':
      queryOptions(params, { sni: node.sni, alpn: node.alpn, congestion_control: node['congestion-controller'], udp_relay_mode: node['udp-relay-mode'], allow_insecure: insecure });
      return node.uuid && node.password ? link('tuic', `${encode(node.uuid)}:${encode(node.password)}`) : null;
    case 'http':
    case 'socks5':
      return link(node.tls ? 'https' : node.type, node.username || node.password ? `${encode(node.username)}:${encode(node.password)}` : '');
    case 'wireguard':
      queryOptions(params, { publickey: node['public-key'], address: [node.ip, node.ipv6].filter(Boolean), presharedkey: node['preshared-key'], mtu: node.mtu, reserved: node.reserved, dns: node.dns, 'allowed-ips': node['allowed-ips'] });
      return node['private-key'] ? link('wireguard', encode(node['private-key'])) : null;
    case 'ssh':
      queryOptions(params, { 'private-key': typeof node['private-key'] === 'string' ? node['private-key'].replace(/\n/g, '\\n') : null, 'private-key-passphrase': node['private-key-passphrase'], 'host-key': node['host-key'], 'host-key-algorithms': node['host-key-algorithms'] });
      return link('ssh', node.password ? `${encode(node.username)}:${encode(node.password)}` : encode(node.username));
    case 'snell':
      queryOptions(params, { psk: node.psk, version: node.version, obfs: node['obfs-opts']?.mode, 'obfs-host': node['obfs-opts']?.host });
      return node.psk ? link('snell') : null;
    case 'mieru':
      queryOptions(params, { transport: node.transport, multiplexing: node.multiplexing, 'port-range': node['port-range'] });
      return link('mieru', `${encode(node.username)}:${encode(node.password)}`);
    default:
      return null;
  }
}

module.exports = { formatNodeUri };
