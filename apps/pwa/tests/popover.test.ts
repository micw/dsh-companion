import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { setupPopover } from '../src/popover';

test('bottom session information popover closes on Escape, outside click and session reset', () => {
  const dom = new JSDOM('<button id="trigger" aria-expanded="false" aria-controls="panel"></button><div id="panel" class="composer-popover" hidden><span>Info</span></div><main></main>');
  const doc = dom.window.document;
  const trigger = doc.getElementById('trigger') as HTMLButtonElement, panel = doc.getElementById('panel')!;
  const close = setupPopover(trigger, panel);
  trigger.click(); assert.equal(panel.hidden, false); assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  panel.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(panel.hidden, true); assert.equal(doc.activeElement, trigger);
  trigger.click(); doc.querySelector('main')!.click(); assert.equal(panel.hidden, true);
  trigger.click(); close(); assert.equal(panel.hidden, true); assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  dom.window.close();
});
