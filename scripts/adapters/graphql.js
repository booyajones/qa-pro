#!/usr/bin/env node
// GraphQL data-correctness adapter
// POSTs a query (with optional variables) to a GraphQL endpoint, extracts via JSONPath.
//
// Usage: node graphql.js <project-dir> <kpi-config-json>

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dns = require('dns');
const net = require('net');

const AUTH_ENV_PATTERN = /^QA_PRO_ADAPTER_[A-Z0-9_]+$/;

function isBlockedIpv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0) return true;                                  // 0.0.0.0/8
  if (a === 127) return true;                                // 127.0.0.0/8 loopback
  if (a === 10) return true;                                 // 10.0.0.0/8 RFC1918
  if (a === 172 && b >= 16 && b <= 31) return true;          // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 168) return true;                   // 192.168.0.0/16 RFC1918
  if (a === 169 && b === 254) return true;                   // 169.254.0.0/16 link-local / cloud metadata
  return false;
}

function isBlockedIp(rawIp) {
  const ip = String(rawIp || '').toLowerCase().split('%')[0];
  const family = net.isIP(ip);
  if (family === 4) return isBlockedIpv4(ip);
  if (family === 6) {
    if (ip === '::1' || ip === '::' || ip === '0:0:0:0:0:0:0:1' || ip === '0:0:0:0:0:0:0:0') return true;
    const v4Mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (v4Mapped) return isBlockedIpv4(v4Mapped[1]);
    const v4MappedHex = ip.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (v4MappedHex) {
      const hi = parseInt(v4MappedHex[1], 16);
      const lo = parseInt(v4MappedHex[2], 16);
      return isBlockedIpv4(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`);
    }
    const firstHextet = parseInt(ip.split(':')[0] || '0', 16);
    if ((firstHextet & 0xfe00) === 0xfc00) return true;      // fc00::/7 unique-local
    if ((firstHextet & 0xffc0) === 0xfe80) return true;      // fe80::/10 link-local
    return false;
  }
  return true;
}

async function assertSafeEndpoint(endpoint, hasAuth) {
  let parsed;
  try { parsed = new URL(endpoint); }
  catch { throw new Error(`invalid endpoint URL: ${endpoint}`); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`unsupported endpoint protocol: ${parsed.protocol}`);
  }
  if (hasAuth && parsed.protocol !== 'https:') {
    throw new Error('refusing to send Authorization header over non-HTTPS endpoint');
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  if (!hostname) throw new Error('endpoint URL missing hostname');
  if (net.isIP(hostname)) {
    if (isBlockedIp(hostname)) throw new Error(`endpoint IP blocked by SSRF guard: ${hostname}`);
    return;
  }
  const records = await dns.promises.lookup(hostname, { all: true });
  if (!records || !records.length) throw new Error(`could not resolve endpoint host: ${hostname}`);
  for (const rec of records) {
    if (isBlockedIp(rec.address)) {
      throw new Error(`endpoint host ${hostname} resolved to blocked IP ${rec.address}`);
    }
  }
}

const projectDir = process.argv[2];
const kpiConfigJson = process.argv[3];
if (!projectDir || !kpiConfigJson) { console.error('usage: graphql.js <project-dir> <kpi-config-json>'); process.exit(1); }
const kpi = JSON.parse(kpiConfigJson);

if (!kpi.endpoint) { console.error('graphql adapter requires kpi.endpoint'); process.exit(1); }
if (!kpi.query && !kpi.query_file) { console.error('requires kpi.query or kpi.query_file'); process.exit(1); }

let query;
if (kpi.query_file) {
  const resolvedProjectDir = fs.realpathSync(projectDir);
  const qfPath = path.resolve(projectDir, kpi.query_file);
  if (!fs.existsSync(qfPath)) { console.error(`query file not found: ${qfPath}`); process.exit(1); }
  const realQfPath = fs.realpathSync(qfPath);
  const projectPrefix = resolvedProjectDir.endsWith(path.sep) ? resolvedProjectDir : resolvedProjectDir + path.sep;
  if (!realQfPath.startsWith(projectPrefix)) {
    console.error(`query_file escapes project directory: ${kpi.query_file}`);
    process.exit(1);
  }
  query = fs.readFileSync(realQfPath, 'utf8');
} else {
  query = kpi.query;
}
const variables = kpi.variables || {};

function jsonPath(obj, expr) {
  if (!expr || !expr.startsWith('$')) return undefined;
  const parts = expr.slice(1).split('.').filter(Boolean);
  let cur = obj;
  for (const p of parts) {
    if (cur == null) return undefined;
    const m = p.match(/^(\w+)(?:\[(\d+)\])?$/);
    if (!m) return undefined;
    cur = cur[m[1]];
    if (m[2] !== undefined && cur != null) cur = cur[parseInt(m[2], 10)];
  }
  return cur;
}

// Cache
const cacheKey = crypto.createHash('sha256').update(`${kpi.endpoint}::${query}::${JSON.stringify(variables)}`).digest('hex').slice(0, 16);
const cacheDir = path.join(projectDir, '.qa', 'gql_cache');
fs.mkdirSync(cacheDir, { recursive: true });
const cacheFile = path.join(cacheDir, `${cacheKey}.json`);
const ttlMs = (kpi.cache_ttl_hours || 24) * 3600 * 1000;
const useCache = !process.argv.includes('--no-cache');

let result;
if (useCache && fs.existsSync(cacheFile)) {
  const stat = fs.statSync(cacheFile);
  if (Date.now() - stat.mtimeMs < ttlMs) {
    try { result = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); result.from_cache = true; } catch {}
  }
}

(async () => {
  if (!result) {
    const headers = { 'Content-Type': 'application/json', ...(kpi.headers || {}) };
    let hasAuth = Object.keys(headers).some(k => k.toLowerCase() === 'authorization');
    if (kpi.auth_env) {
      if (!AUTH_ENV_PATTERN.test(kpi.auth_env)) {
        console.error(`invalid auth_env "${kpi.auth_env}": adapter auth env vars must match /^QA_PRO_ADAPTER_[A-Z0-9_]+$/ (prefix with QA_PRO_ADAPTER_)`);
        process.exit(2);
      }
      const tok = process.env[kpi.auth_env];
      if (!tok) { console.error(`auth_env ${kpi.auth_env} not set`); process.exit(2); }
      headers['Authorization'] = `Bearer ${tok}`;
      hasAuth = true;
    }

    try {
      await assertSafeEndpoint(kpi.endpoint, hasAuth);
    } catch (e) {
      console.error(`graphql endpoint blocked: ${e.message}`);
      process.exit(5);
    }

    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), kpi.timeout_ms || 10000);
    try {
      const fetchOpts = {
        method: 'POST',
        headers,
        body: JSON.stringify({ query, variables }),
        signal: controller.signal,
      };
      if (hasAuth) fetchOpts.redirect = 'error';
      const r = await fetch(kpi.endpoint, fetchOpts);
      clearTimeout(t);
      if (!r.ok) { console.error(`HTTP ${r.status} ${r.statusText}`); process.exit(3); }
      const body = await r.json();
      if (body.errors && body.errors.length) {
        console.error(`GraphQL errors: ${body.errors.map(e => e.message).join('; ')}`);
        process.exit(4);
      }
      result = { data: body.data, queried_at: new Date().toISOString(), from_cache: false };
      fs.writeFileSync(cacheFile, JSON.stringify(result, null, 2));
    } catch (e) {
      clearTimeout(t);
      console.error(`graphql fetch failed: ${e.message}`);
      process.exit(5);
    }
  }

  const expected = jsonPath(result.data, kpi.expected_path || '$');
  if (expected === undefined) {
    console.error(`jsonpath ${kpi.expected_path || '$'} returned undefined`);
    process.exit(6);
  }

  console.log(JSON.stringify({
    kpi: kpi.name,
    endpoint: kpi.endpoint,
    expected,
    expected_path: kpi.expected_path,
    cache: result.from_cache ? 'HIT' : 'MISS',
    queried_at: result.queried_at,
  }, null, 2));
  process.exit(0);
})();
