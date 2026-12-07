import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout } from 'node:timers/promises';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
if (process.argv.length > 3) throw new Error('Usage: npm run verify:local -- [output-directory]');
const output = resolve(process.argv[2] ?? resolve(root, '.bidhub-local', 'integration', new Date().toISOString().replaceAll(':', '-')));
mkdirSync(dirname(output), { recursive: true });
mkdirSync(output); // Refuse to overwrite a prior run's raw evidence.
const name = `bidhub-integration-${randomBytes(6).toString('hex')}`;
const report = { schema: 'bidhub-local-suite-v1', startedAt: new Date().toISOString(), sourceSha: null,
  dirtyPatch: true, node: process.version, steps: [], cleanup: 'not-started', passed: false };
const save = () => writeFileSync(resolve(output, 'suite.json'), JSON.stringify(report, null, 2) + '\n');
function capture(binary, args) {
  const r = spawnSync(binary, args, { cwd: root, encoding: 'utf8', timeout: 30_000, windowsHide: true });
  if (r.error || r.status !== 0) throw new Error(`${binary} ${args.slice(0, 2).join(' ')} failed; check local tooling/daemon`);
  return r.stdout.trim();
}
function run(label, args, env = process.env) {
  const start = performance.now();
  const r = spawnSync(process.execPath, args, { cwd: root, env, encoding: 'utf8', timeout: 180_000,
    maxBuffer: 32 * 1024 * 1024, windowsHide: true });
  const file = `${String(report.steps.length + 1).padStart(2, '0')}-${label}.log`;
  writeFileSync(resolve(output, file), (r.stdout ?? '') + (r.stderr ?? '') + (r.error ? `\n${r.error.message}\n` : ''));
  report.steps.push({ label, command: ['node', ...args], exitCode: r.status, durationMs: performance.now() - start, log: file });
  save();
  if (r.error || r.status !== 0) throw new Error(`${label} failed; see ${file}`);
  console.log(`${label}: passed`);
}
let created = false;
try {
  // Match Docker's real precedence; reject TCP/SSH before any daemon operation.
  const contextEndpoint = () => JSON.parse(capture('docker', ['context', 'inspect',
    ...(process.env.DOCKER_CONTEXT ? [process.env.DOCKER_CONTEXT] : []), '--format', '{{json .Endpoints.docker.Host}}']));
  const endpoint = process.env.DOCKER_CONTEXT ? contextEndpoint() : (process.env.DOCKER_HOST || contextEndpoint());
  if (!/^(npipe|unix):\/\//.test(endpoint)) throw new Error('Local suite requires a local Docker pipe/socket endpoint');
  capture('docker', ['info', '--format', '{{.ServerVersion}}']);
  report.sourceSha = capture('git', ['rev-parse', 'HEAD']);
  report.dirtyPatch = capture('git', ['status', '--porcelain']).length > 0;
  const password = randomBytes(24).toString('hex');
  // Ephemeral PG data, random loopback host port, never reuse a demo/staging volume.
  created = true; // Own this unique name even if Docker run times out after creating it.
  capture('docker', ['run', '--pull=never', '-d', '--name', name, '--label', 'bidhub.scope=disposable-integration',
    '--memory=512m', '--cpus=1', '--tmpfs', '/var/lib/postgresql/data:rw',
    '-e', 'POSTGRES_USER=bidhub', '-e', 'POSTGRES_DB=bidhub_test', '-e', `POSTGRES_PASSWORD=${password}`,
    '-p', '127.0.0.1::5432', 'postgres:17-alpine']);
  report.cleanup = 'pending';
  let ready = false;
  for (let attempt = 0; attempt < 60; attempt++) {
    const r = spawnSync('docker', ['exec', name, 'pg_isready', '-h', '127.0.0.1', '-U', 'bidhub', '-d', 'bidhub_test'],
      { stdio: 'ignore', timeout: 5000, windowsHide: true });
    if (r.status === 0) { ready = true; break; }
    await setTimeout(500);
  }
  if (!ready) throw new Error('Disposable PostgreSQL readiness timed out');
  const binding = capture('docker', ['port', name, '5432/tcp']);
  if (!/^127\.0\.0\.1:\d+$/.test(binding)) throw new Error('Unexpected Docker port binding');
  const env = { ...process.env, NODE_ENV: 'test', TEST_DATABASE_URL: `postgres://bidhub:${password}@${binding}/bidhub_test`,
    BIDHUB_SOURCE_SHA: report.sourceSha, BIDHUB_BENCHMARK_OUTPUT: resolve(output, 'benchmark.json'),
    BIDHUB_DATABASE_PLACEMENT: 'local Docker PostgreSQL over loopback, 1CPU/512MiB container' };
  // Do not let an inherited private database URL influence tests. Helpers assign their own schema URL.
  delete env.DATABASE_URL;
  delete env.NODE_OPTIONS;
  const npm = [process.env.npm_execpath || resolve(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')];
  run('typecheck', [...npm, 'run', 'typecheck'], env);
  run('typecheck-integration', ['node_modules/typescript/bin/tsc', '-p', 'apps/api/tsconfig.integration.json'], env);
  run('unit', [...npm, 'test'], env);
  for (const suite of ['db', 'auth-db', 'categories-db', 'auctions-db', 'bids-db', 'admin-db']) {
    run(suite, [...npm, 'run', `test:${suite}`, '--workspace', '@bidhub/api'], env);
  }
  run('http-socket-integration', ['--import', 'tsx', '--test', 'apps/api/test/integration.test.ts', 'apps/api/test/restart.test.ts'],
    { ...env, BIDHUB_RESTART_OUTPUT: resolve(output, 'restart.json') });
  run('client-realtime-fixtures', [...npm, 'run', 'test:realtime', '--workspace', '@bidhub/web'], env);
  run('benchmark', ['--import', 'tsx', '--test', 'apps/api/test/benchmark.test.ts'], env);
  report.passed = true;
} catch (error) {
  report.error = error.message; // Intentionally exclude child env and credential-bearing Docker argv.
  console.error(error.message);
  process.exitCode = 1;
} finally {
  if (created) {
    const inspected = spawnSync('docker', ['inspect', '--format', '{{index .Config.Labels "bidhub.scope"}}', name],
      { encoding: 'utf8', timeout: 15_000, windowsHide: true });
    if (inspected.status !== 0 && inspected.stderr?.includes('No such')) {
      report.cleanup = 'no owned container exists';
    } else if (inspected.status === 0 && inspected.stdout.trim() === 'disposable-integration') {
      const removed = spawnSync('docker', ['rm', '-f', '-v', name], { encoding: 'utf8', timeout: 15_000, windowsHide: true });
      report.cleanup = removed.status === 0 ? 'removed disposable container and anonymous volumes' : `failed; remove owned container ${name}`;
      if (removed.status !== 0) { report.passed = false; process.exitCode = 1; }
    } else {
      report.cleanup = `unverified; inspect owned container ${name} before removing`;
      report.passed = false;
      process.exitCode = 1;
    }
  }
  report.finishedAt = new Date().toISOString();
  save();
  console.log(`Evidence: ${output}`);
}
