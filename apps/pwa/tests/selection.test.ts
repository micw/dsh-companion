import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { persistSelection, readSelection, selectionKey } from '../src/selection';
const create = (suffix = '') => new JSDOM('', { url: `https://gateway.example/dsh/${suffix}` });
test('selection roundtrip is scoped and contains only versioned IDs; empty runtime clears', () => {
  const dom = create('?other=keep'); const w = dom.window;
  persistSelection(w, 'r', 's');
  assert.deepEqual(JSON.parse(w.sessionStorage.getItem(selectionKey(w.document.baseURI))!), { version: 1, runtime: 'r', session: 's' });
  assert.equal(new URL(w.document.URL).searchParams.get('other'), 'keep');
  w.history.replaceState(null, '', '/dsh/');
  assert.deepEqual(readSelection(w), { version: 1, runtime: 'r', session: 's' });
  assert.notEqual(selectionKey(w.document.baseURI), selectionKey('https://other.example/dsh/'));
  assert.notEqual(selectionKey(w.document.baseURI), selectionKey('https://gateway.example/other/'));
  persistSelection(w, 'other', ''); assert.equal(new URL(w.document.URL).searchParams.has('session'), false);
  persistSelection(w, '', ''); assert.equal(w.sessionStorage.length, 0); dom.window.close();
});
test('corrupt, unexpected fields, versions and invalid IDs are ignored', () => {
  const dom = create(); const w = dom.window;
  for (const value of ['{', 'null', JSON.stringify({ version: 2, runtime: 'r', session: 's' }), JSON.stringify({ version: 1, runtime: 'r', session: 's', token: 'secret' }), JSON.stringify({ version: 1, runtime: '', session: 's' }), JSON.stringify({ version: 1, runtime: 'r'.repeat(129), session: '' }), JSON.stringify({ version: 1, runtime: 'r', session: 's'.repeat(257) }), JSON.stringify({ version: 1, runtime: 'r', session: '\n' })]) {
    w.sessionStorage.setItem(selectionKey(w.document.baseURI), value);
    assert.deepEqual(readSelection(w), { version: 1, runtime: '', session: '' });
  }
  dom.window.close();
});
test('explicit URL keys suppress saved selection, including empty and unknown IDs', () => {
  for (const query of ['?runtime=unknown&session=missing', '?runtime=', '?session=unknown']) {
    const dom = create(query); const w = dom.window;
    w.sessionStorage.setItem(selectionKey(w.document.baseURI), JSON.stringify({ version: 1, runtime: 'saved', session: 'saved' }));
    assert.deepEqual(readSelection(w), { version: 1, runtime: new URL(w.document.URL).searchParams.get('runtime') ?? '', session: new URL(w.document.URL).searchParams.get('session') ?? '' });
    dom.window.close();
  }
});
test('denied storage getter and history do not throw or prevent independent URL persistence', () => {
  const dom = create(); const w = dom.window;
  Object.defineProperty(w, 'sessionStorage', { get() { throw new Error('denied'); } });
  assert.equal(readSelection(w).runtime, '');
  Object.defineProperty(w, 'localStorage', { get() { throw new Error('denied'); } });
  assert.doesNotThrow(() => persistSelection(w, 'r', 's'));
  assert.equal(new URL(w.document.URL).searchParams.get('session'), 's');
  w.history.replaceState = () => { throw new Error('denied'); };
  assert.doesNotThrow(() => persistSelection(w, 'r', 's')); dom.window.close();
});


test('fresh installed-app launch restores last device selection without tab state or URL', () => {
  const first = create(); persistSelection(first.window, 'runtime-one', 'session-one');
  const key = selectionKey(first.window.document.baseURI);
  const saved = first.window.localStorage.getItem(key)!;
  assert.deepEqual(JSON.parse(saved), { version: 1, runtime: 'runtime-one', session: 'session-one' });
  const reopened = create(); reopened.window.localStorage.setItem(key, saved);
  assert.equal(reopened.window.sessionStorage.length, 0);
  assert.deepEqual(readSelection(reopened.window), { version: 1, runtime: 'runtime-one', session: 'session-one' });
  reopened.window.sessionStorage.setItem(key, JSON.stringify({ version: 1, runtime: 'tab-runtime', session: 'tab-session' }));
  assert.equal(readSelection(reopened.window).session, 'tab-session');
  persistSelection(reopened.window, '', ''); assert.equal(reopened.window.localStorage.getItem(key), null);
  first.window.close(); reopened.window.close();
});
test('denied tab storage still restores device selection without saving credentials or content', () => {
  const dom = create(), w = dom.window;
  Object.defineProperty(w, 'sessionStorage', { get() { throw new Error('denied'); } });
  persistSelection(w, 'runtime', 'session'); w.history.replaceState(null, '', '/dsh/');
  assert.deepEqual(readSelection(w), { version: 1, runtime: 'runtime', session: 'session' });
  assert.equal(w.localStorage.length, 1);
  assert.deepEqual(Object.keys(JSON.parse(w.localStorage.getItem(selectionKey(w.document.baseURI))!)).sort(), ['runtime', 'session', 'version']);
  dom.window.close();
});
