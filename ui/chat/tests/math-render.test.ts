import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import katex from 'katex';
import { createMarkdownRenderer } from '../src/markdown';
import type { MathApi } from '../src/math';
import { TranscriptPresenter } from '../src/transcript';

function setup(t: TestContext, loadMath: () => Promise<MathApi>) {
    const dom = new JSDOM('<!doctype html><main></main>');
    const document = dom.window.document;
    const root = document.querySelector('main')!;
    const copied: string[] = [];
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
    Object.defineProperty(globalThis, 'document', { value: document, configurable: true });
    const view = new TranscriptPresenter(root, { markdown: createMarkdownRenderer(), loadMath,
        host: { copy: async value => { copied.push(value); } } });
    t.after(() => {
        view.dispose(); dom.window.close();
        if (previous) Object.defineProperty(globalThis, 'document', previous);
        else Reflect.deleteProperty(globalThis, 'document');
    });
    function send(type: string, ...args: unknown[]) { view.event({ type, args }); view.flush(); }
    return { root, document, copied, send, view };
}

test('loads once for math only, renders real KaTeX DOM and copies the original TeX', async t => {
    let loads = 0;
    const calls: Parameters<MathApi['render']>[2][] = [];
    const { root, copied, send } = setup(t, async () => {
        loads++;
        return { render(source, element, options) {
            calls.push(options);
            katex.render(source, element, options);
        } };
    });
    send('history', 'assistant', 'plain and `$x$`');
    await setImmediate();
    assert.equal(loads, 0);
    const source = String.raw`\frac{a}{b} < 2`;
    send('history', 'assistant', `Inline $x^2$.\n\n$$${source}$$`);
    await setImmediate();
    assert.equal(loads, 1);
    assert.ok(root.querySelector('.math-inline .katex math'));
    assert.ok(root.querySelector('.math-block .katex-display .mfrac'));
    assert.deepEqual(calls.map(o => o.displayMode), [false, true]);
    assert.notEqual(calls[0].macros, calls[1].macros);
    for (const options of calls) {
        assert.equal(options.trust, false);
        assert.equal(options.throwOnError, true);
        assert.equal(options.strict, 'error');
        assert.equal(options.globalGroup, false);
        assert.ok(options.maxSize <= 20 && options.maxExpand <= 500);
    }
    root.querySelector<HTMLButtonElement>('.math-block .copy-code')!.click();
    await setImmediate();
    assert.deepEqual(copied, [source]);
});

test('selection and rendered nodes survive streaming, changed sources render again', async t => {
    const { root, document, send } = setup(t, async () => katex);
    send('assistantDelta', 'Before $x^2$ after');
    const selection = document.getSelection()!;
    const raw = root.querySelector('.math-content')!.firstChild!;
    selection.setBaseAndExtent(raw, 1, raw, 4);
    await setImmediate();
    assert.equal(selection.toString(), 'x^2');
    assert.equal(root.querySelector('.katex'), null);
    selection.removeAllRanges();
    document.dispatchEvent(new document.defaultView!.Event('selectionchange'));
    await setImmediate();
    const rendered = root.querySelector('.katex')!;
    assert.ok(rendered);
    const tail = root.querySelector('p')!.lastChild!;
    selection.setBaseAndExtent(tail, 1, tail, 6);
    send('assistantDelta', ' more');
    await setImmediate();
    assert.equal(root.querySelector('.katex'), rendered);
    assert.equal(selection.toString(), 'after');
    send('assistantSnapshot', 'Before $y^3$ after');
    await setImmediate();
    assert.equal(root.querySelector('annotation')!.textContent, 'y^3');
    assert.ok(!rendered.isConnected);
});

test('late loads skip reset, superseded or disposed nodes and render restored history', async t => {
    let resolve!: (api: MathApi) => void;
    const pending = new Promise<MathApi>(done => { resolve = done; });
    const { root, send, view } = setup(t, () => pending);
    send('assistantDelta', '$a$');
    await setImmediate();
    send('reset');
    send('historyPrependStart');
    send('history', 'assistant', '$b$');
    send('historyPrependEnd');
    send('assistantDelta', '$c$');
    send('assistantSnapshot', '$d$');
    const rendered: string[] = [];
    resolve({ render(source, element, options) { rendered.push(source); katex.render(source, element, options); } });
    await setImmediate();
    assert.deepEqual(rendered, ['b', 'd']);
    assert.equal(root.querySelectorAll('.katex').length, 2);
    send('assistantDelta', ' $e$');
    view.dispose();
    await setImmediate();
    assert.deepEqual(rendered, ['b', 'd']);
});

test('untrusted commands and parser errors stay literal, never partial DOM or error markup', async t => {
    const { root, send } = setup(t, async () => katex);
    const sources = [String.raw`\href{https://example.org}{link}`, String.raw`\htmlClass{copy-code}{x}`,
        String.raw`\includegraphics{image}`, String.raw`\gdef\foo{1}`, String.raw`\foo`, String.raw`\bad{<img src=x>}`];
    for (const source of sources) send('history', 'assistant', `$$${source}$$`);
    await setImmediate();
    assert.deepEqual([...root.querySelectorAll('.math-content')].map(node => node.textContent), sources.map(s => `$$${s}$$`));
    assert.equal(root.querySelector('.katex, .katex-error, img, a'), null);
});

test('large restores yield between batches and reset cancels the rest', async t => {
    let renders = 0;
    const { send, view } = setup(t, async () => ({ render(_source, element) {
        element.textContent = 'rendered';
        if (++renders === 1) queueMicrotask(() => view.reset());
    } }));
    send('history', 'assistant', '$x$ '.repeat(64));
    await setImmediate();
    assert.ok(renders > 0 && renders < 64);
    const before = renders;
    send('history', 'assistant', '$y$');
    await setImmediate();
    assert.equal(renders, before + 1);
});

test('failed loader leaves the inert source visible and copyable', async t => {
    const { root, copied, send } = setup(t, async () => { throw Error('unavailable'); });
    send('history', 'assistant', '$$x^2$$');
    await setImmediate();
    assert.equal(root.querySelector('.math-content')!.textContent, '$$x^2$$');
    root.querySelector<HTMLButtonElement>('.copy-code')!.click();
    await setImmediate();
    assert.deepEqual(copied, ['x^2']);
});
