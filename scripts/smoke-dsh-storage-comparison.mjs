/**
 * Post-upgrade provider comparison, not a migration tool. Requires a built DSH checkout:
 * DSH_COMPANION_DSH_SOURCE=/path/to/checkout node scripts/smoke-dsh-storage-comparison.mjs
 * No profile, existing home or session input. Timings are local observations, not gates.
 */
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const version = '0.3.0-rc.4';
const sessions = 24;
const turns = 16;
const passes = 5;
const round = ms => Number(ms.toFixed(3));

// Exercise nested messages, Unicode, stream replay and compressible event data.
function turnEvents(id, turn) {
  const base = (turn - 1) * 6;
  const time = 1700000000000 + base;
  const step = 1;
  const answer = { type: 'text', text: `Reply ${id} / ${turn}\n` + 'Synthetic ✓ '.repeat(100) };
  return [
    { type: 'turn/start', data: { turn } },
    { type: 'user/message', surfaceOp: 'append', data: {
      id: `${id}-${turn}-user`, role: 'user', source: { kind: 'user' },
      content: [{ type: 'text', text: `Question ${turn}` }],
    } },
    { type: 'step/start', data: { turn, step } },
    { type: 'assistant/message', surfaceOp: 'append', data: {
      turn, step, message: {
        id: `${id}-${turn}-assistant`, role: 'assistant', content: [answer],
        source: { kind: 'model', provider: 'mock', model: 'mock' },
      },
      stream: [
        { type: 'chunk', time: time + 2, chunk: { type: 'block-start', index: 0, blockType: 'text' } },
        { type: 'text-chunks', time0: time + 2, index: 0, dt: [], texts: [answer.text] },
        { type: 'chunk', time: time + 3, chunk: { type: 'block-end', index: 0, block: answer } },
        { type: 'chunk', time: time + 3, chunk: { type: 'finish', reason: { kind: 'stop' } } },
      ],
    } },
    { type: 'step/end', data: { turn, step } },
    { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } },
  ].map((event, index) => ({ ...event, seq: base + index, time: time + index }));
}

async function usingHandle(open, run) {
  const handle = await open;
  try { return await run(handle); } finally { await handle.close(); }
}

async function treeBytes(root) {
  let bytes = 0;
  for (const entry of await readdir(root, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) bytes += (await stat(join(entry.parentPath, entry.name))).size;
  }
  return bytes;
}

