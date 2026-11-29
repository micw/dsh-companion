import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const script = readFileSync(new URL('../../../vscode/media/sessions.js', import.meta.url), 'utf8');

test('VS Code discovery displays current and matched titles, freshness, and ignores prior workspace results', () => {
    const dom = new JSDOM('<input id="search"><input type="checkbox" id="all-workspaces"><div id="status"></div><main id="sessions"></main><details id="outline"><details id="outline-inherited"><ul id="outline-inherited-items"></ul></details><ul id="outline-items"></ul><p id="outline-empty"></p></details>', { runScripts: 'outside-only' });
    const {window} = dom;
    const messages: Record<string, unknown>[] = [];
    Reflect.set(window, 'acquireVsCodeApi', () => ({postMessage: (message: Record<string, unknown>) => messages.push(message)}));
    window.eval(script);
    const search = window.document.querySelector<HTMLInputElement>('#search')!;
    const scope = window.document.querySelector<HTMLInputElement>('#all-workspaces')!;
    const send = (data: unknown) => window.dispatchEvent(new window.MessageEvent('message', {data}));
    search.value = 'old';
    scope.dispatchEvent(new window.Event('change'));
    const first = messages.at(-1)!;
    const session = {sessionId: 'session-1', title: 'New title', running: false, updatedAt: 1, completed: true, blank: false, workspaceKind: 'local'};
    const item = {...session, snippet: 'Old <img src=x> title', titleMatch: true, seq: 4};
    const result = {type: 'searchResults', query: 'old', indexing: true, hasMore: false, items: [item]};
    send({...result, requestId: first.requestId});
    assert.match(window.document.body.textContent!, /updating.*New title.*Matched title: Old <img src=x> title/u);
    assert.doesNotMatch(window.document.body.textContent!, /Current title:/u);
    assert.equal(window.document.querySelector('img'), null);
    send({type: 'sessions', phase: 'ready', sessions: [{...session, title: 'Even newer'}]});
    assert.equal(window.document.querySelector('.session-head strong')?.textContent, 'Even newer');
    scope.checked = true;
    scope.dispatchEvent(new window.Event('change'));
    const second = messages.at(-1)!;
    assert.equal(second.allWorkspaces, true);
    send({...result, requestId: first.requestId});
    assert.equal(window.document.querySelector('.session'), null);
    send({...result, requestId: second.requestId});
    window.document.querySelector<HTMLButtonElement>('.session')!.click();
    assert.deepEqual(JSON.parse(JSON.stringify(messages.at(-1))), {type: 'openSession', sessionId: 'session-1'});
    dom.window.close();
});
