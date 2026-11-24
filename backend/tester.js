const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const { randomBytes } = require('crypto');
const { spawn } = require('child_process');
const yaml = require('yaml');
const { applyCountryFlag, lookupCountryCode } = require('./nodeLocation');

class MihomoTester {
  constructor() {
    this.activeTasks = new Map();
    this.configDir = path.join(__dirname, '..', 'data', 'temp_mihomo');
    this.mihomoBinary = this.findBinary();
  }

  get isTesting() {
    return this.activeTasks.size > 0;
  }

  getFreePort() {
    return new Promise((resolve, reject) => {
      const srv = net.createServer();
      srv.listen(0, '127.0.0.1', () => {
        const port = srv.address().port;
        srv.close(() => resolve(port));
      });
      srv.on('error', reject);
    });
  }

  findBinary() {
    const isWin = process.platform === 'win32';
    const binName = isWin ? 'mihomo.exe' : 'mihomo';

    // 1. Look in /usr/local/bin or system standard directories
    const usrLocalPath = path.join('/usr/local/bin', binName);
    if (fs.existsSync(usrLocalPath)) return usrLocalPath;

    // 2. Look in root directory of project
    const rootPath = path.join(__dirname, '..', binName);
    if (fs.existsSync(rootPath)) return rootPath;

    // 3. Look in /app directory (Docker container root)
    const appPath = path.join('/app', binName);
    if (fs.existsSync(appPath)) return appPath;

    // 4. Look in backend directory
    const backendPath = path.join(__dirname, binName);
    if (fs.existsSync(backendPath)) return backendPath;

    // 5. Fallback to system PATH
    return binName;
  }

  setBinary(binPath) {
    if (binPath && fs.existsSync(binPath)) {
      this.mihomoBinary = binPath;
      return true;
    }
    return false;
  }

  getBinaryPath() {
    return this.mihomoBinary;
  }

  refreshBinary() {
    this.mihomoBinary = this.findBinary();
    return this.mihomoBinary;
  }

  cleanProxyForMihomo(node) {
    // Clone node and filter out UI-specific fields before feeding into Mihomo yaml
    const p = { ...node };
    delete p.id;
    delete p.subId;
    delete p.delay;
    delete p.status;
    delete p.lastTestTime;
    delete p.createTime;
    delete p.checked;
    delete p.inCombinedSub;
    delete p.retriesUsed;
    delete p.countryCode;

    // Ensure port is int
    if (p.port) p.port = parseInt(p.port, 10);
    // Ensure alterId is int if vmess
    if (p.alterId !== undefined) p.alterId = parseInt(p.alterId, 10);

    return p;
  }

