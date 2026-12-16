// Checks the resolved Docker Compose topology against the deployment rules. Input: the JSON from `docker compose config --format json`.
//   node scripts/check-compose.mjs compose.json
import { readFileSync } from 'node:fs'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export function check(cfg, readDockerfile) {
  const bad = []; const S = cfg.services ?? {}; const names = Object.keys(S); const need = (ok, msg) => { if (!ok) bad.push(msg); };
  for (const n of ['core', 'aggregator', 'bureau', 'assistant', 'scheduler']) need(S[n], `service ${n} is missing`);
  need(cfg.networks?.backend?.internal === true, 'the backend network must be internal (no outbound access, not routable from outside)');
  const nets = (s) => Array.isArray(s.networks) ? s.networks : Object.keys(s.networks ?? {});
  const ports = (s) => (s.ports ?? []).map((p) => typeof p === 'string' ? { host_ip: p.split(':').length === 3 ? p.split(':')[0] : '', target: p.split(':').pop() } : { host_ip: p.host_ip ?? '', target: String(p.target) });
  const keyOf = (s) => (s.secrets ?? []).map((x) => typeof x === 'string' ? { source: x, target: x } : x).filter((x) => x.source !== 'service_public_keys');
  const seenKeys = new Map(), seenVols = new Map();
  for (const n of names) { const s = S[n];
    need(s.read_only === true, `${n}: root filesystem must be read-only`); need((s.cap_drop ?? []).map(String).map((x) => x.toUpperCase()).includes('ALL'), `${n}: must drop all capabilities`);
    need((s.security_opt ?? []).some((x) => String(x).startsWith('no-new-privileges')), `${n}: must set no-new-privileges`);
    need(nets(s).includes('backend'), `${n}: must be on the backend network`);
    for (const p of ports(s)) if (n !== 'core') need(p.host_ip === '127.0.0.1', `${n}: published port ${p.target} must be bound to 127.0.0.1 (only core is public)`);
    const own = keyOf(s); need(own.length === 1 && own[0].target === 'service_key', `${n}: must mount exactly one private key, as service_key`); if (own[0]) { need(own[0].source === `${n}_key`, `${n}: mounts ${own[0].source}, not its own key`); need(!seenKeys.has(own[0].source), `${n}: private key ${own[0].source} is shared with ${seenKeys.get(own[0].source)}`); seenKeys.set(own[0].source, n); }
    need((s.secrets ?? []).some((x) => (typeof x === 'string' ? x : x.source) === 'service_public_keys'), `${n}: must mount the shared public keys`);
    const env = Array.isArray(s.environment) ? Object.fromEntries(s.environment.map((e) => e.split(/=(.*)/s).slice(0, 2))) : (s.environment ?? {});
    for (const [k, v] of Object.entries(env)) { if (/PRIVATE_KEY_PEM|SECRET|PASSWORD|TOKEN/i.test(k) && !/_FILE$/.test(k)) need(v === '' || v == null, `${n}: ${k} must not carry a secret in the environment`); }
    for (const v of (s.volumes ?? [])) { const src = typeof v === 'string' ? v.split(':')[0] : v.source; if (src) { need(!seenVols.has(src), `${n}: volume ${src} is shared with ${seenVols.get(src)}`); seenVols.set(src, n); } }
    const df = s.build?.dockerfile; if (df) { const t = readDockerfile(df); need(/^HEALTHCHECK /m.test(t), `${n}: ${df} has no HEALTHCHECK`); need(/^USER (?!root)\S+/m.test(t), `${n}: ${df} must not run as root`); }
  }
  for (const [n, s] of Object.entries(S)) for (const [d, c] of Object.entries(s.depends_on ?? {})) need(!c || c.condition === 'service_healthy', `${n}: depends_on ${d} must wait for service_healthy`);
  need(nets(S.scheduler ?? {}).join() === 'backend', 'scheduler must only be on the backend network');
  need(ports(S.core ?? {}).length === 1, 'core must publish exactly one port');
  for (const s of ['bureau', 'aggregator', 'assistant', 'core']) need((S[s]?.volumes ?? []).length > 0, `${s}: needs its own data volume`);
  return bad;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cfg = JSON.parse(readFileSync(process.argv[2], 'utf8')); const bad = check(cfg, (df) => readFileSync(path.resolve(root, 'deploy', '..', df.startsWith('deploy/') ? df : path.join('deploy', df)), 'utf8'));
  if (bad.length) { console.error('Compose policy violations:\n - ' + bad.join('\n - ')); process.exit(1); } console.log(`Compose topology OK (${Object.keys(cfg.services).length} services)`);
}
