import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { packageManifests } from './compile-paired.mjs';
import { PRODUCT_PROVIDERS, productProviderRoots } from '../../../scripts/product-packages.mjs';
import { stageInputAllowed } from './fingerprint.mjs';

/** Stages product packages into DSH's flat workspace without importing the providers container. */
export async function stageCompanionPackages(prepared, companionRoot) {
  const sourcePackages = join(companionRoot, 'packages');
  const workspacePackages = new Map();
  for (const [name, [path, manifest]] of await packageManifests(prepared)) {
    workspacePackages.set(name, { version: manifest.version, vendor: relative(prepared, path).split(sep)[0] === 'vendor' });
  }
  for (const [name, [path, manifest]] of await packageManifests(companionRoot)) {
    if (relative(companionRoot, path).split(sep)[0] !== 'packages') continue;
    if (workspacePackages.has(name)) throw new Error(`Duplicate staged workspace package ${name}`);
    workspacePackages.set(name, { version: manifest.version, vendor: false });
  }
  const destinationRoot = join(prepared, 'packages', 'dsh-companion');
  await mkdir(destinationRoot, { recursive: true });
  for (const entry of await readdir(sourcePackages, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === 'providers') continue;
    await stagePackage(join(sourcePackages, entry.name), join(destinationRoot, entry.name), workspacePackages);
  }
  const profileBundles = ['@dsh-companion/bundle'];
  const providerDirectories = new Map();
  for (const entry of await readdir(join(sourcePackages, 'providers'), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const directory = join(sourcePackages, 'providers', entry.name);
    const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
    providerDirectories.set(manifest.name, directory);
  }
  const stagedProviders = new Set();
  const stageProvider = async (directory) => {
    const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
    if (stagedProviders.has(manifest.name)) return;
    stagedProviders.add(manifest.name);
    for (const name of Object.keys(manifest.dependencies ?? {})) {
      const dependency = providerDirectories.get(name);
      if (dependency) await stageProvider(dependency);
    }
    await stagePackage(directory, join(destinationRoot, manifest.name.split('/')[1]), workspacePackages);
  };
  for (const [index, providerRoot] of productProviderRoots(companionRoot).entries()) {
    const sourceManifest = JSON.parse(await readFile(join(providerRoot, 'package.json'), 'utf8'));
    if (sourceManifest.name !== PRODUCT_PROVIDERS[index].name) {
      throw new Error(`Invalid Companion provider bundle at ${providerRoot}`);
    }
    await stageProvider(providerRoot);
    profileBundles.push(sourceManifest.name);
  }
  const cliManifestPath = join(prepared, 'apps', 'cli', 'package.json');
  const cliManifest = JSON.parse(await readFile(cliManifestPath, 'utf8'));
  for (const packageName of profileBundles) cliManifest.dependencies[packageName] = 'workspace:*';
  await writeFile(cliManifestPath, `${JSON.stringify(cliManifest, null, 2)}\n`);
  return profileBundles;
}

async function stagePackage(from, to, workspacePackages) {
  await cp(from, to, { recursive: true, filter: path => stageInputAllowed(path, from) });
  await Promise.all([
    rm(join(to, 'src'), { recursive: true, force: true }),
    rm(join(to, 'tests'), { recursive: true, force: true }),
    rm(join(to, 'tsconfig.json'), { force: true }),
    rm(join(to, 'tsdown.config.ts'), { force: true }),
  ]);
  const manifestPath = join(to, 'package.json');
  const packageManifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (packageManifest.version !== '0.0.0') throw new Error(`Non-neutral staged package ${packageManifest.name}`);
  if (packageManifest.main && !(await stat(join(to, packageManifest.main))).isFile()) {
    throw new Error(`Missing freshly compiled entry point for ${packageManifest.name}`);
  }
  normalizeWorkspaceDependencies(packageManifest, workspacePackages);
  delete packageManifest.devDependencies;
  delete packageManifest.scripts;
  await writeFile(manifestPath, `${JSON.stringify(packageManifest, null, 2)}\n`);
}

/** Bind known runtime packages to the qualified workspace, including literal vendor peers. */
export function normalizeWorkspaceDependencies(manifest, workspacePackages) {
  for (const section of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
    for (const [name, version] of Object.entries(manifest[section] ?? {})) {
      if (typeof version !== 'string') throw new Error(`Invalid staged dependency ${name}`);
      const target = workspacePackages.get(name);
      if (!target) {
        if (/^(?:link|file|workspace):/u.test(version)) throw new Error(`Unknown staged workspace dependency ${name}`);
        continue; // Published external dependencies must not be rewritten by namespace heuristics.
      }
      if (typeof target.version !== 'string' || target.version.length === 0) {
        throw new Error(`Missing target workspace version for ${name}`);
      }
      const exact = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u.test(version);
      if (exact && version !== target.version) {
        throw new Error(`Staged dependency ${name} requires ${version}, target workspace has ${target.version}`);
      }
      if (exact || /^(?:link|file):/u.test(version) || /^workspace:(?:\*|~|\^)$/u.test(version)) {
        manifest[section][name] = target.vendor ? 'workspace:~' : 'workspace:*';
      } else {
        // Preserve non-exact admission constraints: pnpm must reject an incompatible local package,
        // never satisfy it by introducing a second registry instance of Cordis/loader/DSH.
        manifest[section][name] = version.startsWith('workspace:') ? version : `workspace:${version}`;
      }
    }
  }
}
