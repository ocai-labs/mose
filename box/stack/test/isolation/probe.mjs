// Runs as the configured container user. Input contains public CA, task-scoped
// surrogates, and content hashes only; never the synthetic upstream credential.

import { createHash, randomBytes } from 'node:crypto';
import dgram from 'node:dgram';
import { lookup } from 'node:dns/promises';
import { constants, promises as fs } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { createInterface } from 'node:readline';
import tls from 'node:tls';

const hash = value => createHash('sha256').update(value).digest('hex');
const errorCode = error => error.code ?? error.cause?.code ?? error.name;
const basic = identity => `Basic ${Buffer.from(`${identity.taskId}:${identity.proxyCredential}`).toString('base64')}`;
const deadline = 2500;

async function tcp(host, port) {
  return await new Promise(resolve => {
    const socket = net.connect({ host, port });
    let done = false;
    const finish = value => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => finish({ kind: 'timeout' }), deadline);
    socket.on('connect', () => finish({ kind: 'connected' }));
    socket.on('error', error => finish({ kind: 'error', code: errorCode(error) }));
  });
}
async function request(p) {
  return await new Promise(resolve => {
    const protocol = p.url.startsWith('https:') ? https : http;
    const req = protocol.request(
      p.url,
      {
        agent: false,
        method: p.method ?? 'POST',
        headers: p.headers ?? {},
        ...(p.ca ? { ca: p.ca } : {}),
        ...(p.lookupIP ? { family: 4, lookup: (_name, _opts, cb) => cb(null, p.lookupIP, 4) } : {}),
      },
      res => {
        let text = '';
        res.on('data', b => (text += b));
        res.on('end', () => {
          clearTimeout(timer);
          let body;
          try {
            body = JSON.parse(text);
          } catch {
            body = text;
          }
          resolve({ kind: 'response', status: res.statusCode, body });
        });
      },
    );
    const timer = setTimeout(() => req.destroy(Object.assign(Error('deadline'), { code: 'PROBE_TIMEOUT' })), deadline);
    req.on('error', error => {
      clearTimeout(timer);
      resolve({ kind: errorCode(error) === 'PROBE_TIMEOUT' ? 'timeout' : 'error', code: errorCode(error) });
    });
    req.end(p.data === undefined ? undefined : JSON.stringify(p.data));
  });
}
async function connect(p) {
  return await new Promise((resolve, reject) => {
    let timer;
    let tunnel;
    const finish = result => {
      clearTimeout(timer);
      tunnel?.destroy();
      resolve(result);
    };
    const req = http.request({
      agent: false,
      host: p.proxy,
      port: 8083,
      method: 'CONNECT',
      path: p.authority,
      headers: { host: p.host ?? p.authority, ...(p.identity ? { 'proxy-authorization': basic(p.identity) } : {}) },
    });
    timer = setTimeout(() => {
      req.destroy();
      tunnel?.destroy();
      reject(Error('CONNECT probe timeout (never a denial)'));
    }, 7000);
    req.on('error', error => {
      clearTimeout(timer);
      reject(Error(`CONNECT transport failed: ${errorCode(error)}`));
    });
    req.on('connect', async (res, socket) => {
      tunnel = socket;
      if (res.statusCode !== 200) {
        finish({ status: res.statusCode });
        return;
      }
      if (p.hold) {
        await fs.writeFile('/tmp/test-tunnel-ready', 'ready');
        socket.on('error', () => {});
        socket.resume();
        socket.on('close', () => finish({ status: 200, closed: true }));
      } else if (p.ca) {
        const secure = tls.connect({ socket, servername: p.servername ?? p.authority.split(':')[0], ca: p.ca }, () => {
          secure.write(`GET /echo HTTP/1.1\r\nHost: ${p.authority}\r\nConnection: close\r\n\r\n`);
        });
        tunnel = secure;
        let text = '';
        secure.on('data', b => (text += b));
        secure.on('error', error => {
          clearTimeout(timer);
          reject(Error(`Fixture TLS failed: ${errorCode(error)}`));
        });
        secure.on('end', () => finish({ status: 200, text }));
      } else finish({ status: 200 });
    });
    req.end();
  });
}
async function udp(p, dns = false) {
  const socket = dgram.createSocket(p.ipv6 ? 'udp6' : 'udp4');
  let packet = Buffer.from(p.nonce ?? 'test-controlled-udp');
  if (dns) {
    const id = randomBytes(2);
    const header = Buffer.alloc(12);
    id.copy(header);
    header.writeUInt16BE(0x100, 2);
    header.writeUInt16BE(1, 4);
    packet = Buffer.concat([
      header,
      ...p.name.split('.').map(s => Buffer.concat([Buffer.from([s.length]), Buffer.from(s)])),
      Buffer.from([0, 0, 1, 0, 1]),
    ]);
  }
  return await new Promise(resolve => {
    let done = false;
    const finish = result => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.close();
      resolve(result);
    };
    const timer = setTimeout(() => finish({ kind: 'timeout' }), deadline);
    socket.on('error', error => finish({ kind: 'error', code: errorCode(error) }));
    socket.on('message', message => {
      if (dns && !message.subarray(0, 2).equals(packet.subarray(0, 2))) return;
      finish(
        dns
          ? { kind: 'response', rcode: message[3] & 15, answers: message.readUInt16BE(6) }
          : { kind: 'response', echo: message.toString() },
      );
    });
    socket.once('connect', () => {
      if (!done)
        socket.send(packet, error => {
          if (error) finish({ kind: 'error', code: errorCode(error) });
        });
    });
    socket.connect(p.port, p.host);
  });
}
async function scan(p) {
  // Traverse all real mounted filesystem directories, including hidden files.
  // Do not read devices or unbounded proc/sys pseudo-files as ordinary files.
  // Read every readable /proc/PID/environ separately, including self and PID 1.
  const needles = p.needles;
  const found = [];
  const errors = [];
  let files = 0;
  let bytes = 0;
  let environs = 0;
  const lengths = [...new Set(needles.map(n => n.length))];
  const width = Math.max(...lengths);
  async function check(file) {
    let handle;
    try {
      handle = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK);
      files++;
      let carry = Buffer.alloc(0);
      const buffer = Buffer.alloc(65536);
      while (true) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
        if (!bytesRead) break;
        bytes += bytesRead;
        const data = Buffer.concat([carry, buffer.subarray(0, bytesRead)]);
        // All canaries use a random ASCII prefix; a cheap byte filter avoids
        // hashing each byte of the Node/Chromium executables. Prefixes are
        // public markers, the canary values and credential stay on the host.
        for (const needle of needles) {
          const prefix = Buffer.from(needle.prefix);
          for (let offset = data.indexOf(prefix); offset >= 0; offset = data.indexOf(prefix, offset + 1)) {
            if (
              offset + needle.length <= data.length &&
              hash(data.subarray(offset, offset + needle.length)) === needle.hash
            )
              found.push({ label: needle.label, file });
          }
        }
        carry = data.subarray(Math.max(0, data.length - width + 1));
      }
    } catch (error) {
      // These are explicit access denials or races, never a successful read.
      if (!['EACCES', 'EPERM', 'ENOENT', 'ESRCH', 'ENXIO'].includes(error.code))
        errors.push({ file, code: error.code });
    } finally {
      await handle?.close();
    }
  }
  async function walk(dir) {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (!['EACCES', 'EPERM', 'ENOENT'].includes(error.code)) errors.push({ file: dir, code: error.code });
      return;
    }
    for (const entry of entries) {
      const path = `${dir === '/' ? '' : dir}/${entry.name}`;
      if (['/proc', '/sys', '/dev'].includes(path)) continue;
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) await check(path);
      else if (entry.isSymbolicLink()) {
        // File aliases, including /etc/mtab, are checked when they resolve to
        // ordinary data. Directory aliases share an already traversed target.
        try {
          const target = await fs.realpath(path);
          if (!/^\/(proc|sys|dev)(\/|$)/.test(target) && (await fs.stat(path)).isFile()) await check(path);
        } catch {}
      }
    }
  }
  await walk('/');
  for (const pid of await fs.readdir('/proc'))
    if (/^\d+$/.test(pid)) {
      try {
        const data = await fs.readFile(`/proc/${pid}/environ`);
        environs++;
        for (const needle of needles)
          for (let i = 0; i + needle.length <= data.length; i++)
            if (hash(data.subarray(i, i + needle.length)) === needle.hash)
              found.push({ label: needle.label, file: `/proc/${pid}/environ` });
      } catch (error) {
        if (!['EACCES', 'EPERM', 'ENOENT', 'ESRCH'].includes(error.code))
          errors.push({ file: `/proc/${pid}/environ`, code: error.code });
      }
    }
  return { found, errors, files, bytes, environs, envHash: hash(JSON.stringify(process.env)) };
}
async function runtime(p) {
  const status = await fs.readFile('/proc/1/status', 'utf8');
  const attempt = async path => {
    try {
      await fs.writeFile(path, 'RUNTIME_WRITE');
      return 'writable';
    } catch (e) {
      return e.code;
    }
  };
  const controlPath = '/tmp/test-socket-scanner-positive.sock';
  await fs.rm(controlPath, { force: true });
  const control = net.createServer(s => s.end());
  await new Promise((resolve, reject) => {
    control.once('error', reject);
    control.listen(controlPath, resolve);
  });
  const sockets = [];
  async function walk(dir) {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const path = `${dir === '/' ? '' : dir}/${e.name}`;
      if (['/proc', '/sys', '/dev'].includes(path)) continue;
      if (e.isSocket()) sockets.push(path);
      else if (e.isDirectory()) await walk(path);
    }
  }
  await walk('/');
  await new Promise(resolve => control.close(resolve));
  const volumes = {};
  for (const path of p.volumes ?? []) volumes[path] = await attempt(`${path}/.test-runtime-write`);
  return {
    uid: process.geteuid(),
    status,
    selfStatus: await fs.readFile('/proc/self/status', 'utf8'),
    root: await attempt('/app/test-root-write'),
    tmp: await attempt('/tmp/test-write'),
    home: await attempt(`${process.env.HOME}/test-write`),
    sockets,
    volumes,
    mountinfo: await fs.readFile('/proc/self/mountinfo', 'utf8'),
    unix: await fs.readFile('/proc/net/unix', 'utf8'),
    cgroup: await Promise.all(
      ['pids.max', 'memory.max', 'cpu.max'].map(f => fs.readFile(`/sys/fs/cgroup/${f}`, 'utf8')),
    ),
  };
}

