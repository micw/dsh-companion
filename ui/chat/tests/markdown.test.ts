import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createMarkdownRenderer, parseFileLinkTarget, renderMarkdown, renderPortableMarkdown } from '../src/markdown.ts';

test('shared content and theme CSS remain transcript-scoped and style common presenter controls', () => {
  const content = readFileSync(new URL('../src/content.css', import.meta.url), 'utf8');
  for (const name of ['content', 'theme-light', 'theme-vscode']) {
    const css = readFileSync(new URL(`../src/${name}.css`, import.meta.url), 'utf8');
    const withoutComments = css.replace(/\/\*[\s\S]*?\*\//gu, '');
    for (const match of withoutComments.matchAll(/(?:^|[{}])\s*([^{}]+)\{/gu)) {
      const selector = match[1].trim();
      if (!selector.startsWith('@')) assert.ok(selector.startsWith('.companion-transcript'), selector);
    }
    assert.doesNotMatch(withoutComments, /(?:^|[},])\s*(?:body|html|:root)\b/u);
  }
  for (const name of ['turn-process', 'process-row', 'approval-panel', 'approval-badge', 'retry-detail', 'turn-summary-footer', 'stat-trigger', 'stat-panel', 'message-copy', 'mermaid-rendered']) assert.ok(content.includes(`.${name}`), name);
  assert.match(content, /@media \(pointer: coarse\), \(max-width: 640px\)/u);
  assert.match(content, /\.mermaid-rendered pre \{ display: none; \}/u);
});

test('browser links stay safe and local references never navigate against the gateway', () => {
  const html = renderMarkdown('[web](https://example.com/docs) [source](src/app.ts#L2-L4) ./Makefile');
  assert.match(html, /href="https:\/\/example.com\/docs" rel="noopener noreferrer"/u);
  assert.match(html, /href="#" class="dsh-file-link" data-file-path="src\/app.ts" data-file-line="2" data-file-end-line="4"/u);
  assert.match(html, /data-file-path="\.\/Makefile"/u);
  assert.doesNotMatch(html, /href="(?:src\/|\.\/)|data-vscode-context/u);
});

test('trusted platform decoration sees only validated targets', () => {
  const targets: unknown[] = [];
  const renderer = createMarkdownRenderer({ decorateLink(token, target) {
    targets.push(target);
    token.attrSet('data-test-host', target.kind);
  } });
  const source = '[web](https://example.com) [file](src/app.ts:5) [bad](command:run)';
  assert.match(renderer.render(source), /data-test-host="external"/u);
  assert.deepEqual(targets, [{ kind: 'external', href: 'https://example.com' }, { kind: 'file', path: 'src/app.ts', line: 5 }]);
  assert.doesNotMatch(renderer.portable(source), /data-test-host|data-file-path|copy-code/u);
});

test('images are escaped alt text only in live and portable output', () => {
  for (const render of [renderMarkdown, renderPortableMarkdown]) {
    const html = render('![outside *image*](https://example.com/tracker.png)\n\n<script>bad</script>');
    assert.match(html, /outside image/u);
    assert.doesNotMatch(html, /<img|<script>|tracker.png/u);
    assert.match(html, /&lt;script&gt;/u);
  }
});

test('VS Code remote image placeholders are inert and do not change local image loading', () => {
  const renderer = createMarkdownRenderer({ allowExternalImageActions: true, allowLocalImages: true });
  const source = '![Remote](https://example.com/a.png) ![Local](./chart.png)';
  const html = renderer.render(source);
  assert.match(html, /data-external-image="https:\/\/example\.com\/a\.png"/u);
  assert.match(html, /Load external image from example\.com: Remote/u);
  assert.match(html, /<img data-local-image-path="\.\/chart\.png"/u);
  assert.doesNotMatch(html, /\ssrc\s*=/u);
  assert.doesNotMatch(renderer.portable(source), /<img|<button|example\.com/u);
  for (const url of ['http://example.com/a.png', 'https://user@example.com/a.png', '//example.com/a.png', 'data:image/png;base64,abc']) {
    assert.doesNotMatch(renderer.render(`![Alt](${url})`), /data-external-image|<img/u, url);
  }
});

test('portable HTML preserves explicit relative references but rejects executable schemes', () => {
  const html = renderPortableMarkdown('[file](src/app.ts:2)\n\n```ts\nconst n = 1;\n```');
  assert.match(html, /href="src\/app.ts:2"/u);
  assert.doesNotMatch(html, /copy-code|data-file|data-vscode/u);
  for (const href of ['javascript:alert(1)', 'data:text/html,bad', 'command:run', 'vscode:run', 'file://other-host/a', '//evil.example/a', 'javascript%3Aalert', '%2F%2Fevil.example/a', '/%5Cevil.example/a', '%5Cevil.example/a']) {
    assert.equal(parseFileLinkTarget(href), undefined, href);
    assert.doesNotMatch(renderPortableMarkdown(`[bad](${href})`), /<a /u, href);
  }
});

test('line ranges and bare paths preserve platform-neutral file targets', () => {
  assert.deepEqual(parseFileLinkTarget('file:///tmp/a%20b.ts#L2-L9'), { path: '/tmp/a b.ts', line: 2, endLine: 9 });
  assert.equal(parseFileLinkTarget('src/a.ts#L9-L2'), undefined);
  const html = renderMarkdown('src/app.ts:2 `src/code.ts:4` [source](src/a.ts#L3-L5)');
  assert.equal((html.match(/class="dsh-file-link"/gu) ?? []).length, 2);
  assert.match(html, /<code>src\/code.ts:4<\/code>/u);
});

test('closed Mermaid fences alone receive completion markers and accessible controls', () => {
  assert.doesNotMatch(renderMarkdown('```mermaid\ngraph TD\nA-->B'), /mermaid-block|data-mermaid-closed/u);
  assert.match(renderMarkdown('```mermaid\ngraph TD\nA-->B\n```'), /class="code-block mermaid-block" data-mermaid-closed="true"/u);
  assert.match(renderMarkdown('~~~mermaid\ngraph TD\nA-->B\n~~~'), /data-mermaid-closed="true"/u);
  assert.doesNotMatch(renderMarkdown('```ts\ngraph TD\nA-->B\n```'), /mermaid-block/u);
  assert.match(renderMarkdown('```\nhello\n```'), /type="button" class="copy-code" aria-label="Copy code"/u);
});

test('common Markdown structure and line breaks match existing chat HTML', () => {
  const html = renderMarkdown('# Heading\n\none\ntwo\n\n- item\n\n> quote\n\n| a | b |\n| - | - |\n| 1 | 2 |');
  for (const tag of ['h1', 'br', 'ul', 'blockquote', 'table']) assert.match(html, new RegExp(`<${tag}[ >]`, 'u'));
});
