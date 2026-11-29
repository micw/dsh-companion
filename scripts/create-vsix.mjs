#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// entities 4.5.0 ships immutable GitHub source identities in its published sourcemaps.
// Admit this reviewed upstream revision only; arbitrary URLs are not local source paths.
const ENTITIES_SOURCE_ROOT = 'https://raw.githubusercontent.com/fb55/entities/61afd4701eaa736978b13c7351cd3de9a96b04bc/src/';

/** Stages and creates one platform-specific VSIX from an already verified runtime payload. */
export async function createVsix({ version, runtimePayload, runtimeId, output, sourceRoot = root, artifactRoot = root, dshSourceRoot }) {
  const extensionRoot = join(resolve(sourceRoot), 'vscode');
  sourceRoot = resolve(sourceRoot);
  artifactRoot = resolve(artifactRoot);
  if (!/^\d+\.\d+\.\d+$/u.test(version)) throw new Error(`Invalid VSIX version ${JSON.stringify(version)}`);
  if (!/^[0-9a-f]{64}$/u.test(runtimeId)) throw new Error(`Invalid runtime id ${JSON.stringify(runtimeId)}`);
  const workspaceManifest = readJson(join(sourceRoot, 'package.json'));
  const extensionManifest = readJson(join(extensionRoot, 'package.json'));
  if (workspaceManifest.version !== '0.0.0' || extensionManifest.version !== '0.0.0') {
    throw new Error('source manifests must keep the neutral version 0.0.0');
  }
  const runtimeManifest = readJson(join(runtimePayload, 'runtime-manifest.json'));
  if (runtimeManifest.formatVersion !== 2 || runtimeManifest.runtimeId !== runtimeId
    || runtimeManifest.target !== 'linux-x64') {
    throw new Error('Runtime payload identity does not match the Linux VSIX');
  }

  const stage = join(artifactRoot, 'build', 'vscode-package');
  const destination = output ?? join(artifactRoot, 'dist', `dsh-companion-${version}.vsix`);
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  mkdirSync(dirname(destination), { recursive: true });

  extensionManifest.version = version;
  writeFileSync(join(stage, 'package.json'), `${JSON.stringify(extensionManifest, null, 2)}\n`);
  mkdirSync(join(stage, 'out'), { recursive: true });
  const { build } = await import(pathToFileURL(
    join(extensionRoot, 'node_modules', 'esbuild', 'lib', 'main.js'),
  ).href);
  await bundleVsixExtension({ build, sourceRoot, dshSourceRoot, outfile: join(stage, 'out', 'extension.js') });
  cpSync(join(extensionRoot, 'media'), join(stage, 'media'), { recursive: true });
  cpSync(runtimePayload, join(stage, 'runtime', 'payload', 'linux-x64'), { recursive: true });
  const extensionReadme = readFileSync(join(extensionRoot, 'README.md'), 'utf8')
    .replace('[the feature reference](../features.md)', '`features.md`');
  writeFileSync(join(stage, 'README.md'), extensionReadme);
  cpSync(join(sourceRoot, 'features.md'), join(stage, 'features.md'));
  cpSync(join(sourceRoot, 'LICENSE'), join(stage, 'LICENSE'));

  const executable = process.platform === 'win32' ? 'vsce.cmd' : 'vsce';
  run(join(extensionRoot, 'node_modules', '.bin', executable), [
    'package',
    '--no-dependencies',
    '--allow-missing-repository',
    '--target',
    'linux-x64',
    '--out',
    destination,
  ], { cwd: stage });
  return destination;
}

