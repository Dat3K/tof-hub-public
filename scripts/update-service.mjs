import fs from 'node:fs';
import path from 'node:path';
import {spawn, spawnSync} from 'node:child_process';

// Run from the checkout root. Build first; activation refuses accepted work.
const root = path.resolve(import.meta.dirname, '..');
process.chdir(root);
const compose = (...args) => {
  const result = spawnSync('docker', ['compose', ...args], {stdio: 'inherit'});
  if (result.error || result.status !== 0) throw new Error('Docker Compose failed; inspect the output above.');
};

async function queueGate() {
  const child = spawn('docker', ['compose', 'exec', '-T', 'postgres', 'psql', '-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-U', 'tof_owner', '-d', 'tof_hub'], {stdio: ['pipe', 'pipe', 'inherit']});
  const release = () => {if (!child.stdin.destroyed) child.stdin.end();};
  try {
    const count = await new Promise((resolve, reject) => {
      let output = '';
      const timer = setTimeout(() => {release(); reject(new Error('Timed out acquiring the queue gate.'));}, 40_000);
      const fail = error => {clearTimeout(timer); reject(error);};
      child.on('error', fail);
      child.on('exit', () => fail(new Error('Queue gate connection closed before readiness.')));
      child.stdin.on('error', fail);
      child.stdout.on('data', bytes => {
        output += bytes.toString();
        const match = /^TOF_GATE:(\d+)\s*$/m.exec(output);
        if (match) {clearTimeout(timer); resolve(Number(match[1]));}
      });
      child.stdin.write("SET statement_timeout='30s'; SELECT pg_advisory_lock(734921); SELECT 'TOF_GATE:'||count(*) FROM queue_jobs WHERE state IN ('queued','processing','projecting');\n");
    });
    if (count !== 0) throw new Error(`${count} accepted job(s) still need processing. Let the queue finish, then retry; no task was interrupted.`);
    return release;
  } catch (error) {release(); throw error;}
}

let release, marker, stopped = false;
try {
  if (!fs.existsSync('.env')) throw new Error('Run node scripts/setup.mjs and configure your installation first.');
  compose('config', '--quiet');
  // Compilation runs while the previous application is still available.
  compose('build');
  const state = path.join(root, 'ignore/service-state');
  fs.mkdirSync(state, {recursive: true});
  const candidate = path.join(state, 'api-maintenance');
  fs.writeFileSync(candidate, 'tof-single-server-update-v1\n', {flag: 'wx', mode: 0o600});
  marker = candidate;
  // Install/reload the marker-aware edge even when upgrading an older stack.
  compose('up', '-d', '--no-deps', '--force-recreate', 'nginx');
  release = await queueGate();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backup = path.join('backups', stamp);
  fs.mkdirSync(backup, {recursive: true, mode: 0o700});
  fs.copyFileSync('.env', path.join(backup, '.env'));
  fs.chmodSync(path.join(backup, '.env'), 0o600);
  compose('exec', '-T', 'postgres', 'pg_dump', '-U', 'tof_owner', '-d', 'tof_hub', '-Fc', '-f', '/tmp/tof-update.dump');
  compose('cp', 'postgres:/tmp/tof-update.dump', path.join(backup, 'database.dump'));
  compose('cp', 'api:/app/.data/import-private.pem', path.join(backup, 'import-private.pem'));
  for (const name of ['database.dump', 'import-private.pem']) fs.chmodSync(path.join(backup, name), 0o600);
  compose('exec', '-T', 'postgres', 'rm', '-f', '/tmp/tof-update.dump');
  stopped = true;
  compose('stop', '--timeout', '90', 'api');
  compose('run', '--rm', '--no-deps', 'migrate');
  compose('run', '--rm', '--no-deps', 'provision');
  compose('up', '-d', '--no-deps', '--wait', '--wait-timeout', '300', 'api', 'web', 'nginx');
  fs.unlinkSync(marker); marker = undefined;
  console.log(`Updated successfully. Local backup: ${backup}. Keep an off-machine copy; existing browser tabs may need a reload.`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  if (marker && stopped) console.error('API maintenance remains enabled. Repair the reported problem, run docker compose up -d --wait, then remove ignore/service-state/api-maintenance after checking health. Do not delete volumes or reset the database.');
  process.exitCode = 1;
} finally {
  release?.();
  if (marker && !stopped && fs.existsSync(marker)) fs.unlinkSync(marker);
}
