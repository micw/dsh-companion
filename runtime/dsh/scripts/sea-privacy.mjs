import { brotliDecompressSync } from 'node:zlib';

// The reviewed enhanced pkg format stores each resource in its own Brotli
// frame. Searching only the executable bytes misses embedded paths.
export function verifySeaPrivacy(executable, roots) {
  const markers = [...roots, '.companion-build-', '.companion-paired-', '.dsh-companion-dsh-source-linux-x64']
    .filter(Boolean).map(value => Buffer.from(value));
  const check = bytes => {
    if (markers.some(marker => bytes.includes(marker))) throw new Error('SEA contains private build metadata');
  };
  function asset(name) {
    const offset = executable.lastIndexOf(name);
    const sizeOffset = offset + name.length;
    if (offset < 0 || sizeOffset + 8 > executable.length) throw new Error(`Missing SEA asset: ${name}`);
    const size = Number(executable.readBigUInt64LE(sizeOffset));
    const start = sizeOffset + 8;
    if (size <= 0 || size > executable.length - start) throw new Error(`Invalid SEA asset size: ${name}`);
    return executable.subarray(start, start + size);
  }
  const metadata = asset('__pkg_manifest__');
  const archive = asset('__pkg_archive__');
  check(metadata);
  const manifest = JSON.parse(metadata.toString());
  if (manifest.compression !== 2 || !Object.hasOwn(manifest.offsets, '/node/package.json')) {
    throw new Error('Unsupported enhanced SEA manifest');
  }
  for (const [file, [start, length]] of Object.entries(manifest.offsets)) {
    if (['/node/node_modules/.modules.yaml', '/node/node_modules/.pnpm-workspace-state-v1.json',
      '/node/node_modules/.pnpm/lock.yaml'].includes(file)) throw new Error('SEA includes pnpm installation state');
    if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(length) || length < 1
      || length > archive.length - start) throw new Error('Invalid SEA entry range');
    check(brotliDecompressSync(archive.subarray(start, start + length), { maxOutputLength: 256 * 1024 * 1024 }));
  }
  return Object.keys(manifest.offsets).length;
}