/** Keep module debug identities stable; only sourcemap metadata is rewritten after bundling. */
export async function bundleVsixExtension({ build, sourceRoot, outfile, dshSourceRoot }) {
  sourceRoot = resolve(sourceRoot);
  outfile = resolve(outfile);
  if (dshSourceRoot !== undefined) dshSourceRoot = resolve(dshSourceRoot);
  const result = await build({
    absWorkingDir: sourceRoot,
    entryPoints: [join(sourceRoot, 'vscode/src/extension.ts')],
    bundle: true,
    platform: 'node',
    external: ['vscode'],
    sourcemap: true,
    write: false,
    outfile,
    plugins: dshSourceRoot === undefined ? [] : [canonicalDshSources(dshSourceRoot)],
  });
  const code = result.outputFiles.find(file => file.path === outfile);
  const sourceMap = result.outputFiles.find(file => file.path === `${outfile}.map`);
  if (!code || !sourceMap) throw new Error('Extension bundler did not produce JavaScript and a sourcemap');
  const map = JSON.parse(sourceMap.text);
  map.sources = map.sources.map(source => {
    if (source.startsWith('dsh:')) {
      const local = posix.normalize(source.slice(4));
      if (local.startsWith('/') || local === '..' || local.startsWith('../')) throw new Error('Invalid canonical DSH sourcemap source');
      return `dsh/${local}`;
    }
    if (source.startsWith(ENTITIES_SOURCE_ROOT)) {
      const path = source.slice(ENTITIES_SOURCE_ROOT.length);
      if (!/^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.ts$/u.test(path)) throw new Error('Invalid published dependency sourcemap source');
      return `npm/entities@4.5.0/src/${path}`;
    }
    if (/^[A-Za-z][A-Za-z0-9+.-]*:/u.test(source) && !source.startsWith('file:') && !isAbsolute(source)) {
      throw new Error('Extension sourcemap contains an unqualified external source');
    }
    const actual = source.startsWith('file:') ? fileURLToPath(source) : resolve(dirname(outfile), source);
    const local = containedRelative(sourceRoot, actual);
    if (local !== undefined) return local;
    const target = dshSourceRoot === undefined ? undefined : containedRelative(dshSourceRoot, actual);
    if (target !== undefined) return `dsh/${target}`;
    throw new Error('Extension sourcemap contains an unqualified external source');
  });
  delete map.sourceRoot;
  if (map.file !== undefined) map.file = basename(outfile);
  const serializedMap = JSON.stringify(map);
  const codeText = Buffer.from(code.contents).toString('utf8');
  const privateMarkers = [sourceRoot, dshSourceRoot, '.companion-paired-', '.building-'].filter(Boolean);
  if (privateMarkers.some(marker => codeText.includes(marker) || serializedMap.includes(marker)
    || codeText.includes(JSON.stringify(marker).slice(1, -1)) || serializedMap.includes(JSON.stringify(marker).slice(1, -1)))) {
    throw new Error('Extension bundle contains private build paths');
  }
  writeFileSync(outfile, code.contents);
  writeFileSync(`${outfile}.map`, `${serializedMap}\n`);
}

function containedRelative(root, path) {
  const local = relative(root, path);
  return local !== '..' && !local.startsWith(`..${sep}`) && !isAbsolute(local)
    ? local.split(sep).join('/') : undefined;
}

// A linked, known DSH target is a distinct canonical namespace, not a symlink-preservation
// shortcut: each resolved target file keeps one identity even when imported through many links.
function canonicalDshSources(target) {
  return {
    name: 'canonical-dsh-sources',
    setup(context) {
      context.onResolve({ filter: /.*/ }, async args => {
        if (args.pluginData?.canonicalDshResolve) return undefined;
        const resolved = await context.resolve(args.path, {
          kind: args.kind, resolveDir: args.resolveDir,
          importer: args.namespace === 'dsh' ? join(target, args.importer) : args.importer,
          namespace: 'file', pluginData: { canonicalDshResolve: true },
        });
        if (resolved.external || resolved.errors.length > 0) return resolved;
        const local = containedRelative(target, resolved.path);
        return local === undefined ? { ...resolved, pluginData: undefined }
          : { ...resolved, path: local, namespace: 'dsh', pluginData: undefined };
      });
      context.onLoad({ filter: /.*/, namespace: 'dsh' }, args => {
        const path = join(target, args.path);
        const loader = { '.js': 'js', '.cjs': 'js', '.mjs': 'js', '.ts': 'ts', '.cts': 'ts', '.mts': 'ts', '.tsx': 'tsx', '.jsx': 'jsx', '.json': 'json' }[extname(path)];
        if (loader === undefined) throw new Error('Unsupported qualified DSH bundle source type');
        return { contents: readFileSync(path, 'utf8'), resolveDir: dirname(path), loader };
      });
    },
  };
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function run(command, args, options = {}) {
  const env = { ...(options.env ?? process.env) };
  delete env.NODE_OPTIONS;
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', ...options, env });
  if (result.status !== 0) throw new Error(`${command} exited with status ${result.status ?? 'unknown'}`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({
    options: {
      version: { type: 'string' },
      payload: { type: 'string' },
      'runtime-id': { type: 'string' },
      output: { type: 'string' },
      'source-root': { type: 'string' },
      'artifact-root': { type: 'string' },
      'dsh-source-root': { type: 'string' },
    },
    strict: true,
  });
  if (values.version === undefined || values.payload === undefined || values['runtime-id'] === undefined) {
    throw new Error('Usage: create-vsix.mjs --version <x.y.z> --payload <runtime-directory> --runtime-id <sha256> [--output <vsix>]');
  }
  const destination = await createVsix({
    version: values.version,
    runtimePayload: resolve(values.payload),
    runtimeId: values['runtime-id'],
    output: values.output === undefined ? undefined : resolve(values.output),
    sourceRoot: values['source-root'] === undefined ? undefined : resolve(values['source-root']),
    artifactRoot: values['artifact-root'] === undefined ? undefined : resolve(values['artifact-root']),
    dshSourceRoot: values['dsh-source-root'] === undefined ? undefined : resolve(values['dsh-source-root']),
  });
  console.log(`Created ${destination}`);
}
