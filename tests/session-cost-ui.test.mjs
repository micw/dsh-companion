import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../vscode/media/main.js', import.meta.url), 'utf8');
function fixture() {
  const context = vm.createContext({
    sessionCostRow: {}, sessionCostSummary: {}, sessionInfoPanel: { hidden: true },
    sessionCostBreakdown: { replaceChildren() { this.rows = []; } },
    appendStatRows(panel, rows) { panel.rows = Object.fromEntries(rows); },
  });
  for (const name of ['isRecord', 'isCount', 'isMonetaryAmount', 'isCostSummary', 'isCostDetail', 'titleCase',
    'formatMoney', 'incompleteSessionCost', 'compactCostSummary', 'appendCostBreakdown', 'renderSessionCost']) {
    const fn = source.match(new RegExp(`function ${name}\\([\\s\\S]*?\\n\\}`))?.[0];
    assert.ok(fn, name); vm.runInContext(fn, context);
  }
  return context;
}
const amount = { currency: 'USD', nanos: 12999999 };
const cost = { totals: [amount], breakdown: [{ ...amount, kind: 'estimated', calls: 2 }] };

test('session cost labels partial-only coverage and restores the legacy complete and unavailable states', () => {
  const c = fixture();
  c.sessionCost = { ...cost, coverage: { accountedTurns: 0, partiallyAccountedTurns: 1, unaccountedTurns: 0 } };
  c.renderSessionCost();
  assert.equal(c.sessionCostSummary.textContent, '≥$0.012 known');
  assert.deepEqual(c.sessionCostBreakdown.rows, {
    'Known subtotal (USD)': '≥$0.012999999 known', 'Accounted turns': '0',
    'Partially accounted turns': '1', 'Unaccounted turns': '0', 'Estimated · 2 calls (USD)': '$0.012999999',
  });
  c.sessionCost = { ...cost, coverage: { accountedTurns: 1, unaccountedTurns: 0 } };
  c.renderSessionCost();
  assert.equal(c.sessionCostSummary.textContent, '~$0.013');
  assert.equal(c.sessionCostBreakdown.rows['Total (USD)'], '$0.013');
  c.sessionCost = undefined; c.renderSessionCost();
  assert.equal(c.sessionCostRow.hidden, true);
  assert.equal(c.sessionCostSummary.textContent, '');
});

test('session cost rejects malformed coverage and turn-specific fields', () => {
  const c = fixture();
  const counts = { accountedTurns: 1, unaccountedTurns: 0 };
  for (const partiallyAccountedTurns of [-0, -1, 0.5, '1', null, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(c.isCostSummary({ ...cost, coverage: { ...counts, partiallyAccountedTurns } }), false);
  }
  assert.equal(c.isCostSummary({ ...cost, coverage: { ...counts, partial: 1 } }), false);
  assert.equal(c.isCostSummary({ ...cost, callCoverage: { accountedCalls: 2, unaccountedCalls: 1 } }), false);
});