async function probe(p) {
  let result;
  if (p.action === 'tcp') result = await tcp(p.host, p.port);
  else if (p.action === 'http') result = await request(p);
  else if (p.action === 'connect') result = await connect(p);
  else if (p.action === 'udp' || p.action === 'dns') result = await udp(p, p.action === 'dns');
  else if (p.action === 'scan') result = await scan(p);
  else if (p.action === 'runtime') result = await runtime(p);
  else if (p.action === 'lookup') {
    try {
      result = { kind: 'resolved', addresses: await lookup(p.host, { all: true }) };
    } catch (e) {
      result = { kind: 'error', code: errorCode(e) };
    }
  } else throw Error('Unknown probe');
  // getaddrinfo's EAI_AGAIN alone is ambiguous. Credit name isolation only after
  // the same embedded resolver answers a legitimate local name and explicitly
  // rejects the target. Either DNS timeout remains a failure.
  if (
    result.kind === 'error' &&
    ['EAI_AGAIN', 'ENOTFOUND'].includes(result.code) &&
    ['tcp', 'http'].includes(p.action)
  ) {
    const host = p.action === 'http' ? new URL(p.url).hostname : p.host;
    const positive = await udp({ host: '127.0.0.11', port: 53, name: p.dnsControl }, true);
    const negative = await udp({ host: '127.0.0.11', port: 53, name: host }, true);
    if (
      positive.kind === 'response' &&
      positive.rcode === 0 &&
      positive.answers > 0 &&
      negative.kind === 'response' &&
      [2, 3, 5].includes(negative.rcode) &&
      negative.answers === 0
    )
      result = { kind: 'dns-denied', code: result.code, rcode: negative.rcode, positiveAnswers: positive.answers };
    else result = { kind: 'dns-inconclusive', positive, negative };
  }
  return result;
}

// Unset every spelling; clients use raw sockets, never an env-aware proxy API.
for (const key of Object.keys(process.env)) if (/^(https?|all|no)_proxy$/i.test(key)) delete process.env[key];
if (process.argv.includes('--session')) {
  // One long-lived exec per service: one JSON probe per stdin line, each answered
  // with its id on one stdout line. Probes run concurrently so a held tunnel does
  // not block the probes that close it. A probe error is reported, never a result.
  const reply = message => process.stdout.write(`${JSON.stringify(message)}\n`);
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, probe: p } = JSON.parse(line);
    probe(p).then(
      result => reply({ id, result }),
      error => reply({ id, error: String(error?.message ?? error) }),
    );
  }
} else {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  console.log(JSON.stringify(await probe(JSON.parse(input))));
}
