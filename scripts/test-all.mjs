// Runs every test suite: shared package, each service (node:test), and the core app (vitest).
// With TEST_REPORT_DIR set, each suite also writes a JUnit XML report there (CI uploads them whether the run passes or fails).
import { spawnSync } from 'node:child_process'; import { mkdirSync } from 'node:fs'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'); let failed = 0;
const reports = process.env.TEST_REPORT_DIR ? path.resolve(process.env.TEST_REPORT_DIR) : null; if (reports) mkdirSync(reports, { recursive: true });
const run = (name, cwd, cmd) => { console.log(`\n=== ${name} ===`); const r = spawnSync(cmd[0], cmd.slice(1), { cwd: path.join(root, cwd), stdio: 'inherit' }); if (r.status !== 0) { failed++; console.log(`!! ${name} FAILED`); } };
const nodeTest = (name, cwd, files) => run(name, cwd, ['node', '--test', ...(reports ? ['--test-reporter=spec', '--test-reporter-destination=stdout', '--test-reporter=junit', `--test-reporter-destination=${path.join(reports, `${name}.xml`)}`] : []), files]);
nodeTest('shared', 'packages/shared', 'src/shared.test.ts');
for (const s of ['aggregator', 'bureau', 'assistant', 'scheduler']) nodeTest(s, `services/${s}`, 'src/*.test.ts');
run('core', 'app', ['npx', 'vitest', 'run', ...(reports ? ['--reporter=default', '--reporter=junit', `--outputFile.junit=${path.join(reports, 'core.xml')}`] : [])]);
console.log(failed ? `\n${failed} suite(s) failed` : '\nAll suites passed'); process.exit(failed ? 1 : 0);
