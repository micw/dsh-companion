import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile, mkdir, symlink, truncate, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isLoadMarkdownImageMessage, readSessionMarkdownImage, MAX_MARKDOWN_IMAGE_BYTES } from '../vscode/out/localMarkdownImages.js';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1sAAAAASUVORK5CYII=', 'base64');
const requestId = '178fd0cd-fbc4-4a5b-8849-21acf74eb07d';
test('image requests accept only exact UUID/local path messages', () => {
  assert.equal(isLoadMarkdownImageMessage({ type: 'loadMarkdownImage', requestId, path: 'image.png' }), true);
  for (const file of ['https://user@example.com/a.png', 'file:///a.png', 'data:image/png,foo', '//server/a.png', 'a\\b.png', '', 'x'.repeat(4097), 'a\0.png']) {
    assert.equal(isLoadMarkdownImageMessage({ type: 'loadMarkdownImage', requestId, path: file }), false);
  }
  assert.equal(isLoadMarkdownImageMessage({ type: 'loadMarkdownImage', requestId: 'bad', path: 'a.png' }), false);
  assert.equal(isLoadMarkdownImageMessage({ type: 'loadMarkdownImage', requestId, path: 'a.png', extra: true }), false);
});
test('bounded canonical Session reader rejects escapes, nonfiles, mismatches and oversized images', async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'companion-images-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = path.join(temp, 'session'); await mkdir(root);
  await writeFile(path.join(root, 'ok.png'), png);
  assert.deepEqual(await readSessionMarkdownImage(root, 'ok.png'), { mediaType: 'image/png', data: png.toString('base64') });
  assert.equal((await readSessionMarkdownImage(root, path.join(root, 'ok.png'))).mediaType, 'image/png');
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
  const jpeg = Buffer.from([255, 216, 255, 192, 0, 11, 8, 0, 1, 0, 1, 1, 1, 17, 0, 255, 217]);
  const webp = Buffer.alloc(26); webp.write('RIFF'); webp.writeUInt32LE(18, 4); webp.write('WEBPVP8L', 8); webp.writeUInt32LE(5, 16); webp[20] = 0x2f;
  for (const [name, bytes, mediaType] of [['small.gif', gif, 'image/gif'], ['small.jpg', jpeg, 'image/jpeg'], ['small.webp', webp, 'image/webp']]) {
    await writeFile(path.join(root, name), bytes);
    assert.equal((await readSessionMarkdownImage(root, name)).mediaType, mediaType);
    const huge = Buffer.from(bytes);
    if (name.endsWith('.gif')) { huge.writeUInt16LE(32769, 6); }
    else if (name.endsWith('.jpg')) { huge.writeUInt16BE(32769, 7); }
    else { huge.writeUInt32LE(0x0fffffff, 21); }
    await writeFile(path.join(root, name), huge);
    await assert.rejects(readSessionMarkdownImage(root, name));
  }
  await writeFile(path.join(temp, 'secret.png'), png);
  await symlink(path.join(temp, 'secret.png'), path.join(root, 'escape.png'));
  await symlink(temp, path.join(root, 'outside'));
  await mkdir(path.join(root, 'directory.png'));
  await writeFile(path.join(root, 'html.png'), '<script>secret</script>');
  await writeFile(path.join(root, 'wrong.jpg'), png);
  await writeFile(path.join(root, 'huge.png'), ''); await truncate(path.join(root, 'huge.png'), MAX_MARKDOWN_IMAGE_BYTES + 1);
  const dimensions = Buffer.from(png); dimensions.writeUInt32BE(32769, 16); await writeFile(path.join(root, 'dimensions.png'), dimensions);
  await writeFile(path.join(root, 'broken.png'), png.subarray(0, 33));
  for (const file of ['../secret.png', path.join(temp, 'secret.png'), 'escape.png', 'outside/secret.png', 'directory.png', 'html.png', 'wrong.jpg', 'huge.png', 'dimensions.png', 'broken.png', '/proc/self/environ', 'file:///secret.png']) {
    await assert.rejects(readSessionMarkdownImage(root, file), undefined, file);
  }
  await assert.rejects(readSessionMarkdownImage(undefined, path.join(root, 'ok.png')));
  await assert.rejects(readSessionMarkdownImage('relative', 'ok.png'));
});
