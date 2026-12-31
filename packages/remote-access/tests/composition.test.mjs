import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { boot } from '@deepseek-ai/dsh-app-boot'
import CompanionRemoteAccess from '../lib/index.js'
const signal = () => new AbortController().signal

test('management rejects missing and non-owner invocations before touching credentials', async () => {
  for (const invocation of [undefined, { peer: { principal: { kind: 'guest' } } }]) {
    const service = { ctx: { invocation }, manager: { manage: () => assert.fail('manager reached') } }
    await assert.rejects(CompanionRemoteAccess.prototype.manage.call(service, { kind: 'load' }, signal()), /requires an owner/)
  }
})

test('launch URL is scoped to the bound server and one unambiguous local Token entry', () => {
  const origin = new URL('http://127.0.0.1:3080/')
  const webServer = { getOrigin: () => origin.origin }
  const select = (...urls) => CompanionRemoteAccess.prototype.launchUrl.call({ ctx: {
    webServer,
    emit(subject, event, base, entries) {
      assert.equal(subject, webServer)
      assert.equal(event, 'webserver/entry-url')
      assert.equal(base, origin.href)
      entries.push(...urls.map(url => ({ label: 'dsh web', open: true, url })))
    },
  } }, origin)
  const valid = `${origin}?token=fixture`
  const invalid = [
    'not a URL', 'https://other.invalid/?token=test', 'http://127.0.0.1:3081/?token=test',
    'http://user@127.0.0.1:3080/?token=test', `${origin}connect?token=test`, `${valid}#fragment`,
    `${origin}?login=qr`, `${origin}?token=`, `${origin}?token=%20`, `${valid}&token=second`, `${valid}&extra=1`,
  ]
  assert.equal(select(...invalid, valid), valid)
  assert.throws(() => select(), /bootstrap unavailable/)
  assert.throws(() => select(...invalid), /bootstrap unavailable/)
  assert.throws(() => select(valid, `${origin}?token=second`), /bootstrap unavailable/)
  webServer.getOrigin = () => 'http://127.0.0.1:3081'
  assert.throws(() => select(valid), /origin mismatch/)
})

test('Loader uses its own volatile config fiber and preserves secrets across failed writes', async t => {
 const dir = await mkdtemp(join(tmpdir(), 'companion-remote-'))
 t.after(() => rm(dir, { recursive: true, force: true }))
 const file = join(dir,'cordis.yml')
 await writeFile(file,JSON.stringify([{id:'remote',name:new URL('../lib/index.js',import.meta.url).pathname}]))
 const keys = new Map(); let rejectWrite=false; let authCalls=0
 const ctx = await boot('companion-remote-test',file,[],ctx => {
  ctx.provide('credentials',{
   resolve:async ref=>keys.has(ref)?{value:keys.get(ref)}:undefined,
   describe:async ref=>({configured:keys.has(ref),writable:true}),
   set:async(ref,value)=>{keys.set(ref,value);ctx.emit('credentials/reference-updated',ref)},
   unset:async ref=>{keys.delete(ref);ctx.emit('credentials/reference-updated',ref)},
  })
  ctx.provide('invocation',{peer:{principal:{kind:'owner'}}})
  ctx.provide('webServer',{getOrigin:()=>{authCalls++;throw Error('No live connection permitted')}})
  ctx.provide('configEditor',{edit:async(entry,change)=>{
   const next=change(structuredClone(entry.options.config??{}),{})
   if(rejectWrite)throw Error('Private disk failure')
   await entry.update({config:next})
   await writeFile(file,JSON.stringify([...ctx.loader.entries()].filter(e=>e.options.id==='remote').map(e=>e.options)))
  }})
 })
 t.after(()=>ctx.fiber.dispose())
 const service=ctx.companionRemoteAccess
 const entry=[...ctx.loader.entries()].find(e=>e.options.id==='remote'); const fiber=entry.fiber
 const initial=await service.manage({kind:'load'},signal()); assert.equal(initial.state,'disabled')
 const token='a'.repeat(40)
 const saved=await service.manage({kind:'save',revision:0,enabled:false,gatewayUrl:'https://gateway.example/dsh',displayName:'Runtime',token},signal())
 assert.equal(saved.tokenConfigured,true);assert.ok(saved.runtimeId);assert.equal(saved.revision,1)
 assert.equal(entry.fiber,fiber);assert.equal(authCalls,0)
 assert.equal((await readFile(file,'utf8')).includes(token),false)
 rejectWrite=true
 await assert.rejects(service.manage({kind:'save',revision:1,enabled:false,gatewayUrl:saved.gatewayUrl,displayName:'Changed',token:'b'.repeat(40)},signal()),/operation failed/)
 assert.deepEqual([...keys.values()],[token])
 assert.equal((await service.manage({kind:'load'},signal())).revision,1)
 rejectWrite=false
 const disabled=await service.manage({kind:'disconnect',revision:1},signal())
 assert.equal(disabled.runtimeId,saved.runtimeId)
 assert.equal(authCalls,0)
 assert.deepEqual([...keys.values()],[token])
})
