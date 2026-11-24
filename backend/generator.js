const yaml = require('yaml');
const { formatNodeUri } = require('./nodeShare');

// Rule-providers definitions based on Loyalsoldier/clash-rules
const DEFAULT_LOYAL_RULE_PROVIDERS = (baseUrl) => ({
  reject: {
    type: 'http',
    behavior: 'domain',
    url: `${baseUrl}/reject.txt`,
    path: './ruleset/reject.yaml',
    interval: 86400
  },
  icloud: {
    type: 'http',
    behavior: 'domain',
    url: `${baseUrl}/icloud.txt`,
    path: './ruleset/icloud.yaml',
    interval: 86400
  },
  apple: {
    type: 'http',
    behavior: 'domain',
    url: `${baseUrl}/apple.txt`,
    path: './ruleset/apple.yaml',
    interval: 86400
  },
  google: {
    type: 'http',
    behavior: 'domain',
    url: `${baseUrl}/google.txt`,
    path: './ruleset/google.yaml',
    interval: 86400
  },
  proxy: {
    type: 'http',
    behavior: 'domain',
    url: `${baseUrl}/proxy.txt`,
    path: './ruleset/proxy.yaml',
    interval: 86400
  },
  direct: {
    type: 'http',
    behavior: 'domain',
    url: `${baseUrl}/direct.txt`,
    path: './ruleset/direct.yaml',
    interval: 86400
  },
  private: {
    type: 'http',
    behavior: 'domain',
    url: `${baseUrl}/private.txt`,
    path: './ruleset/private.yaml',
    interval: 86400
  },
  gfw: {
    type: 'http',
    behavior: 'domain',
    url: `${baseUrl}/gfw.txt`,
    path: './ruleset/gfw.yaml',
    interval: 86400
  },
  'tld-not-cn': {
    type: 'http',
    behavior: 'domain',
    url: `${baseUrl}/tld-not-cn.txt`,
    path: './ruleset/tld-not-cn.yaml',
    interval: 86400
  },
  telegramcidr: {
    type: 'http',
    behavior: 'ipcidr',
    url: `${baseUrl}/telegramcidr.txt`,
    path: './ruleset/telegramcidr.yaml',
    interval: 86400
  },
  cncidr: {
    type: 'http',
    behavior: 'ipcidr',
    url: `${baseUrl}/cncidr.txt`,
    path: './ruleset/cncidr.yaml',
    interval: 86400
  },
  lancidr: {
    type: 'http',
    behavior: 'ipcidr',
    url: `${baseUrl}/lancidr.txt`,
    path: './ruleset/lancidr.yaml',
    interval: 86400
  },
  applications: {
    type: 'http',
    behavior: 'classical',
    url: `${baseUrl}/applications.txt`,
    path: './ruleset/applications.yaml',
    interval: 86400
  }
});

const DEFAULT_LOYAL_RULES = [
  'RULE-SET,applications,DIRECT',
  'RULE-SET,private,DIRECT',
  'RULE-SET,reject,REJECT',
  'RULE-SET,icloud,DIRECT',
  'RULE-SET,apple,DIRECT',
  'RULE-SET,google,PROXY',
  'RULE-SET,proxy,PROXY',
  'RULE-SET,direct,DIRECT',
  'RULE-SET,lancidr,DIRECT,no-resolve',
  'RULE-SET,cncidr,DIRECT,no-resolve',
  'RULE-SET,telegramcidr,PROXY,no-resolve',
  'GEOIP,LAN,DIRECT,no-resolve',
  'GEOIP,CN,DIRECT,no-resolve',
  'MATCH,漏网之鱼'
];

/**
 * Filter nodes according to profile policy
 */
function filterNodes(nodes, profile) {
  let result = [...nodes];

  // 0. Only include nodes that are flagged as inCombinedSub (默认只纳入整合状态为 true 的节点)
  if (profile.onlyCombinedSub !== false) {
    result = result.filter(n => n.inCombinedSub === true);
  }

  // 1. Only alive filter
  if (profile.onlyAlive) {
    result = result.filter(n => n.delay && n.delay > 0);
  }

  // 2. Max delay filter
  if (profile.maxDelay && profile.maxDelay > 0) {
    result = result.filter(n => n.delay && n.delay > 0 && n.delay <= profile.maxDelay);
  }

  // 3. Protocol filter
  if (profile.protocolFilter && profile.protocolFilter.length > 0) {
    result = result.filter(n => profile.protocolFilter.includes(n.type));
  }

  // 4. Keyword include
  if (profile.keywordInclude && profile.keywordInclude.trim()) {
    const kwList = profile.keywordInclude.split('|').map(k => k.trim().toLowerCase()).filter(Boolean);
    if (kwList.length > 0) {
      result = result.filter(n => {
        const name = (n.name || '').toLowerCase();
        return kwList.some(k => name.includes(k));
      });
    }
  }

  // 5. Keyword exclude
  if (profile.keywordExclude && profile.keywordExclude.trim()) {
    const kwList = profile.keywordExclude.split('|').map(k => k.trim().toLowerCase()).filter(Boolean);
    if (kwList.length > 0) {
      result = result.filter(n => {
        const name = (n.name || '').toLowerCase();
        return !kwList.some(k => name.includes(k));
      });
    }
  }

  return result;
}

