import assert from 'node:assert/strict';
import test from 'node:test';
import { brotliCompressSync } from 'node:zlib';
import { verifySeaPrivacy } from '../runtime/dsh/scripts/sea-privacy.mjs';

function asset(name, value) {
  const size = Buffer.alloc(8);
  size.writeBigUInt64LE(BigInt(value.length));
  return Buffer.concat([Buffer.from(name), size, value]);
}
function fixture(file, text, padding = 0) {
  const entry = brotliCompressSync(Buffer.from(text));
  const offsets = { '/node/package.json': [0, entry.length], [file]: [0, entry.length + padding] };
  return Buffer.concat([asset('__pkg_manifest__', Buffer.from(JSON.stringify({ compression: 2, offsets }))),
    asset('__pkg_archive__', entry)]);
}

test('inspect compressed SEA files without relying on cleartext binary scans', () => {
  assert.equal(verifySeaPrivacy(fixture('/node/index.js', 'export default 1'), []), 2);
  assert.throws(() => verifySeaPrivacy(fixture('/node/index.js', '//#region /private/build/module'), ['/private/build']), /private build/);
  assert.throws(() => verifySeaPrivacy(fixture('/node/index.js', '//#region ../.companion-build-xyz'), []), /private build/);
  assert.throws(() => verifySeaPrivacy(fixture('/node/node_modules/.pnpm/lock.yaml', 'deployment'), []), /installation state/);
  assert.throws(() => verifySeaPrivacy(fixture('/node/index.js', 'x', 1), []), /range/);
  assert.throws(() => verifySeaPrivacy(Buffer.from('not a SEA'), []), /Missing SEA asset/);
});
