import assert from 'node:assert/strict';
import test from 'node:test';
import { TabStatusProjection } from '../vscode/out/tabStatus.js';

test('running, unseen completion, and viewing a finished turn', () => {
  const status = new TabStatusProjection();
  assert.equal(status.status, 'seen');
  status.setRunning(true);
  assert.equal(status.status, 'running');
  status.end(100, 'completed');
  assert.equal(status.status, 'running');
  assert.equal(status.acknowledge(), undefined);
  status.setRunning(false);
  assert.equal(status.status, 'finished');
  assert.equal(status.acknowledge(), 100);
  assert.equal(status.status, 'seen');
});

test('failed turns stay red until viewed, and a later run supersedes them', () => {
  const status = new TabStatusProjection();
  status.end(100, 'error');
  assert.equal(status.status, 'error');
  status.setRunning(true);
  assert.equal(status.status, 'running');
  status.end(200, 'completed');
  status.setRunning(false);
  assert.equal(status.status, 'finished');
  assert.equal(status.acknowledge(), 200);
  assert.equal(status.status, 'seen');
});

test('subtasks keep the working icon and defer acknowledgement until all work finishes', () => {
  const status = new TabStatusProjection();
  status.setRunning(true);
  status.setBackgroundActive(true);
  status.end(100, 'completed');
  status.setRunning(false);
  assert.equal(status.status, 'running');
  assert.equal(status.acknowledge(), undefined);
  status.setBackgroundActive(false);
  assert.equal(status.status, 'finished');
  assert.equal(status.acknowledge(), 100);
  status.setBackgroundActive(true);
  assert.equal(status.status, 'running');
  status.setBackgroundActive(false);
  assert.equal(status.status, 'seen');
});

test('background settlement neither ends a running Turn nor masks a restored failure', () => {
  const status = new TabStatusProjection(100);
  status.setBackgroundActive(true);
  status.end(200, 'error');
  assert.equal(status.acknowledge(), undefined);
  status.setRunning(true);
  status.setBackgroundActive(false);
  assert.equal(status.status, 'running');
  status.setRunning(false);
  assert.equal(status.status, 'error');
  assert.equal(status.acknowledge(), 200);
});

test('replayed completion waits for the restored background baseline even when the tab is visible', () => {
  const status = new TabStatusProjection(50, true);
  status.end(100, 'completed');
  assert.equal(status.status, 'seen');
  assert.equal(status.acknowledge(), undefined);
  status.setBackgroundActive(true);
  assert.equal(status.status, 'running');
  assert.equal(status.acknowledge(), undefined);
  status.setBackgroundActive(false);
  assert.equal(status.status, 'finished');
  assert.equal(status.acknowledge(), 100);
});

test('an armed goal bridges idle rounds independently of the Turn and other background work', () => {
  const status = new TabStatusProjection(0, true, true);
  status.end(100, 'completed');
  status.setBackgroundActive(false);
  assert.equal(status.acknowledge(), undefined);
  status.setGoal('active', 'unknown');
  assert.equal(status.status, 'seen');
  assert.equal(status.acknowledge(), undefined);
  status.setGoal('active', 'armed');
  status.setRunning(true);
  status.end(200, 'completed');
  status.setRunning(false);
  assert.equal(status.status, 'running');
  assert.equal(status.acknowledge(), undefined);
  status.setBackgroundActive(true);
  status.setGoal('paused', 'unknown');
  assert.equal(status.status, 'running');
  status.setBackgroundActive(false);
  for (const phase of ['paused', 'blocked', 'complete', undefined]) {
    status.setGoal(phase, 'unknown');
    assert.equal(status.status, 'finished');
  }
  status.setGoal('active', 'disarmed');
  assert.equal(status.status, 'finished');
  assert.equal(status.acknowledge(), 200);
});

test('restore reconstructs the last unseen result without rewinding on older history', () => {
  const status = new TabStatusProjection(100);
  status.end(200, 'error');
  status.end(50, 'completed');
  assert.equal(status.status, 'error');
  assert.equal(status.acknowledge(), 200);
  assert.equal(status.status, 'seen');
  const restored = new TabStatusProjection(200);
  restored.end(50, 'error');
  restored.end(200, 'error');
  assert.equal(restored.status, 'seen');
});
