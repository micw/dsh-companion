import { readFile, lstat } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { parseEnv } from 'node:util';
import { pathToFileURL } from 'node:url';

const refPattern = /^[A-Za-z_][A-Za-z0-9_]*$/;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value, keys) => record(value) && Object.keys(value).every(key => keys.includes(key));

async function privateText(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('invalid-input');
  const metadata = await lstat(path);
  if (!metadata.isFile() || (metadata.mode & 0o077) !== 0 || (process.getuid && metadata.uid !== process.getuid())) throw new Error('invalid-input');
  return readFile(path, 'utf8');
}

/** Read only explicitly named private inputs; never mutate credentials or emit values. */
export async function inventory(configPath, environment = process.env) {
  const config = JSON.parse(await privateText(configPath));
  if (!exact(config, ['sourceRoot', 'credentialFile', 'environmentDefinition', 'decisions']) || typeof config.sourceRoot !== 'string' || !isAbsolute(config.sourceRoot)) throw new Error('invalid-input');
  const definition = JSON.parse(await privateText(config.environmentDefinition));
  if (!exact(definition, ['processRefs', 'projectEnvFile', 'userEnvFile']) || !Array.isArray(definition.processRefs) || definition.processRefs.some(ref => typeof ref !== 'string' || !refPattern.test(ref))) throw new Error('invalid-input');
  const yaml = createRequire(join(config.sourceRoot, 'packages/credentials/credentials-local/package.json'))('yaml');
  const document = yaml.parseDocument(await privateText(config.credentialFile), { uniqueKeys: true });
  if (document.errors.length !== 0) throw new Error('invalid-input');
  const stored = document.toJS({ maxAliasCount: 0 });
  if (!record(stored) || stored.version !== 1 || (stored.refs !== undefined && !record(stored.refs))) throw new Error('invalid-input');
  for (const [ref, value] of Object.entries(stored.refs ?? {})) {
    if (!refPattern.test(ref) || typeof value !== 'string' || !definition.processRefs.includes(ref)) throw new Error('invalid-input');
  }
  const decisions = config.decisions ?? {};
  if (!record(decisions) || Object.entries(decisions).some(([ref, decision]) => !refPattern.test(ref) || !['accept-stored', 'preserve-environment'].includes(decision))) throw new Error('invalid-input');
  const layers = { process: Object.fromEntries(definition.processRefs.map(ref => [ref, environment[ref]])) };
  for (const [source, key] of [['project-env', 'projectEnvFile'], ['user-env', 'userEnvFile']]) {
    layers[source] = definition[key] === undefined ? {} : parseEnv(await privateText(definition[key]));
  }
  const conflicts = [];
  for (const ref of Object.keys(stored.refs ?? {}).sort()) {
    if (stored.refs[ref] === '') continue;
    // Target resolves process separately, then project/user as one ordered
    // fallback. An empty project entry shadows user before empty-as-absent.
    const processValue = layers.process[ref];
    const fallbackSource = Object.hasOwn(layers['project-env'], ref) ? 'project-env' : 'user-env';
    const fallbackValue = layers[fallbackSource][ref];
    const source = typeof processValue === 'string' && processValue !== '' ? 'process' : typeof fallbackValue === 'string' && fallbackValue !== '' ? fallbackSource : undefined;
    if (source) conflicts.push({ ref, sources: ['stored', source] });
  }
  // Choosing environment cannot be achieved by a read-only report: it stays
  // blocked until a separate approved migration removes the stored conflict.
  const blocked = conflicts.some(({ ref }) => decisions[ref] !== 'accept-stored');
  return { blocked, count: conflicts.length, conflicts };
}

export async function main(argv = process.argv.slice(2)) {
  try {
    if (argv.length !== 2 || argv[0] !== '--config') throw new Error('invalid-input');
    const result = await inventory(resolve(argv[1]));
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return result.blocked ? 2 : 0;
  } catch {
    // Even parser diagnostics and filesystem paths can contain secret text.
    process.stdout.write('{"blocked":true,"count":0,"conflicts":[],"inputAccepted":false}\n');
    return 3;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exitCode = await main();
