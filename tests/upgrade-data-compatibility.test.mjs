import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, chmod, cp, appendFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Explicit opt-in: source trees are not part of an installed Companion package.
// Never resolve a user's actual credential file or launch a DSH application.
const oldRoot = process.env.DSH_COMPAT_OLD_SOURCE;
const targetRoot = process.env.DSH_COMPAT_TARGET_SOURCE;
const enabled = Boolean(oldRoot && targetRoot);

async function sourceModule(root, directory, label) {
  const toolRequire = createRequire(join(resolve(targetRoot), 'package.json'));
  const { build } = createRequire(toolRequire.resolve('tsx/package.json'))('esbuild');
  const outfile = join(directory, `${label}.mjs`);
  await build({
    stdin: { contents: `
      export { Context } from '@deepseek-ai/cordis';
      export { createLaunchEnvironmentSnapshot, DSH_LAUNCH_ENVIRONMENT_KEY } from '@deepseek-ai/dsh-launch-environment';
      export { LocalCredentialProvider } from './packages/credentials/credentials-local/src/index.ts';
      export { releasedV4SessionFormatCodec, restoreReleasedV4Artifact } from './packages/session/session-format-v3-to-v4/src/index.ts';
      export { SessionFormatEventCollector } from './packages/session/session-format/src/index.ts';
      export { Session } from './packages/core/session/src/index.ts';
      export * as JsonlSessionPersistence from './packages/session/session-persistence-jsonl/src/index.ts';
      export { generationLogPath } from './packages/session/session-persistence-jsonl/src/format.ts';
      export { commitPreparedImageFile, readImageFile, normalizedImagePath } from './packages/attachment/attachment-local/src/store.ts';
      export { KNOWN_SESSION_EVENT_TYPES } from './packages/core/session/src/known-event-types.ts';
    `, resolveDir: root, sourcefile: 'compatibility-entry.ts', loader: 'ts' },
    outfile, bundle: true, platform: 'node', format: 'esm', target: 'es2022',
    tsconfig: join(root, 'tsconfig.base.json'), logLevel: 'silent',
    // Keep native wrappers at their real path so their platform-package lookup
    // uses the selected source tree's installed/built native artifacts.
    plugins: [{ name: 'native-wrapper-location', setup(builder) {
      builder.onLoad({ filter: /[/\\]attachment-local[/\\]src[/\\]sharp\.ts$/ }, async args => ({
        contents: (await readFile(args.path, 'utf8')).replaceAll('import.meta.url', JSON.stringify(pathToFileURL(args.path).href)),
        loader: 'ts',
      }));
      builder.onResolve({ filter: /^@deepseek-ai\/node-addon-system\// }, args => ({
        path: createRequire(join(root, 'native/system/packages/entry/package.json')).resolve(args.path), external: true,
      }));
    } }],
    banner: { js: "import { createRequire as compatibilityRequire } from 'node:module'; const require = compatibilityRequire(import.meta.url);" },
  });
  await chmod(outfile, 0o600);
  return import(pathToFileURL(outfile).href);
}

async function boot(api, path) {
  const ctx = new api.Context();
  ctx.provide(api.DSH_LAUNCH_ENVIRONMENT_KEY, api.createLaunchEnvironmentSnapshot([
    { source: 'process', values: { DSH_COMPAT_SYNTHETIC_KEY: 'synthetic-environment-not-a-secret' } },
  ]));
  const fiber = ctx.plugin(api.LocalCredentialProvider, { path, watch: false });
  try { await fiber; } catch (error) { await fiber.dispose(); throw error; }
  return { credentials: ctx.credentials, dispose: () => fiber.dispose() };
}

async function persistence(api, root) {
  const ctx = new api.Context();
  const fiber = ctx.plugin(api.JsonlSessionPersistence.default ?? api.JsonlSessionPersistence, { root, compression: 'none' });
  await fiber;
  return { service: ctx.sessionPersistence, dispose: () => fiber.dispose() };
}

function restore(api, rows) {
  const reader = api.releasedV4SessionFormatCodec.createDecoder(rows[0], 'strict');
  const collector = new api.SessionFormatEventCollector();
  for (const row of rows.slice(1)) reader.decodeRow(row, collector);
  const inheritedEventCount = reader.finish(collector);
  return api.restoreReleasedV4Artifact({ header: reader.header, events: collector.values, inheritedEventCount }, api.KNOWN_SESSION_EVENT_TYPES);
}

// These are payload-level fixtures, not claims that the job/team plugins were
// launched. The real target codec writes each physical required-event envelope.
const requiredEvents = [
  ['job/registered', { jobId: 'synthetic-job', startedAt: 1 }],
  ['job/settled', { jobId: 'synthetic-job', startedAt: 1, finishedAt: 2 }],
  ['team/mode', { enabled: true }],
  ['working-directory/change', { cwd: '/synthetic/qualification' }],
];

