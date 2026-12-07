import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';

/** Coalesce concurrent lookups; refresh short-lived records rather than pinning an IP. */
export function singleFlightLookup({ resolve = dns.promises.lookup, now = Date.now, ttlMs = 30_000 } = {}) {
  const cache = new Map();
  return (hostname, options, callback) => {
    const family = typeof options === 'number' ? options : options?.family ?? 0;
    const policy = typeof options === 'object' ? options : {};
    const key = hostname + ':' + family + ':' + (policy.hints ?? 0) + ':' + (policy.order ?? policy.verbatim ?? 'default');
    let entry = cache.get(key);
    if (!entry || (!entry.pending && entry.expires <= now())) {
      entry = { pending: true, expires: Infinity };
      cache.set(key, entry);
      entry.promise = Promise.resolve().then(() => resolve(hostname, { ...policy, all: true, family })).then(records => {
        if (!records.length) throw new Error('DNS returned no addresses');
        entry.pending = false; entry.expires = now() + ttlMs;
        return records;
      }).catch(error => { if (cache.get(key) === entry) cache.delete(key); throw error; });
    }
    entry.promise.then(records => {
      if (options?.all) callback(null, records.map(record => ({ ...record })));
      else callback(null, records[0].address, records[0].family);
    }, error => callback(error));
  };
}

/** Keep normal TLS verification and a wall-clock deadline, including response body. */
export function capacityHttp(origin, { timeoutMs = 3000, lookup = singleFlightLookup(), family } = {}) {
  const base = new URL(origin);
  const client = base.protocol === 'https:' ? https : http;
  const agent = new client.Agent({ keepAlive: true, maxSockets: 60, maxFreeSockets: 60, lookup, ...(family ? {family} : {}) });
  const send = (path, { method = 'GET', headers = {}, body } = {}) => new Promise(resolve => {
    const started = performance.now(); let done = false, stage = 'connect';
    const target = new URL(path, base);
    if (target.origin !== base.origin) throw new Error('Capacity request cannot change origin');
    function finish(result) {
      if (done) return;
      done = true; clearTimeout(timer);
      resolve({ ...result, ms: performance.now() - started });
    }
    const request = client.request(target, { agent, method, headers }, response => {
      stage = 'body'; const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.once('end', () => {
        const buffer = Buffer.concat(chunks); let data;
        try { data = JSON.parse(buffer.toString('utf8')); } catch { /* Nginx may return HTML 429. */ }
        finish({ status: response.statusCode, data, cookies: response.headers['set-cookie'] ?? [], byteLength: buffer.length });
      });
      response.once('error', error => finish({ status: 'transport', code: error.code, stage }));
    });
    const timer = setTimeout(() => {
      finish({ status: 'transport', code: 'WALL_TIMEOUT', stage }); request.destroy();
    }, timeoutMs);
    request.once('socket', socket => {
      socket.once('lookup', () => { stage = 'tcp'; });
      socket.once('connect', () => { stage = base.protocol === 'https:' ? 'tls' : 'headers'; });
      socket.once('secureConnect', () => { stage = 'headers'; });
    });
    request.once('error', error => finish({ status: 'transport', code: error.code, stage }));
    request.end(body);
  });
  send.close = () => agent.destroy();
  return send;
}
