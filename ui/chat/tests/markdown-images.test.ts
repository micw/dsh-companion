import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { createMarkdownRenderer } from '../src/markdown.ts';
import { MarkdownImagesController } from '../src/markdownImages.ts';
import { reconcileTranscriptNodes } from '../src/streaming.ts';

const renderer = createMarkdownRenderer({ allowLocalImages: true });
test('local images require opt-in, remain inert, and portable output suppresses images', () => {
  const source = '![a <b>](<plots/a b.png>)';
  assert.doesNotMatch(createMarkdownRenderer().render(source), /<img|data-image-path/u);
  const html = renderer.render(source);
  assert.match(html, /data-image-path="plots\/a b.png"/u);
  assert.match(html, /alt="a &lt;b&gt;"/u);
  assert.doesNotMatch(html, /\ssrc(?:set)?=/u);
  assert.doesNotMatch(renderer.portable(source), /<img|data-image-path/u);
  for (const path of ['https://example.com/x.png', '//server/x.png', 'file:///tmp/x.png', 'data:image/png;base64,AAAA', 'a.svg']) assert.doesNotMatch(renderer.render(`![alt](${path})`), /<img|data-image-path/u);
  const linked = new JSDOM(renderer.render('[![alt](a.png)](b.png)')).window.document;
  assert.equal(linked.querySelectorAll('a a').length, 0);
  assert.equal(linked.querySelectorAll('img').length, 1);
});

test('controller caches paths, preserves streaming image nodes, and revokes on removal/reset', async () => {
  const dom = new JSDOM('<main></main>'), root = dom.window.document.querySelector('main')!;
  const originalCreate = URL.createObjectURL, originalRevoke = URL.revokeObjectURL;
  const revoked: string[] = []; let created = 0, loads = 0;
  URL.createObjectURL = () => `blob:test-${++created}`; URL.revokeObjectURL = url => { revoked.push(url); };
  const controller = new MarkdownImagesController(root, async () => { loads++; return { mediaType: 'image/png', data: 'iVBORw0KGgo=' }; });
  const settle = async () => { for (let i = 0; i < 15; i++) await Promise.resolve(); };
  try {
    root.innerHTML = renderer.render('![one](a.png) ![two](a.png)'); controller.scan(); await settle();
    assert.equal(loads, 1); assert.equal(created, 1);
    const img = root.querySelector('img')!; assert.equal(img.getAttribute('src'), 'blob:test-1');
    const template = dom.window.document.createElement('template'); template.innerHTML = renderer.render('![one](a.png) ![two](a.png) more');
    reconcileTranscriptNodes(root, template.content); controller.scan(); await settle();
    assert.equal(root.querySelector('img'), img); assert.equal(img.getAttribute('src'), 'blob:test-1'); assert.equal(loads, 1);
    root.replaceChildren(); controller.scan(); await settle(); assert.deepEqual(revoked, ['blob:test-1']);
    controller.reset(); assert.equal(revoked.length, 1);
  } finally { controller.dispose(); URL.createObjectURL = originalCreate; URL.revokeObjectURL = originalRevoke; dom.window.close(); }
});

test('controller failures remain inert without retry until reset', async () => {
  const dom = new JSDOM('<main></main>'), root = dom.window.document.querySelector('main')!;
  let loads = 0;
  const controller = new MarkdownImagesController(root, async () => { loads++; throw new Error('Denied'); });
  try {
    root.innerHTML = renderer.render('![one](denied.png)'); controller.scan();
    for (let i = 0; i < 15; i++) await Promise.resolve();
    controller.scan(); root.innerHTML = renderer.render('![two](denied.png)'); controller.scan();
    for (let i = 0; i < 15; i++) await Promise.resolve();
    assert.equal(loads, 1); assert.equal(root.querySelector('img')!.hasAttribute('src'), false);
    assert.equal(root.querySelector('button')!.textContent, 'Open image');
  } finally { controller.dispose(); dom.window.close(); }
});

test('aggregate 64 MiB budget rejects excess blobs and refunds eviction/reset', async () => {
  const dom = new JSDOM('<main></main>'), root = dom.window.document.querySelector('main')!;
  const originalCreate = URL.createObjectURL, originalRevoke = URL.revokeObjectURL;
  let created = 0; URL.createObjectURL = () => `blob:budget-${++created}`; URL.revokeObjectURL = () => {};
  const controller = new MarkdownImagesController(root, async () => ({ mediaType: 'image/png', data: 'iVBORw0KGgo=' }));
  // Seed accounting instead of allocating 64 MiB of test buffers; production has no budget override.
  const accounting = controller as unknown as { retainedBytes: number };
  accounting.retainedBytes = 64 * 1024 * 1024 - 8;
  const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  try {
    root.innerHTML = renderer.render('![a](a.png) ![b](b.png)'); controller.scan(); await settle();
    assert.equal(created, 1); assert.equal(root.querySelectorAll('img[src]').length, 1);
    assert.equal(accounting.retainedBytes, 64 * 1024 * 1024);
    root.replaceChildren(); controller.scan(); await settle(); assert.equal(accounting.retainedBytes, 64 * 1024 * 1024 - 8);
    controller.reset(); assert.equal(accounting.retainedBytes, 0);
    root.innerHTML = renderer.render('![b](b.png)'); controller.scan(); await settle(); assert.equal(created, 2);
  } finally { controller.dispose(); URL.createObjectURL = originalCreate; URL.revokeObjectURL = originalRevoke; dom.window.close(); }
});

test('controller ignores late completions after reset', async () => {
  const dom = new JSDOM('<main></main>'), root = dom.window.document.querySelector('main')!;
  let loads = 0; let complete!: (value: { mediaType: 'image/png'; data: string }) => void;
  const controller = new MarkdownImagesController(root, () => { loads++; return new Promise(resolve => { complete = resolve; }); });
  root.innerHTML = renderer.render('![one](a.png)'); controller.scan(); await Promise.resolve();
  controller.reset(); root.replaceChildren(); complete({ mediaType: 'image/png', data: 'iVBORw0KGgo=' });
  for (let i = 0; i < 12; i++) await Promise.resolve();
  assert.equal(loads, 1); assert.equal(root.querySelector('img'), null); controller.dispose(); dom.window.close();
});