test('keyless source-backed upgrade credential and required-event qualification', { skip: !enabled }, async t => {
  const parent = resolve(homedir(), '.local/share/dsh-companion');
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(parent, 'upgrade-data-compatibility-'));
  await chmod(directory, 0o700);
  // Bundled model attribution reads ../package.json; no model is invoked.
  await writeFile(join(directory, 'package.json'), '{"version":"0.0.0"}\n', { mode: 0o600 });
  const bundles = join(directory, 'bundles');
  await mkdir(bundles, { mode: 0o700 });
  const old = await sourceModule(resolve(oldRoot), bundles, 'old');
  const target = await sourceModule(resolve(targetRoot), bundles, 'target');
  const ref = 'DSH_COMPAT_SYNTHETIC_KEY';
  {
    await t.test('old environment wins; target stored value wins and remains writable', async () => {
      for (const [name, api, source] of [['old', old, 'env'], ['target', target, 'file']]) {
        const path = join(directory, `${name}-credentials.yaml`);
        await writeFile(path, `version: 1\nrefs:\n  ${ref}: synthetic-stored-not-a-secret\n`, { mode: 0o600 });
        const provider = await boot(api, path);
        try {
          const resolved = await provider.credentials.resolve(ref);
          assert.equal(resolved.source, source);
          assert.equal(resolved.value, source === 'file' ? 'synthetic-stored-not-a-secret' : 'synthetic-environment-not-a-secret');
          const before = await readFile(path, 'utf8');
          if (name === 'old') {
            await assert.rejects(provider.credentials.set(ref, 'synthetic-replacement'));
            assert.equal(await readFile(path, 'utf8'), before);
          } else {
            await provider.credentials.set(ref, 'synthetic-replacement');
            assert.equal((await provider.credentials.resolve(ref)).value, 'synthetic-replacement');
          }
        } finally { await provider.dispose(); }
      }
    });
    await t.test('foreign top-level field is refused by old and preserved by target edits', async () => {
      const path = join(directory, 'foreign-credentials.yaml');
      await writeFile(path, `version: 1\nrefs:\n  ${ref}: synthetic-stored\nforeign_metadata:\n  marker: synthetic-only\n`, { mode: 0o600 });
      await assert.rejects(boot(old, path));
      const provider = await boot(target, path);
      try {
        await provider.credentials.set(ref, 'synthetic-replacement');
        assert.match(await readFile(path, 'utf8'), /foreign_metadata:\n  marker: synthetic-only/);
      } finally { await provider.dispose(); }
    });
    const header = { version: 4, id: 'synthetic-compatibility', createdAt: 1, isSeeded: false, delegationDepth: 0 };
    await t.test('copied old JSONL fixture recovers torn tail on target and reopens on old', async () => {
      const originalRoot = join(directory, 'old-jsonl-original');
      const copyRoot = join(directory, 'target-jsonl-copy');
      const first = { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } };
      const second = { type: 'turn/end', seq: 1, time: 2, data: { turn: 1, reason: { kind: 'completed' } } };
      const creator = await persistence(old, originalRoot);
      try {
        const handle = await creator.service.create(header);
        try { await handle.append([first]); } finally { await handle.close(); }
      } finally { await creator.dispose(); }
      const originalPath = old.generationLogPath(originalRoot, undefined, header.id, 4, 'none');
      const originalBytes = await readFile(originalPath);
      await cp(originalRoot, copyRoot, { recursive: true });
      const copyPath = target.generationLogPath(copyRoot, undefined, header.id, 4, 'none');
      await appendFile(copyPath, '{"type":"synthetic-torn');
      const damagedBytes = await readFile(copyPath);
      const reader = await persistence(target, copyRoot);
      try {
        const handle = await reader.service.open(header.id, 'read');
        try { assert.deepEqual((await handle.read()).events, [first]); } finally { await handle.close(); }
        assert.deepEqual(await readFile(copyPath), damagedBytes);
        const writer = await reader.service.open(header.id, 'write');
        try { await writer.append([second]); } finally { await writer.close(); }
      } finally { await reader.dispose(); }
      const oldVerifier = await persistence(old, copyRoot);
      try {
        const handle = await oldVerifier.service.open(header.id, 'read');
        try { assert.deepEqual((await handle.read()).events, [first, second]); } finally { await handle.close(); }
      } finally { await oldVerifier.dispose(); }
      assert.deepEqual(await readFile(originalPath), originalBytes);
      assert.ok((await stat(copyPath)).size > originalBytes.length);
    });
    await t.test('copied image reference closure verifies bytes and rejects missing/corrupt objects', async () => {
      const data = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nGQAAAAASUVORK5CYII=', 'base64');
      const ref = { attachmentId: `sha256:${createHash('sha256').update(data).digest('hex')}`, mediaType: 'image/png', bytes: data.length, width: 1, height: 1, name: 'synthetic.png' };
      const originalRoot = join(directory, 'old-attachment-original');
      const copyRoot = join(directory, 'target-attachment-copy');
      await old.commitPreparedImageFile(originalRoot, { data, ref });
      const event = { type: 'user/message', seq: 0, time: 1, surfaceOp: 'append', data: { id: 'synthetic-image-message', role: 'user', source: { kind: 'user' }, content: [{ type: 'image', attachment: ref }] } };
      const rows = [old.releasedV4SessionFormatCodec.encodeHeader(header, 0), old.releasedV4SessionFormatCodec.encodeEvent(event)];
      const restoredRef = restore(target, rows).events[0].data.content[0].attachment;
      await cp(originalRoot, copyRoot, { recursive: true });
      assert.deepEqual((await target.readImageFile(copyRoot, restoredRef)).data, new Uint8Array(data));
      assert.deepEqual((await old.readImageFile(copyRoot, restoredRef)).data, new Uint8Array(data));
      await assert.rejects(target.readImageFile(join(directory, 'absent-attachments'), restoredRef), error => error.code === 'ATTACHMENT_NOT_FOUND');
      await assert.rejects(target.readImageFile(copyRoot, { ...restoredRef, width: 2 }), error => error.code === 'ATTACHMENT_CORRUPT');
      const objectPath = target.normalizedImagePath(copyRoot, restoredRef);
      await chmod(objectPath, 0o600);
      await writeFile(objectPath, 'synthetic-corrupt-object');
      await assert.rejects(target.readImageFile(copyRoot, restoredRef), error => error.code === 'ATTACHMENT_CORRUPT');
      assert.deepEqual((await old.readImageFile(originalRoot, ref)).data, new Uint8Array(data));
    });
    await t.test('old writer to target reader baseline', async () => {
      const event = { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } };
      const rows = [old.releasedV4SessionFormatCodec.encodeHeader(header, 0), old.releasedV4SessionFormatCodec.encodeEvent(event)];
      assert.deepEqual(restore(target, rows).events, [event]);
    });
    for (const [type, data] of requiredEvents) {
      await t.test(`target writes ${type}; old reader refuses without changing bytes`, async () => {
        assert.equal(target.KNOWN_SESSION_EVENT_TYPES.has(type), true);
        assert.equal(old.KNOWN_SESSION_EVENT_TYPES.has(type), false);
        const session = target.Session.create(header.id, undefined, header);
        session.append(type, data);
        const event = session.snapshotEvents().find(candidate => candidate.type === type);
        assert.ok(event);
        // A new Session includes a lifecycle marker; isolate the emitted event
        // into its own dense artifact for an independent refusal per event type.
        const isolatedEvent = { ...event, seq: 0 };
        const rows = [target.releasedV4SessionFormatCodec.encodeHeader(header, 0), target.releasedV4SessionFormatCodec.encodeEvent(isolatedEvent)];
        assert.notEqual(rows[1].ignorable, true);
        const path = join(directory, `${type.replaceAll('/', '-')}.jsonl`);
        const bytes = rows.map(row => JSON.stringify(row)).join('\n') + '\n';
        await writeFile(path, bytes, { mode: 0o600 });
        const persisted = (await readFile(path, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
        assert.deepEqual(restore(target, persisted).events, [isolatedEvent]);
        assert.throws(() => restore(old, persisted), /unknown event type|unknown to this harness/);
        assert.equal(await readFile(path, 'utf8'), bytes);
        const providerRoot = join(directory, `${type.replaceAll('/', '-')}-provider`);
        const providerCopy = `${providerRoot}-copy`;
        const targetWriter = await persistence(target, providerRoot);
        try {
          const handle = await targetWriter.service.create(header);
          try { await handle.append([isolatedEvent]); } finally { await handle.close(); }
        } finally { await targetWriter.dispose(); }
        await cp(providerRoot, providerCopy, { recursive: true });
        const providerPath = old.generationLogPath(providerCopy, undefined, header.id, 4, 'none');
        const beforeProviderBytes = await readFile(providerPath);
        const beforeProviderStat = await stat(providerPath);
        const oldProvider = await persistence(old, providerCopy);
        try {
          for (const access of ['read', 'write']) {
            await assert.rejects(async () => {
              const handle = await oldProvider.service.open(header.id, access);
              try {
                if (access === 'read') await handle.read();
                else await handle.append([{ type: 'turn/start', seq: 1, time: 2, data: { turn: 1 } }]);
              } finally { await handle.close(); }
            }, /unknown to this harness and not marked ignorable/);
            assert.deepEqual(await readFile(providerPath), beforeProviderBytes);
            assert.equal((await stat(providerPath)).ino, beforeProviderStat.ino);
          }
        } finally { await oldProvider.dispose(); }
        // Control: the old reader can retain explicitly omission-safe unknowns.
        const ignorable = [rows[0], { ...rows[1], ignorable: true }];
        assert.equal(restore(old, ignorable).events[0].ignorable, true);
      });
    }
    t.diagnostic(`Private synthetic evidence retained at ${directory}`);
  }
});
