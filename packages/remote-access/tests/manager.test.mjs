import test from 'node:test'
import assert from 'node:assert/strict'
import { AccessManager, CredentialRestoreFailure } from '../lib/manager.js'
import { decodeRemoteCommand } from '../lib/protocol.js'
const secret = 'x'.repeat(40)
function fixture() {
 let config = { revision: 0, enabled: false, gatewayUrl: '', displayName: '', runtimeId: '' }
 let token
 let fail = false
 let restarts = 0
 const manager = new AccessManager({ config: () => config, describe: async () => ({ configured: token !== undefined, writable: true }),
  resolve: async () => token, set: async value => { token = value }, unset: async () => { token = undefined },
  edit: async value => { if (fail) throw Error('private failure'); config = value }, restart: () => { restarts++ } })
 return { manager, token: () => token, fail: () => { fail = true }, restarts: () => restarts }
}
const save = { kind: 'save', revision: 0, enabled: true, gatewayUrl: 'https://gateway.example/dsh', displayName: 'Runtime', token: secret }
test('strict decoder rejects extra fields and unsafe targets without echoing secrets', () => {
 for (const command of [{kind:'load',token:secret}, {...save,gatewayUrl:'http://example.com/'}, {...save,gatewayUrl:'https://user:password@example.com/'}, {...save,token:'short'}, {...save,displayName:'<script>'}]) {
  assert.throws(() => decodeRemoteCommand(command), error => !error.message.includes(secret))
 }
})
test('save mints stable identity and never returns token', async () => {
 const f = fixture(); const signal = new AbortController().signal
 const first = await f.manager.manage(save, signal)
 assert.equal(first.revision, 1); assert.equal(first.tokenConfigured, true); assert.ok(first.runtimeId)
 assert.equal(JSON.stringify(first).includes(secret), false)
 const second = await f.manager.manage({...save, revision:1, token:undefined}, signal)
 assert.equal(second.runtimeId, first.runtimeId); assert.equal(f.token(),secret)
 await assert.rejects(f.manager.manage(save,signal))
 const disconnected = await f.manager.manage({kind:'disconnect',revision:2},signal)
 assert.equal(disconnected.enabled,false); assert.equal(disconnected.state,'disabled'); assert.equal(f.token(),secret)
})
test('failed configuration write restores old credential including absence', async () => {
 const f=fixture(); f.fail()
 await assert.rejects(f.manager.manage(save,new AbortController().signal), /could not be saved/)
 assert.equal(f.token(),undefined); assert.equal(f.restarts(),0)
})
test('failed replacement restores existing credential', async () => {
 const f=fixture(); const signal=new AbortController().signal
 await f.manager.manage(save,signal); f.fail()
 await assert.rejects(f.manager.manage({...save,revision:1,token:'y'.repeat(40)},signal))
 assert.equal(f.token(),secret)
})
test('aborted operation performs no mutation', async () => {
 const f=fixture(); const controller=new AbortController(); controller.abort()
 await assert.rejects(f.manager.manage(save,controller.signal))
 assert.equal(f.token(),undefined); assert.equal(f.restarts(),0)
})
test('credential restoration failure remains visible while disabled until explicit replacement commits', async () => {
 let config={revision:0,enabled:false,gatewayUrl:'',displayName:'',runtimeId:''}
 let token; let rejectEdit=true
 const manager=new AccessManager({config:()=>config,describe:async()=>({configured:token!==undefined,writable:true}),
  resolve:async()=>token,set:async value=>{token=value},unset:async()=>{throw Error('private credential backend failure')},
  edit:async value=>{if(rejectEdit)throw Error('private disk failure');config=value},restart:()=>{manager.state='disabled'}})
 const signal=new AbortController().signal
 await assert.rejects(manager.manage({...save,enabled:false},signal),CredentialRestoreFailure)
 manager.state='disabled'
 assert.equal((await manager.manage({kind:'load'},signal)).state,'error')
 rejectEdit=false
 const disconnected=await manager.manage({kind:'disconnect',revision:0},signal)
 assert.equal(disconnected.enabled,false);assert.equal(disconnected.state,'error')
 await assert.rejects(manager.manage({...save,revision:1,enabled:false,token:undefined},signal),CredentialRestoreFailure)
 const restored=await manager.manage({...save,revision:1,enabled:false,token:'z'.repeat(40)},signal)
 assert.equal(restored.state,'disabled');assert.equal(restored.revision,2)
})
test('concurrent saves serialize and reject stale revision', async () => {
 const f=fixture(); const results=await Promise.allSettled([f.manager.manage(save,new AbortController().signal),f.manager.manage(save,new AbortController().signal)])
 assert.deepEqual(results.map(r=>r.status),['fulfilled','rejected'])
})