/**
 * Ensure proxy names are strictly unique to avoid Clash parser rejection
 */
function ensureUniqueProxyNames(nodes) {
  const nameCount = new Map();
  return nodes.map(n => {
    let name = (n.name || 'Proxy').trim();
    if (!nameCount.has(name)) {
      nameCount.set(name, 1);
      return { ...n, name };
    } else {
      const count = nameCount.get(name) + 1;
      nameCount.set(name, count);
      return { ...n, name: `${name} (${count})` };
    }
  });
}

/**
 * Generate full Clash/Mihomo YAML subscription
 */
function generateClashSubscription(rawNodes, profile = {}) {
  const nodes = ensureUniqueProxyNames(rawNodes);
  const proxyNames = nodes.map(n => n.name);

  // Fallback if no proxies
  if (proxyNames.length === 0) {
    proxyNames.push('DIRECT');
  }

  const cleanProxies = nodes.map(cleanProxy);

  const baseUrl = (profile.ruleProviderUrl || 'https://raw.githubusercontent.com/Loyalsoldier/clash-rules/release').replace(/\/+$/, '');

  const proxyGroups = [
    {
      name: 'PROXY',
      type: 'select',
      proxies: ['自动选择', '故障转移', '负载均衡', 'DIRECT', ...proxyNames]
    },
    {
      name: '自动选择',
      type: 'url-test',
      url: 'http://www.gstatic.com/generate_204',
      interval: 300,
      tolerance: 50,
      proxies: [...proxyNames]
    },
    {
      name: '故障转移',
      type: 'fallback',
      url: 'http://www.gstatic.com/generate_204',
      interval: 300,
      proxies: [...proxyNames]
    },
    {
      name: '负载均衡',
      type: 'load-balance',
      url: 'http://www.gstatic.com/generate_204',
      interval: 300,
      strategy: 'consistent-hashing',
      proxies: [...proxyNames]
    },
    {
      name: '漏网之鱼',
      type: 'select',
      proxies: ['PROXY', 'DIRECT']
    }
  ];

  const config = {
    port: 7890,
    'socks-port': 7891,
    'mixed-port': 7892,
    'allow-lan': true,
    mode: 'rule',
    'log-level': 'info',
    'external-controller': '127.0.0.1:9090',
    dns: {
      enable: true,
      ipv6: false,
      'default-nameserver': ['223.5.5.5', '119.29.29.29'],
      'enhanced-mode': 'fake-ip',
      'fake-ip-range': '198.18.0.1/16',
      nameserver: [
        'https://doh.pub/dns-query',
        'https://dns.alidns.com/dns-query'
      ],
      fallback: [
        'https://doh.dns.sb/dns-query',
        'https://dns.cloudflare.com/dns-query',
        'https://dns.google/dns-query'
      ],
      'fallback-filter': {
        geoip: true,
        ipcidr: ['240.0.0.0/4', '0.0.0.0/32']
      }
    },
    proxies: cleanProxies,
    'proxy-groups': proxyGroups
  };

  if (profile.enableLoyalRules !== false) {
    config['rule-providers'] = DEFAULT_LOYAL_RULE_PROVIDERS(baseUrl);
    config.rules = DEFAULT_LOYAL_RULES;
  } else {
    config.rules = [
      'MATCH,PROXY'
    ];
  }

  return yaml.stringify(config);
}

/**
 * Generate Base64 plain nodes subscription (for v2rayN, Shadowrocket, etc.)
 */
function cleanProxy(node) {
  const { id, subId, delay, status, lastTestTime, createTime, checked, inCombinedSub, retriesUsed, countryCode, ...proxy } = node;
  if (proxy.port) proxy.port = parseInt(proxy.port, 10);
  if (proxy.alterId !== undefined) proxy.alterId = parseInt(proxy.alterId, 10);
  return proxy;
}

function generateNodeShare(node) {
  const proxy = cleanProxy(node);
  const uri = formatNodeUri(proxy);
  return uri ? { format: 'uri', content: uri } : { format: 'yaml', content: yaml.stringify({ proxies: [proxy] }) };
}

function generateBase64Subscription(nodes) {
  const lines = nodes.map(node => formatNodeUri(node, { legacy: true })).filter(Boolean);
  return Buffer.from(lines.join('\n')).toString('base64');
}

module.exports = {
  filterNodes,
  generateClashSubscription,
  generateBase64Subscription,
  generateNodeShare
};