  ensureUniqueNodeNames(nodes) {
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

  ensureTempDir() {
    // 优先使用 /tmp/temp_mihomo 或系统临时目录，避免 Docker volume 目录由于宿主机挂载文件权限 umask 导致不可执行或写锁冲突
    if (process.platform !== 'win32') {
      this.configDir = '/tmp/sub_temp_mihomo';
    }
    if (!fs.existsSync(this.configDir)) {
      fs.mkdirSync(this.configDir, { recursive: true });
    }
  }

  async stopMihomoTask(taskId) {
    const task = this.activeTasks.get(taskId);
    if (task) {
      if (task.proc) {
        try {
          task.proc.kill('SIGTERM');
          await new Promise(r => setTimeout(r, 200));
          task.proc.kill('SIGKILL');
        } catch (e) {}
      }
      try {
        if (task.configFile && fs.existsSync(task.configFile)) {
          fs.unlinkSync(task.configFile);
        }
      } catch (e) {}
      this.activeTasks.delete(taskId);
    }
  }

  async stopMihomo() {
    for (const taskId of Array.from(this.activeTasks.keys())) {
      await this.stopMihomoTask(taskId);
    }
  }

  async startMihomoWithNodes(nodes, { taskId, apiPort, secret, configFile, locationProxy }) {
    this.ensureTempDir();

    const cleanProxies = nodes.map(n => this.cleanProxyForMihomo(n));

    // Mihomo configuration
    const configData = {
      'mixed-port': locationProxy?.port || 0,
      'allow-lan': false,
      mode: 'rule',
      'log-level': 'warning',
      'external-controller': `127.0.0.1:${apiPort}`,
      secret: secret,
      dns: {
        enable: true,
        ipv6: false,
        'enhanced-mode': 'redir-host',
        nameserver: [
          '223.5.5.5',
          '119.29.29.29',
          '114.114.114.114',
          '8.8.8.8'
        ]
      },
      proxies: cleanProxies
    };

    if (locationProxy) {
      // Route each authenticated lookup through its exact tested node, never DIRECT.
      configData.authentication = nodes.map(n => `${locationProxy.users.get(n.id)}:${locationProxy.password}`);
      configData['proxy-groups'] = nodes.map(n => ({ name: locationProxy.users.get(n.id), type: 'select', proxies: [n.name] }));
      configData.rules = [...nodes.map(n => {
        const user = locationProxy.users.get(n.id);
        return `IN-USER,${user},${user}`;
      }), 'MATCH,REJECT'];
    }

    fs.writeFileSync(configFile, yaml.stringify(configData), 'utf8');

    return new Promise((resolve) => {
      let started = false;
      let settled = false;
      let outputBuf = '';
      let timeout = null;
      let healthInterval = null;

      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (timeout) clearTimeout(timeout);
        if (healthInterval) clearInterval(healthInterval);
        resolve(result);
      };

      const getErrorText = () => outputBuf.trim();

      timeout = setTimeout(() => {
        if (!started) {
          finish({
            ok: false,
            error: getErrorText() || '启动超时 (7s 内未收到 Mihomo RESTful API 监听就绪信号)'
          });
        }
      }, 7000);

      try {
        const proc = spawn(this.mihomoBinary, ['-d', this.configDir, '-f', configFile]);
        this.activeTasks.set(taskId, { proc, configFile, apiPort, secret });

        const handleOutput = (str) => {
          outputBuf += str;
          if (str.includes('RESTful API listening at') || str.includes('Initial configuration complete')) {
            if (!started) {
              started = true;
              finish({ ok: true });
            }
          }
        };

        proc.stdout.on('data', d => {
          const str = d.toString();
          if (str.includes('RESTful API listening at') || str.includes('Initial configuration complete')) {
            if (!started) {
              started = true;
              finish({ ok: true });
            }
          } else {
            outputBuf += str;
          }
        });

        proc.stderr.on('data', d => {
          const str = d.toString();
          console.error('[Mihomo stderr]:', str);
          handleOutput(str);
        });

        proc.on('error', err => {
          console.error('[Mihomo] Process spawn error:', err.message);
          outputBuf += err.message;
          if (!started) finish({ ok: false, error: err.message });
        });

        proc.on('exit', (code, signal) => {
          console.warn(`[Mihomo] Task ${taskId} exited with code ${code}, signal ${signal}`);
          if (!started) {
            // 等待输出流冲刷完毕后再返回，确保能拿到内核给出的具体错误原因
            setTimeout(() => {
              finish({
                ok: false,
                error: getErrorText() || `进程启动后异常退出 (退出码: ${code}, 信号: ${signal})`
              });
            }, 150);
          }
          this.activeTasks.delete(taskId);
        });

        // Also polling health check
        healthInterval = setInterval(async () => {
          if (started || settled) {
            clearInterval(healthInterval);
            return;
          }
          const ok = await this.pingApi(apiPort, secret);
          if (ok) {
            started = true;
            finish({ ok: true });
          }
        }, 200);

      } catch (err) {
        finish({ ok: false, error: err.message });
      }
    });
  }

