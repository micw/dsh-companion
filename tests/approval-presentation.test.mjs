import assert from 'node:assert/strict';
import test from 'node:test';
import { sharedTranscriptFixture } from './shared-transcript-fixture.mjs';

const callId = 'call-write-file';
const token = '53baee11-f022-4f4b-8858-8ae267625c4c';
const toolCall = { type:'tool-call',turn:3,callId,name:'write',summary:'test.txt',
  detail:JSON.stringify({file_path:'/home/user/Downloads/test.txt',content:'private body',sandbox_permissions:'danger-full-access'}) };
const asked = {type:'approval-asked',turn:3,id:'approval-1',toolName:'write',callId};
const decided = {type:'approval-decided',turn:3,id:'approval-1',outcome:'allowed-once'};
function assertSubject(row) {
  assert.match(row.textContent,/Write file \(write\)/);
  assert.match(row.textContent,/\/home\/user\/Downloads\/test.txt/);
  assert.match(row.textContent,/Full access for this call/);
  assert.doesNotMatch(row.textContent,/private body/);
}

test('live approval keeps action and path beside the one-shot result after the buttons close', async () => {
  const decisions=[];
  const f=sharedTranscriptFixture({answerApproval:async(token,outcome)=>{decisions.push({token,outcome});return true;}});
  try {
    f.process(toolCall);f.process(asked);
    f.process({...asked,type:'approval-pending',token,state:'answerable',reason:'Approve this write?'});
    const row=f.root.querySelector('[data-call-id]');assertSubject(row);
    const buttons=[...row.querySelectorAll('.approval-panel button')];assert.equal(buttons.length,2);
    buttons[0].click();await Promise.resolve();
    assert.equal(buttons.every(button=>button.disabled),true);
    assert.deepEqual(decisions,[{token,outcome:'allowed-once'}]);
    f.process(decided);f.process({...asked,type:'approval-pending',token,state:'closed'});
    assert.match(row.querySelector('.approval-badge').textContent,/Allowed once/i);
    assert.equal(row.querySelectorAll('.approval-panel button').length,0);
    assertSubject(row);
  } finally { f.close(); }
});

test('restore reconstructs the same action and path without answer buttons',()=>{
  const f=sharedTranscriptFixture();
  try {f.process(toolCall);f.process(asked);f.process(decided);
    const row=f.root.querySelector('[data-call-id]');assertSubject(row);
    assert.match(row.querySelector('.approval-badge').textContent,/Allowed once/i);
    assert.equal(row.querySelectorAll('.approval-panel button').length,0);
  } finally {f.close();}
});

test('a delayed Tool call fills an already visible approval row without duplication',()=>{
  const f=sharedTranscriptFixture();
  try {f.process(asked);const row=f.root.querySelector('.process-row');
    assert.match(row.textContent,/Write file \(write\)/);
    f.process(toolCall);assert.equal(f.root.querySelectorAll('.process-row').length,1);
    assert.equal(f.root.querySelector('[data-call-id]'),row);assertSubject(row);
  } finally {f.close();}
});

test('a shell approval shows the literal command rather than inferring a target path',()=>{
  const f=sharedTranscriptFixture();
  try {f.process({type:'tool-call',turn:4,callId:'call-bash',name:'bash',summary:'remove test file',
    detail:JSON.stringify({command:'rm -- /home/user/Downloads/test.txt',sandbox_permissions:'danger-full-access'})});
    f.process({type:'approval-asked',turn:4,id:'approval-bash',toolName:'bash',callId:'call-bash'});
    const row=f.root.querySelector('[data-call-id]');
    assert.match(row.textContent,/Run Bash command \(bash\)/);
    assert.match(row.textContent,/rm -- \/home\/user\/Downloads\/test.txt/);
    assert.doesNotMatch(row.textContent,/Requested path/);
  } finally {f.close();}
});
