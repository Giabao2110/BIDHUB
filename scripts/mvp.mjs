import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout } from 'node:timers/promises';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const directory = resolve(root, '.bidhub-local');
const credentialsPath = resolve(directory, 'credentials.json');
const command = process.argv[2] ?? 'up';
const project = 'bidhub-mvp-local';
const origin = 'http://127.0.0.1:18081';
if (!['up', 'down', 'status', 'accounts', 'verify'].includes(command)) {
  throw new Error('Usage: node scripts/mvp.mjs [up|down|status|accounts|verify]');
}

function execute(binary, args, env = process.env, capture = false) {
  const result = spawnSync(binary, args, {
    cwd: root, env, encoding: 'utf8', stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  });
  if (result.error || result.status !== 0) {
    throw new Error(`${binary} failed. Check Docker Desktop is running and npm ci has completed.`);
  }
  return result.stdout?.trim();
}

try {
  if (command !== 'accounts') {
    // Docker gives DOCKER_CONTEXT precedence over DOCKER_HOST.
    const contextEndpoint = () => JSON.parse(execute('docker',
      ['context', 'inspect', ...(process.env.DOCKER_CONTEXT ? [process.env.DOCKER_CONTEXT] : []),
        '--format', '{{json .Endpoints.docker.Host}}'], process.env, true));
    const endpoint = process.env.DOCKER_CONTEXT ? contextEndpoint() :
      (process.env.DOCKER_HOST || contextEndpoint());
    if (!/^(npipe|unix):\/\//.test(endpoint)) throw new Error('MVP demo requires a local Docker endpoint.');
    execute('docker', ['info', '--format', '{{.ServerVersion}}'], process.env, true);
  }
  if (!existsSync(credentialsPath)) {
    if (command !== 'up') throw new Error('Run npm run mvp first.');
    const volume = spawnSync('docker', ['volume', 'inspect', `${project}_data`], { stdio: 'ignore' });
    if (volume.status === 0) throw new Error('Existing demo volume has no credentials file. Restore the original file before starting.');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(credentialsPath, JSON.stringify({
      version: 1, databasePassword: randomBytes(24).toString('hex'),
      demoPassword: randomBytes(24).toString('hex'),
    }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  }
  const credentials = JSON.parse(readFileSync(credentialsPath, 'utf8'));
  if (credentials.version !== 1 || !/^[a-f0-9]{48}$/.test(credentials.databasePassword) ||
      !/^[a-f0-9]{48}$/.test(credentials.demoPassword)) throw new Error('Invalid local demo credentials file.');
  if (command === 'accounts') {
    console.log('Local demo only: ' + origin);
    console.log('ADMIN: admin@demo.bidhub.invalid');
    console.log('SELLER / USER: seller@demo.bidhub.invalid');
    console.log('BIDDER / USER: bidder@demo.bidhub.invalid');
    console.log('Password for these three local synthetic accounts: ' + credentials.demoPassword);
  } else {
    const env = {
      ...process.env, DB_PASSWORD: credentials.databasePassword,
      DATABASE_URL: `postgres://bidhub:${credentials.databasePassword}@db:5432/bidhub`,
      WEB_ORIGIN: origin, SEED_DEMO_PASSWORD: credentials.demoPassword,
    };
    const base = ['compose', '-p', project, '-f', 'infra/compose.app.yaml', '-f', 'infra/compose.mvp.yaml'];
    const compose = (...args) => execute('docker', [...base, ...args], env);
    if (command === 'down') {
      compose('down'); // Preserve the demo database volume and credentials.
      console.log('Stopped. Demo database and credentials preserved.');
    } else if (command === 'status') {
      compose('ps');
    } else if (command === 'verify') {
      execute(process.execPath, ['scripts/smoke-browser-auctions.mjs'], {
        ...env, BIDHUB_ALLOW_AUTH_SMOKE_WRITE: '1',
        BIDHUB_ADMIN_SMOKE_PASSWORD: credentials.demoPassword,
        BIDHUB_SMOKE_CATEGORY: 'Demo Electronics',
      });
    } else {
      compose('up', '-d', '--build', '--wait', '--wait-timeout', '120', 'db', 'api');
      compose('exec', '-T', 'api', 'node', 'apps/api/dist/database/migrate.js');
      compose('exec', '-T', '-e', 'NODE_ENV=test', '-e', 'SEED_DEMO_PASSWORD',
        'api', 'node', 'apps/api/dist/database/seed.js');
      compose('up', '-d', '--build', '--wait', '--wait-timeout', '120', 'web');
      let ready = false;
      for (let attempt = 0; attempt < 30; attempt++) {
        try {
          const response = await fetch(origin + '/api/v1/health/ready', { signal: AbortSignal.timeout(2000) });
          ready = response.ok;
        } catch { /* Wait for the local proxy to start. */ }
        if (ready) break;
        await setTimeout(500);
      }
      if (!ready) throw new Error('Demo readiness failed. Run npm run mvp:status to inspect services.');
      execute(process.execPath, ['scripts/smoke-compose.mjs'], env);
      console.log('MVP ready: ' + origin);
      console.log('Run npm run mvp:accounts to view the three local demo logins.');
      console.log('Run npm run mvp:stop to stop containers while preserving data.');
    }
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