  /**
   * 从内核启动错误中识别当前内核不支持的节点，并返回剔除后的列表
   */
  filterUnsupportedProxies(nodes, errorText) {
    const text = String(errorText || '');
    const badTypes = new Set();
    const badIndexes = new Set();
    let m;

    const typePatterns = [
      /unsupported\s+(?:proxy\s+)?type[:\s]+["']?([a-zA-Z0-9_-]+)/gi,
      /unknown\s+proxy\s+type[:\s]+["']?([a-zA-Z0-9_-]+)/gi,
      /proxy\s+type\s+["']?([a-zA-Z0-9_-]+)["']?\s+(?:is\s+)?not\s+(?:supported|found)/gi
    ];
    typePatterns.forEach(pattern => {
      while ((m = pattern.exec(text)) !== null) {
        badTypes.add(m[1].toLowerCase());
      }
    });

    if (badTypes.size === 0) {
      const indexPattern = /prox(?:y|ies)\s*[\[\(#:]?\s*(\d+)/gi;
      while ((m = indexPattern.exec(text)) !== null) {
        badIndexes.add(parseInt(m[1], 10));
      }
    }

    const remaining = [];
    const removed = [];
    nodes.forEach((node, idx) => {
      const t = (node.type || '').toLowerCase();
      if (badTypes.has(t) || (badTypes.size === 0 && badIndexes.has(idx))) {
        removed.push(node);
      } else {
        remaining.push(node);
      }
    });

    return { remaining, removed };
  }

  pingApi(apiPort, secret) {
    return new Promise(resolve => {
      const req = http.request(`http://127.0.0.1:${apiPort}/version`, {
        headers: { 'Authorization': `Bearer ${secret}` },
        timeout: 1000
      }, res => {
        resolve(res.statusCode === 200);
      });
      req.on('error', () => resolve(false));
      req.on('timeout', () => {
        req.destroy();
        resolve(false);
      });
      req.end();
    });
  }

  testSingleProxyDelay(proxyName, testUrl = 'http://www.gstatic.com/generate_204', timeout = 5000, apiPort = 29090, secret = '') {
    return new Promise(resolve => {
      const encodedName = encodeURIComponent(proxyName);
      const url = `http://127.0.0.1:${apiPort}/proxies/${encodedName}/delay?url=${encodeURIComponent(testUrl)}&timeout=${timeout}`;

      const req = http.request(url, {
        headers: { 'Authorization': `Bearer ${secret}` },
        timeout: timeout + 1500
      }, res => {
        let body = '';
        res.on('data', c => body += c);
        res.on('end', () => {
          if (res.statusCode === 200) {
            try {
              const data = JSON.parse(body);
              if (typeof data.delay === 'number') {
                return resolve(data.delay);
              }
            } catch (e) {}
          }
          resolve(-1); // failed or timeout
        });
      });

      req.on('error', () => resolve(-1));
      req.on('timeout', () => {
        req.destroy();
        resolve(-1);
      });
      req.end();
    });
  }

  /**
   * Test single proxy with optional automatic retries on failure
   */
  async testSingleProxyWithRetry(proxyName, testUrl = 'http://www.gstatic.com/generate_204', timeout = 5000, maxRetries = 0, onRetry = null, apiPort = 29090, secret = '') {
    let delay = await this.testSingleProxyDelay(proxyName, testUrl, timeout, apiPort, secret);
    if (delay > 0) {
      return { delay, retriesUsed: 0 };
    }

    // Failed on initial try, run extra retries if configured
    for (let r = 1; r <= maxRetries; r++) {
      if (onRetry) onRetry(proxyName, r, maxRetries);
      // Brief pause between retries
      await new Promise(res => setTimeout(res, 250));
      delay = await this.testSingleProxyDelay(proxyName, testUrl, timeout, apiPort, secret);
      if (delay > 0) {
        return { delay, retriesUsed: r };
      }
    }

    return { delay: -1, retriesUsed: maxRetries };
  }

  /**
   * Run speed / delay test in batches with concurrency limit
   */
  async testNodes(nodes, { taskId, testUrl = 'http://www.gstatic.com/generate_204', timeout = 5000, concurrency = 10, maxRetries = 0, locationProvider = null, onProgress = null } = {}) {
    if (!nodes || nodes.length === 0) {
      return [];
    }

    const currentTaskId = taskId || 'task_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
    this.ensureTempDir();
    const apiPort = await this.getFreePort();
    let locationProxy;
    if (locationProvider) {
      let port;
      do {
        port = await this.getFreePort();
      } while (port === apiPort);
      const prefix = `geo-${randomBytes(6).toString('hex')}`;
      locationProxy = {
        port,
        password: randomBytes(18).toString('hex'),
        users: new Map(nodes.map((node, index) => [node.id, `${prefix}-${index + 1}`]))
      };
    }
    const secret = 'mihomo_sub_test_' + Math.random().toString(36).substring(2, 8);
    const configFile = path.join(this.configDir, `config_${currentTaskId}.yaml`);

    try {
      // 确保二进制文件拥有可执行权限 (针对 Linux / Docker 运行时)
      if (process.platform !== 'win32' && fs.existsSync(this.mihomoBinary)) {
        try {
          fs.chmodSync(this.mihomoBinary, 0o755);
        } catch (e) {}
      }

      // 对测速节点名称去重，避免 Mihomo 解析 yaml 时出现 duplicate proxy name 错误退出
      const uniqueNamedNodes = this.ensureUniqueNodeNames(nodes);
      const originalNames = new Map(nodes.map(node => [node.id, node.name]));

      // 1. Start mihomo instance loaded with these nodes
      //    若订阅中含有当前内核不支持的协议（如旧内核不支持 anytls），自动剔除该部分节点后重试，
      //    避免单个不兼容节点导致整个测速任务直接失败。
      let workingNodes = uniqueNamedNodes;
      const unsupportedNodes = [];
      let startRes = null;

      for (let attempt = 0; attempt < 5; attempt++) {
        startRes = await this.startMihomoWithNodes(workingNodes, {
          taskId: currentTaskId,
          apiPort,
          secret,
          configFile,
          locationProxy
        });
        if (startRes && startRes.ok) break;

        const { remaining, removed } = this.filterUnsupportedProxies(workingNodes, startRes?.error);
        if (removed.length === 0) break;

        // 清理上一次启动失败的进程，避免残留
        await this.stopMihomoTask(currentTaskId);

        console.warn('[Mihomo] 当前内核不支持的节点已跳过:', removed.map(n => `${n.name}(${n.type})`).join(', '));
        unsupportedNodes.push(...removed);
        workingNodes = remaining;
        if (workingNodes.length === 0) break;
      }

      const allUnsupported = workingNodes.length === 0 && unsupportedNodes.length > 0;

      if (!allUnsupported && !startRes?.ok && locationProxy) {
        await this.stopMihomoTask(currentTaskId);
        locationProxy = undefined;
        startRes = await this.startMihomoWithNodes(workingNodes, { taskId: currentTaskId, apiPort, secret, configFile });
      }

      if (!allUnsupported && (!startRes || !startRes.ok)) {
        const reason = startRes?.error || '未知错误';
        const hint = /unsupported\s+proxy/i.test(reason)
          ? '（当前 Mihomo 内核版本不支持订阅中的部分协议，可在「系统配置 → Mihomo 内核」中升级内核后重试）'
          : '';
        throw new Error(`无法启动 Mihomo 内核程序 (${this.mihomoBinary})，原因: ${reason}${hint}`);
      }

      const results = [];
      const total = uniqueNamedNodes.length;

      if (!allUnsupported) {
        // 给 Mihomo 预热 500ms，确保内部出站代理通道与 DNS 解析就绪
        await new Promise(r => setTimeout(r, 500));
      }

      // 2. Queue for testing
      let index = 0;
      const testableCount = workingNodes.length;

      const worker = async () => {
        while (index < testableCount) {
          const currentIndex = index++;
          const node = workingNodes[currentIndex];
          const testRes = await this.testSingleProxyWithRetry(
            node.name,
            testUrl,
            timeout,
            maxRetries,
            (name, currentRetry, totalRetries) => {
              if (onProgress) {
                onProgress({
                  current: results.length,
                  total,
                  retrying: { name: originalNames.get(node.id) || name, currentRetry, totalRetries }
                });
              }
            },
            apiPort,
            secret
          );

          const delay = testRes.delay;
          const isAlive = delay > 0;

          const result = {
            id: node.id,
            name: originalNames.get(node.id) || node.name,
            delay: delay,
            status: isAlive ? 'alive' : 'failed',
            inCombinedSub: isAlive, // 成功的加入整合订阅，失败/重试超时的不加入
            retriesUsed: testRes.retriesUsed,
            lastTestTime: new Date().toISOString()
          };
          if (isAlive && locationProxy && !node.countryCode) {
            const countryCode = await lookupCountryCode(locationProvider, { ...locationProxy, username: locationProxy.users.get(node.id) });
            if (countryCode) {
              result.countryCode = countryCode;
              result.name = applyCountryFlag(result.name, countryCode);
            }
          }
          results.push(result);
          if (onProgress) {
            onProgress({
              current: results.length,
              total,
              latest: result
            });
          }
        }
      };

      const workers = [];
      const workerCount = Math.min(concurrency, workingNodes.length);
      for (let i = 0; i < workerCount; i++) {
        workers.push(worker());
      }

      await Promise.all(workers);

      // 因当前内核不支持而跳过的节点：保留其原有状态不做修改，仅推进进度，避免误判为失效节点
      for (let i = 0; i < unsupportedNodes.length; i++) {
        if (onProgress) {
          onProgress({
            current: results.length + i + 1,
            total
          });
        }
      }

      return results;

    } finally {
      await this.stopMihomoTask(currentTaskId);
      try {
        fs.rmSync(configFile, { force: true });
      } catch (e) {}
    }
  }
}

module.exports = new MihomoTester();
