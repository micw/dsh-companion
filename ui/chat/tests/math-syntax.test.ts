import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { createMarkdownRenderer, renderMarkdown, renderPortableMarkdown } from '../src/markdown.ts';

const live = (source: string) => JSDOM.fragment(renderMarkdown(source));

test('inline TeX is captured before escaping, emphasis, entities and file links', () => {
  const tex = String.raw`  \{x_i\} + **y** < z & "q" &lt; ./file.ts  `;
  const raw = `\\(${tex}\\)`;
  const doc = live(`Before ${raw} and $a \\$ b$ after.`);
  const nodes = doc.querySelectorAll('p > span.math-inline');
  assert.deepEqual(Array.from(nodes, node => node.getAttribute('data-math-source')), [tex, 'a \\$ b']);
  assert.equal(nodes[0].querySelector('.math-content')?.textContent, raw);
  assert.equal(doc.querySelector('button, a, strong, em'), null);
});

test('standalone displays interrupt paragraphs, preserve spaces and escape source in both contexts', () => {
  const tex = '  a < b & "x" \\begin{matrix}\nc \\\\ d \\end{matrix} </span><img src=x>  ';
  const blocks = [`\\[\n${tex}\n\\]`, `$$\n${tex}\n$$`, '```math\n' + tex + '\n```'];
  for (const raw of blocks) {
    const doc = live(`Before\n${raw}\nAfter`);
    const block = doc.querySelector('p + div.math-block')!;
    assert.equal(block.getAttribute('data-math-source'), tex);
    assert.equal(block.querySelector('.math-content')?.textContent, raw);
    assert.equal(block.querySelector('.math-content + button.copy-code[type="button"][aria-label="Copy LaTeX"]')?.textContent, 'Copy');
    assert.equal(doc.querySelector('img, pre, code, a'), null);
    assert.equal(block.nextElementSibling?.textContent, 'After');
  }
  for (const raw of ['$$x + y$$', '\\[x + y\\]', '> $$\n> x + y\n> $$', '- \\[x + y\\]']) {
    assert.equal(live(raw).querySelector('.math-block')?.getAttribute('data-math-source'), 'x + y');
  }
});

test('portable HTML retains all math delimiters without controls or live markup', () => {
  const raw = [String.raw`\(a_1 \{x\}\)`, '$x**y**z$', '\\[a < b\\]', '$$\nx & y\n$$', '```math\na < b\n```'];
  const doc = JSDOM.fragment(renderPortableMarkdown(raw.join('\n\n')));
  for (const source of raw) assert.ok(doc.textContent?.includes(source), source);
  assert.equal(doc.querySelector('button, [data-math-source], .math-content, strong'), null);
});

test('code, escapes, prices, shell, links and image descriptions remain Markdown', () => {
  const snippets = ['`$x$ \\(y\\)`', '    $$x$$', '```js\n$x$\n\\[y\\]\n```', '```math\nx', '````math\nx\n```',
    String.raw`\$x\$ \\(x\\) \\[y\\]`, 'Cost $5, $10.20 or US$25. $5-$10. $42$ $12.30 USD$',
    'echo $HOME/bin:$PATH ${USER} $(pwd) $1 $$', '$PATH$ ${USER}$ $(echo hi)$ $(pwd)$', '$a https://example.com b$',
    '[see $x$ and \\(x\\)](src/$x$.ts)', 'https://example.com/a/$x$', '![alt $x$](a.png)'];
  for (const raw of snippets) assert.doesNotMatch(renderMarkdown(raw), /data-math-source/u, raw);
  assert.match(renderMarkdown('[$x$](src/$x$.ts)'), /data-file-path="src\/\$x\$\.ts"/u);
  const host = createMarkdownRenderer({ allowLocalImages: true });
  assert.match(host.render('![alt $x$](a.png)'), /alt="alt \$x\$"/u);
  assert.equal(live('Cost $5 and $10. Then $2x+3$.').querySelector('.math-inline')?.textContent, '$2x+3$');
});

test('only complete matching delimiters yield math; incomplete TeX stays visible', () => {
  for (const raw of ['$', '$x', '$ x$', '$x $', '$$x$', '$x$$', '$$$x$$$', '$$', '$a\nb$', '\\(x\\]', '\\[x\\)', '\\(\\)', '\\[ \\]', '$x `code` y$', '$x [a](b) y$']) {
    assert.doesNotMatch(renderMarkdown(raw), /data-math-source/u, raw);
  }
  for (const raw of ['\\(x\\]', '\\[x\\)', '\\(\\{x_i\\} *a*', '$\\frac{a}{b} *x*', '\\[\n\\{x_i\\} *a*', '$$\n\\{x_i\\} *a*']) {
    assert.equal(live(raw).querySelector('p')?.textContent, raw);
  }
  assert.match(renderMarkdown('\\(open `code`'), /<code>code<\/code>/u);
  assert.match(renderMarkdown('$5 **sale**'), /<strong>sale<\/strong>/u);
});

test('oversized candidates fall back without blocking subsequent valid math', () => {
  const long = 'a'.repeat(17000);
  for (const raw of [`$${long}$`, `\\(${long}\\)`, `$$${long}$$`, `\\[${long}\\]`, '```math\n' + long + '\n```']) {
    const doc = live(`${raw}\n\n$y$`);
    assert.deepEqual(Array.from(doc.querySelectorAll('[data-math-source]'), node => node.textContent), ['$y$']);
  }
});
