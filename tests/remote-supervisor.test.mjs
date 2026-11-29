import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { RuntimeSupervisor, parseConfig } from '../vscode/runtime/supervisor.mjs';

const base = root => ({ version: 1, stateFile: join(root, 'state.json'), cwd: root,
  command: process.execPath, args: ['-e', "console.log('dsh web: http://127.0.0.1:39182/?token=test-token');setInterval(()=>{},1000)"],
  origin: 'http://127.0.0.1:39182' });

test('remote connector is opt-in and configuration requires a private environment file reference', () => {
  assert.equal(parseConfig(base('/tmp')).remoteConnector, undefined);
  assert.throws(() => parseConfig({ ...base('/tmp'), remoteConnector: { command: 'node', args: [], cwd: '/tmp' } }), /connector/);
});

test('supervisor starts and stops an explicitly configured connector independently of frontend leases', async () => {
  const root = await mkdtemp(join(tmpdir(), 'remote-supervisor-'));
  const environmentFile = join(root, 'connector.env'); const pidFile = join(root, 'connector.pid');
  await writeFile(environmentFile, 'DSH_CONNECTOR_GATEWAY_URL=https://unused.invalid/dsh\n', { mode: 0o600 });
  const supervisor = new RuntimeSupervisor({ ...base(root), remoteConnector: {
    command: process.execPath, args: ['-e', `const fs=require('node:fs'), path=${JSON.stringify(pidFile)};fs.writeFileSync(path+'.tmp',JSON.stringify({pid:process.pid,state:process.env.DSH_CONNECTOR_STATE_FILE}));fs.renameSync(path+'.tmp',path);setInterval(()=>{},1000)`],
    cwd: root, environmentFile,
  } });
  let pid;
  try {
    await supervisor.start();
    const deadline = Date.now() + 5000;
    let data;
    while (Date.now() < deadline) {
      try { data = JSON.parse(await readFile(pidFile, 'utf8')); break; } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }
    assert.ok(data, 'configured connector starts after runtime state is ready');
    pid = data.pid;
    assert.equal(data.state, join(root, 'state.json'));
    assert.equal(supervisor.snapshot().clients, 0);
    process.kill(pid, 0);
  } finally { await supervisor.stop(); await rm(root, { recursive: true, force: true }); }
  assert.throws(() => process.kill(pid, 0), error => error.code === 'ESRCH');
});
