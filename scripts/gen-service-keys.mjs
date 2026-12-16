// Generates one Ed25519 signing key per Ledgerly service plus the public-key file every service verifies against.
//   node scripts/gen-service-keys.mjs [outDir=deploy/keys] [--rotate core,bureau]
// Each <service>.key is that service's private key: mount ONLY that file into that service. public-keys.json holds public keys only and is safe to distribute.
// Files are mode 0644 inside a 0700 directory: see the note in generate(). Keep the directory private and out of version control.
// Rotating a single service (--rotate NAME) replaces only that key pair, so one identity can be revoked without touching the others.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { newKeyPair } from '../packages/shared/src/svcauth.ts';
export const SERVICES = ['core', 'aggregator', 'bureau', 'assistant', 'scheduler'];
export function generate(outDir, rotate = []) {
  mkdirSync(outDir, { recursive: true, mode: 0o700 }); chmodSync(outDir, 0o700); const pub = {};
  for (const name of SERVICES) {
    const f = path.join(outDir, `${name}.key`);
    if (!existsSync(f) || rotate.includes(name)) { const k = newKeyPair(); writeFileSync(f, k.privatePem, { mode: 0o644 }); }
    // Containers run as the unprivileged `node` user (uid 1000), which is rarely the host user that ran this script, so a 0600/0640 file would be unreadable inside the
    // container (EACCES). The key stays protected on the host by the 0700 directory; inside a container only that service's own key is mounted.
    chmodSync(f, 0o644);
    pub[name] = createPublicKey(createPrivateKey(readFileSync(f, 'utf8'))).export({ type: 'spki', format: 'pem' });
  }
  writeFileSync(path.join(outDir, 'public-keys.json'), JSON.stringify(pub, null, 2) + '\n'); return pub;
}
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const args = process.argv.slice(2); const ri = args.indexOf('--rotate'); const rotate = ri >= 0 ? (args[ri + 1] ?? '').split(',').filter(Boolean) : [];
  const bad = rotate.filter((n) => !SERVICES.includes(n)); if (bad.length) { console.error(`unknown service(s): ${bad.join(', ')}`); process.exit(2); }
  const out = path.resolve(args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--rotate') ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'deploy', 'keys'));
  generate(out, rotate); console.log(`keys in ${out}${rotate.length ? ` (rotated: ${rotate.join(', ')})` : ''}. Mount each <service>.key only into that service; public-keys.json into all.`);
}
