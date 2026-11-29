import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** rc3 locks downloadable Office/pnpm archives under the platform resource directory. */
export async function validateResourceLayout(resources) {
  const manifest = JSON.parse(await readFile(join(resources, 'downloads.json'), 'utf8'));
  if (manifest.target !== 'linux-x64' || !/^[a-f0-9]{64}$/u.test(manifest.identity ?? '') ||
      !Array.isArray(manifest.office) || manifest.office.length === 0) {
    throw new Error('Invalid Linux runtime resource download manifest');
  }
  for (const archive of [...manifest.office, manifest.pnpm]) {
    if (!archive || typeof archive.name !== 'string' || typeof archive.version !== 'string' ||
        !/^https:\/\//u.test(archive.url ?? '') || !/^sha512-[A-Za-z0-9+/]+={0,2}$/u.test(archive.integrity ?? '')) {
      throw new Error('Runtime resource archive is missing its locked identity');
    }
  }
  for (const archive of manifest.office) {
    if (typeof archive.directory !== 'string' || !archive.directory.startsWith('node_modules/') ||
        archive.directory.includes('\\') || archive.directory.split('/').some(part => part === '..' || part === '.')) {
      throw new Error('Invalid Office resource archive directory');
    }
  }
  return manifest;
}