async function compare(source, home) {
  const require = createRequire(join(source, 'packages/session/session-persistence-sqlite/package.json'));
  const load = name => import(pathToFileURL(require.resolve(`@deepseek-ai/${name}`)));
  for (const name of ['dsh-session', 'dsh-session-persistence-jsonl', 'dsh-session-persistence-sqlite']) {
    assert.equal(require(`@deepseek-ai/${name}/package.json`).version, version, name);
  }
  const { Context } = await load('cordis');
  const { default: SessionStore } = await load('dsh-session-store');
  const { SESSION_FORMAT_VERSION } = await load('dsh-session');
  const jsonl = await load('dsh-session-persistence-jsonl');
  const sqlite = await load('dsh-session-persistence-sqlite');
  const { DatabaseSync } = await import('node:sqlite');
  const candidate = join(home, 'sessions');
  const baseline = join(home, 'baseline', 'sessions');
  const backup = join(home, 'snapshot', 'sessions');
  const database = join(candidate, '.segments', 'sessions.sqlite');
  const corpus = Array.from({ length: sessions }, (_, i) => {
    const id = `synthetic-${i}`;
    return {
      header: { id, version: SESSION_FORMAT_VERSION, createdAt: 1700000000000, isSeeded: false, delegationDepth: 0, cwd: home },
      events: Array.from({ length: turns }, (_, n) => turnEvents(id, n + 1)).flat(),
      extra: turnEvents(id, turns + 1),
    };
  });
  const ids = corpus.map(item => item.header.id).sort();
  const initialEvents = corpus.reduce((sum, item) => sum + item.events.length, 0);

  async function mount(provider, root, run) {
    const ctx = new Context();
    try {
      await ctx.plugin(SessionStore);
      await ctx.plugin(provider, provider === sqlite ? { root, recovery: 'report' } : { root });
      return await run(ctx.sessionPersistence);
    } finally { await ctx.fiber.dispose(); }
  }

  async function readAll(store, extended = false, verify = true) {
    let count = 0;
    for (const { header, events, extra } of corpus) {
      await usingHandle(store.open(header.id, 'read'), async handle => {
        const result = await handle.read();
        count += result.events.length;
        if (verify) {
          assert.deepEqual(handle.header, header);
          assert.deepEqual(result.events, extended ? [...events, ...extra] : events);
        }
      });
    }
    return count;
  }

  function checkDatabase(expected) {
    const db = new DatabaseSync(database, { readOnly: true });
    try {
      assert.deepEqual(db.prepare('SELECT session_id FROM session_summary ORDER BY session_id').all()
        .map(row => row.session_id), ids);
      assert.equal(db.prepare('SELECT count(*) AS n FROM session_events').get().n, expected);
      assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    } finally { db.close(); }
  }

  // Use native compressed JSONL. Snapshot only after all handles and the provider close.
  const logs = await mount(jsonl, candidate, async store => {
    for (const { header, events } of corpus) {
      await usingHandle(store.create(header), async handle => {
        await handle.append(events);
        await handle.flush();
      });
    }
    return (await store.list()).map(({ location }) => location.path);
  });
  assert.equal(new Set(logs).size, sessions);
  for (const path of logs) assert.ok((await realpath(path)).startsWith(candidate + sep));
  await cp(candidate, backup, { recursive: true });
  await cp(backup, baseline, { recursive: true });
  const originals = await Promise.all(logs.map(path => readFile(path)));
  async function checkSources() {
    for (const [i, path] of logs.entries()) assert.deepEqual(await readFile(path), originals[i]);
  }

  const firstOpenMs = await mount(sqlite, candidate, async store => {
    assert.deepEqual((await store.list()).map(row => row.header.id).sort(), ids);
    assert.equal((await store.stat(ids[0])).location.kind, 'jsonl');
    await assert.rejects(stat(database), { code: 'ENOENT' });
    const start = performance.now();
    const count = await readAll(store, false, false);
    const elapsed = performance.now() - start;
    assert.equal(count, initialEvents);
    return round(elapsed);
  });
  checkDatabase(initialEvents);
  await checkSources();

  // Same starting data and operations. Exclude mount, import, full verification and teardown.
  async function benchmark(provider, root) {
    const result = await mount(provider, root, async store => {
      await readAll(store);
      const listMs = [], readMs = [], writeMs = [];
      for (let i = 0; i <= passes; i++) {
        const start = performance.now();
        const listed = await store.list();
        const listedAt = performance.now();
        const count = await readAll(store, false, false);
        const end = performance.now();
        assert.deepEqual(listed.map(row => row.header.id).sort(), ids);
        assert.equal(count, initialEvents);
        if (i > 0) {
          listMs.push(listedAt - start);
          readMs.push(end - listedAt);
        }
      }
      for (const { header, extra } of corpus) {
        const start = performance.now();
        await usingHandle(store.open(header.id, 'write'), async handle => {
          await handle.append(extra);
          await handle.flush();
        });
        writeMs.push(performance.now() - start);
      }
      const median = samples => {
        const sorted = samples.sort((a, b) => a - b);
        return round((sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2);
      };
      return { listAllMedianMs: median(listMs), openReadCloseAllMedianMs: median(readMs),
        openAppendFlushCloseOneMedianMs: median(writeMs) };
    });
    await mount(provider, root, store => readAll(store, true));
    return { ...result, closedTreeBytes: await treeBytes(root) };
  }

  const jsonlResult = await benchmark(jsonl, baseline);
  const sqliteResult = await benchmark(sqlite, candidate);
  const finalEvents = initialEvents + corpus.reduce((sum, item) => sum + item.extra.length, 0);
  checkDatabase(finalEvents);
  await checkSources();
  // A switch back is NOT a reverse migration. Never append to the stale JSONL branch.
  await mount(jsonl, candidate, store => readAll(store));
  await mount(jsonl, backup, store => readAll(store));
  await mount(sqlite, candidate, store => readAll(store, true));
  await checkSources();
  return { version, node: process.version, sessions, turns, initialEvents, finalEvents, passes,
    sqliteFirstOpenReadCloseAllIncludingImportMs: firstOpenMs,
    jsonl: jsonlResult, sqliteIncludingRetainedJsonl: sqliteResult,
    sourceBytesPreserved: true, sqliteOnlyEventsMissingAfterJsonlRollback: finalEvents - initialEvents };
}

if (!process.env.DSH_COMPANION_DSH_SOURCE || process.argv.length !== 2
    || await realpath(process.argv[1]) !== import.meta.filename) {
  throw new Error('Set DSH_COMPANION_DSH_SOURCE to a built checkout; no arguments accepted');
}
const source = resolve(process.env.DSH_COMPANION_DSH_SOURCE);
const cwd = process.cwd();
const parent = await realpath(tmpdir());
const home = await mkdtemp(join(parent, 'dsh-storage-comparison-'));
try {
  // This standalone process imports DSH only after discarding all inherited home/config overrides.
  process.chdir(home);
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, { HOME: home, USERPROFILE: home, DSH_HOME: home,
    TMPDIR: home, TEMP: home, TMP: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, XDG_CACHE_HOME: home });
  await mkdir(join(home, 'sessions'));
  console.log(JSON.stringify(await compare(source, home), null, 2));
} finally {
  process.chdir(cwd);
  assert.equal(dirname(home), parent);
  assert.equal(await realpath(home), home);
  await rm(home, { recursive: true });
}
