import { spawn } from 'node:child_process';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { sourceInputAllowed, stageInputAllowed } from './fingerprint.mjs';

/** Build only in a disposable copy; never resolve development links to the live DSH checkout. */
export async function preparePairedCompanion(prepared, companionRoot, environment = process.env, { parentDirectory = resolve(prepared, '..') } = {}) {
  companionRoot = resolve(companionRoot);
  const paired = await mkdtemp(join(resolve(parentDirectory), '.companion-paired-'));
  try {
    // fs.cp rejects a descendant destination before consulting its filter. The normal
    // cache target lives under Companion/build, so exclude top-level trees BEFORE cp.
    for (const entry of await readdir(companionRoot, { withFileTypes: true })) {
      const from = join(companionRoot, entry.name);
      if (!pairedInputAllowed(from, companionRoot)) continue;
      await cp(from, join(paired, entry.name), {
        recursive: true,
        filter: path => pairedInputAllowed(path, companionRoot),
      });
    }
    const targets = await packageManifests(prepared);
    const packages = await packageManifests(paired);
    for (const [path, manifest] of packages.values()) {
      for (const section of ['dependencies', 'devDependencies', 'optionalDependencies']) {
        for (const [name, version] of Object.entries(manifest[section] ?? {})) {
          if (typeof version !== 'string' || !version.startsWith('link:')) continue;
          const target = targets.get(name);
          if (!target) throw new Error(`Paired compile cannot resolve target package ${name} in ${path}`);
          manifest[section][name] = `link:${resolve(target[0], '..')}`;
        }
      }
      await writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`);
    }
    // The handwritten compatibility shim must not conceal target declaration drift.
    const basePath = join(paired, 'tsconfig.base.json');
    const base = JSON.parse(await readFile(basePath, 'utf8'));
    delete base.compilerOptions?.paths?.['@deepseek-ai/dsh-typert-protocol'];
    await writeFile(basePath, `${JSON.stringify(base, null, 2)}\n`);
    try {
      const fixturePath = join(paired, 'tests/client-sdk.tsconfig.json');
      const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
      const vscode = JSON.parse(await readFile(join(paired, 'vscode/tsconfig.json'), 'utf8'));
      fixture.compilerOptions ??= {};
      fixture.compilerOptions.paths = { ...vscode.compilerOptions?.paths };
      for (const [name, [path, manifest]] of targets) {
        if (typeof manifest.types === 'string') fixture.compilerOptions.paths[name] = [resolve(path, '..', manifest.types)];
        // Generated Remote declarations can reference typed public subpaths of
        // sibling packages (e.g. dsh-session/types) not installed at the root.
        for (const [subpath, entry] of Object.entries(manifest.exports ?? {})) {
          if (subpath.startsWith('./') && !subpath.includes('*') && typeof entry?.types === 'string') {
            fixture.compilerOptions.paths[`${name}/${subpath.slice(2)}`] = [resolve(path, '..', entry.types)];
          }
        }
      }
      fixture.include = fixture.include.filter(path => !path.endsWith('typert-protocol.d.ts'));
      await writeFile(fixturePath, `${JSON.stringify(fixture, null, 2)}\n`);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    const env = { ...environment };
    delete env.NODE_OPTIONS;
    await run('pnpm', ['install', '--no-frozen-lockfile'], paired, env);
    return { root: paired, dispose: () => rm(paired, { recursive: true, force: true }) };
  } catch (error) {
    await rm(paired, { recursive: true, force: true });
    throw error;
  }
}

/** Preparation alone is not qualification; callers retaining a copy own its cleanup. */
export async function compilePairedCompanion(prepared, companionRoot, environment = process.env) {
  const paired = await preparePairedCompanion(prepared, companionRoot, environment);
  const env = { ...environment };
  delete env.NODE_OPTIONS;
  try {
    const manifest = JSON.parse(await readFile(join(paired.root, 'package.json'), 'utf8'));
    if (manifest.scripts?.['build:ui']) await run('pnpm', ['run', 'build:ui'], paired.root, env);
    await run('pnpm', ['--filter', './packages/**', 'run', 'build'], paired.root, env);
    await run('pnpm', ['--filter', './packages/**', '--if-present', 'run', 'typecheck'], paired.root, env);
    return paired;
  } catch (error) {
    await paired.dispose();
    throw error;
  }
}

// Compatibility alias: copied inputs and fingerprint inputs must share exactly one policy.
export const pairedInputAllowed = sourceInputAllowed;

export async function packageManifests(root) {
  const result = new Map();
  const add = async directory => {
    const path = join(directory, 'package.json');
    try {
      const manifest = JSON.parse(await readFile(path, 'utf8'));
      if (manifest.name) {
        if (result.has(manifest.name)) throw new Error(`Duplicate paired package ${manifest.name}`);
        result.set(manifest.name, [path, manifest]);
      }
      return true;
    } catch (error) {
      if (error?.code === 'ENOENT') return false;
      throw error;
    }
  };
  const visit = async directory => {
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); }
    catch (error) { if (error?.code === 'ENOENT') return; throw error; }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (!entry.isDirectory() || !stageInputAllowed(path, root)) continue;
      if (!await add(path)) await visit(path);
    }
  };
  await add(root);
  for (const name of ['packages', 'vendor', 'apps', 'ui']) await visit(join(root, name));
  await add(join(root, 'vscode'));
  await add(join(root, 'native/system'));
  await visit(join(root, 'native/system/packages'));
  return result;
}

async function run(command, args, cwd, env) {
  const child = spawn(command, args, { cwd, env, stdio: 'inherit' });
  await new Promise((resolveExit, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => code === 0 ? resolveExit() :
      reject(new Error(`Paired qualification failed: ${command} ${args.join(' ')} (${signal ?? code})`)));
  });
}
