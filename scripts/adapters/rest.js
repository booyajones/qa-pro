#!/usr/bin/env node
// REST data-correctness adapter
// Hits an HTTP endpoint, parses JSON response, extracts the expected value via JSONPath-lite.
// Source-of-truth integrity comes from a checksum committed under run-ID-prefixed git history,
// OR from a fully-trusted endpoint URL (e.g., your own internal API).
//
// Usage: node rest.js <project-dir> <kpi-config-json>

const dns = require('dns');
const net = require('net');

const projectDir = process.argv[2];
const kpiConfigJson = process.argv[3];
if (!projectDir || !kpiConfigJson) { console.error('usage: rest.js <project-dir> <kpi-config-json>'); process.exit(1); }
const kpi = JSON.parse(kpiConfigJson);

if (!kpi.endpoint) { console.error('rest adapter requires kpi.endpoint URL'); process.exit(1); }
if (!/^https?:\/\//.test(kpi.endpoint)) { console.error('endpoint must start with http(s)://'); process.exit(1); }

// JSONPath-lite (matches the jsonfile adapter)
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

const AUTH_ENV_PATTERN = /^QA_PRO_ADAPTER_[A-Z0-9_]+$/;

// Loopback (127.0.0.0/8, ::1) stays blocked unless the process environment, never the KPI
// config, sets QA_PRO_ALLOW_LOOPBACK_ENDPOINT=1. Used by the self-tests' local fixture server.
// Private ranges, link-local and cloud metadata stay blocked either way.
const ALLOW_LOOPBACK = process.env.QA_PRO_ALLOW_LOOPBACK_ENDPOINT === '1';

function isBlockedIpv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0) return true;                                  // 0.0.0.0/8
  if (a === 127) return !ALLOW_LOOPBACK;                     // 127.0.0.0/8 loopback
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
    if (ip === '::1' || ip === '0:0:0:0:0:0:0:1') return !ALLOW_LOOPBACK;
    if (ip === '::' || ip === '0:0:0:0:0:0:0:0') return true;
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

// Fetch endpoint with timeout. Use Node fetch (Node 18+).
async function fetchJson(url, headers, timeoutMs, hasAuth) {
  await assertSafeEndpoint(url, hasAuth);
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const opts = { headers: headers || {}, signal: controller.signal };
    if (hasAuth) opts.redirect = 'error';
    const r = await fetch(url, opts);
    if (!r.ok) throw new Error(`HTTP ${r.status} ${r.statusText}`);
    const ct = r.headers.get('content-type') || '';
    if (!/json/i.test(ct)) {
      // Try to parse anyway
      const txt = await r.text();
      try { return JSON.parse(txt); } catch { throw new Error(`expected JSON, got content-type ${ct}`); }
    }
    return await r.json();
  } finally { clearTimeout(t); }
}

(async () => {
  const headers = { ...(kpi.headers || {}) };
  let hasAuth = Object.keys(headers).some(k => k.toLowerCase() === 'authorization');
  // Optional auth via env var reference
  if (kpi.auth_env) {
    if (!AUTH_ENV_PATTERN.test(kpi.auth_env)) {
      console.error(`invalid auth_env "${kpi.auth_env}": adapter auth env vars must match /^QA_PRO_ADAPTER_[A-Z0-9_]+$/ (prefix with QA_PRO_ADAPTER_)`);
      process.exit(2);
    }
    const tok = process.env[kpi.auth_env];
    if (!tok) { console.error(`auth_env ${kpi.auth_env} not set in environment`); process.exit(2); }
    headers['Authorization'] = `Bearer ${tok}`;
    hasAuth = true;
  }

  let data;
  try {
    data = await fetchJson(kpi.endpoint, headers, kpi.timeout_ms || 10000, hasAuth);
  } catch (e) {
    console.error(`rest adapter fetch failed: ${e.message}`);
    process.exit(3);
  }

  const expected = jsonPath(data, kpi.expected_path || '$');
  if (expected === undefined) {
    console.error(`jsonpath ${kpi.expected_path || '$'} returned undefined from response`);
    process.exit(4);
  }

  // Optional: integrity-check the response against a git-tracked checksum
  // (mirrors jsonfile adapter's git-HEAD pinning model for endpoints that should be deterministic)
  if (kpi.expected_sha256) {
    const crypto = require('crypto');
    const valStr = typeof expected === 'object' ? JSON.stringify(expected) : String(expected);
    const sha = crypto.createHash('sha256').update(valStr).digest('hex');
    if (sha !== kpi.expected_sha256) {
      console.error(`response value SHA mismatch: expected ${kpi.expected_sha256}, got ${sha}`);
      console.error(`If the endpoint legitimately changed, update kpi.expected_sha256 via /qa:learn --regression`);
      process.exit(5);
    }
  }

  console.log(JSON.stringify({
    kpi: kpi.name,
    endpoint: kpi.endpoint,
    expected,
    expected_path: kpi.expected_path,
    integrity_checked: !!kpi.expected_sha256,
  }, null, 2));
  process.exit(0);
})();
