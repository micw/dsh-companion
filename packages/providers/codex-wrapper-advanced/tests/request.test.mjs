import assert from 'node:assert/strict'
import test from 'node:test'
import { offloadedImageText, requestImageHandleText } from '@deepseek-ai/dsh-llm'

const attachment = { attachmentId: `sha256:${'a'.repeat(64)}`, mediaType: 'image/png', width: 640, height: 480, bytes: 123 }
import { serializeCodexWireRequest } from '../lib/index.js'

const base = {
  provider: 'codex-wrapper-advanced',
  model: 'gpt-5.6-sol:long',
  reasoningEffort: 'high',
  tools: [{ name: 'read_file', description: 'Read a file.', parameters: { type: 'object' } }],
  sessionId: 'session-1',
}

const imageUrl = async attachment => `data:${attachment.mediaType};base64,${attachment.id}`

test('serializes instructions, multimodal user input, non-strict tools, and stable session routing', async () => {
  const request = await serializeCodexWireRequest({
    ...base,
    messages: [
      message('system', [{ type: 'text', text: 'System instructions.' }], { kind: 'plugin', plugin: 'system' }),
      message('user', [
        { type: 'text', text: 'Inspect this.' },
        { type: 'image', attachment: { ...attachment, id: 'image-data' } },
      ], { kind: 'user' }),
    ],
  }, { wireModel: 'gpt-5.6-sol', imageUrl })

  assert.deepEqual(request, {
    model: 'gpt-5.6-sol',
    input: [{
      type: 'message',
      role: 'user',
      content: [
        { type: 'input_text', text: 'Inspect this.' },
        { type: 'input_text', text: requestImageHandleText(attachment, attachment) },
        { type: 'input_image', image_url: 'data:image/png;base64,image-data' },
      ],
    }],
    instructions: 'System instructions.',
    tools: [{
      type: 'function',
      strict: false,
      name: 'read_file',
      description: 'Read a file.',
      parameters: { type: 'object' },
    }],
    effort: 'high',
    parallel_tool_calls: true,
    store: false,
    session_id: 'session-1',
  })
})

test('replays opaque reasoning in block order and preserves raw tool arguments', async () => {
  const reasoningItem = {
    type: 'reasoning',
    id: 'reasoning-1',
    encrypted_content: 'opaque',
    summary: [{ type: 'summary_text', text: 'Checked.' }],
  }
  const request = await serializeCodexWireRequest({
    ...base,
    messages: [
      message('assistant', [
        { type: 'reasoning', text: 'Checked.' },
        { type: 'text', text: 'Calling ' },
        { type: 'tool-call', id: 'call-1', name: 'read_file', arguments: '{"path":"a"}' },
        { type: 'text', text: 'after call' },
      ], {
        kind: 'model',
        provider: 'codex-wrapper-advanced',
        model: 'gpt-5.6-sol',
        replayState: {
          response: { version: 1, responseId: 'resp-1' },
          blocks: [{ reasoningItem }, null, null, null],
        },
      }),
      {
        id: 'tool-1', role: 'tool', toolCallId: 'call-1',
        content: [{ type: 'text', text: 'file body' }],
        source: { kind: 'tool', callId: 'call-1' },
      },
    ],
  }, { wireModel: 'gpt-5.6-sol', imageUrl })

  assert.deepEqual(request.input, [
    reasoningItem,
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Calling ' }] },
    { type: 'function_call', call_id: 'call-1', name: 'read_file', arguments: '{"path":"a"}' },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'after call' }] },
    { type: 'function_call_output', call_id: 'call-1', output: 'file body' },
  ])
})

test('drops unusable replay metadata instead of sending unvalidated opaque data', async () => {
  const request = await serializeCodexWireRequest({
    ...base,
    messages: [message('assistant', [
      { type: 'reasoning', text: 'Not replayable.' },
      { type: 'text', text: 'Visible answer.' },
    ], {
      kind: 'model',
      provider: 'codex-wrapper-advanced',
      model: 'gpt-5.6-sol',
      replayState: { response: { version: 99 }, blocks: [{ reasoningItem: 'not-an-object' }, null] },
    })],
  }, { wireModel: 'gpt-5.6-sol', imageUrl })
  assert.deepEqual(request.input, [
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Visible answer.' }] },
  ])
})

test('preserves assistant blocks embedded in synthetic user input as inert text', async () => {
  const request = await serializeCodexWireRequest({
    ...base,
    messages: [message('user', [
      { type: 'text', text: 'Its closing message:' },
      { type: 'reasoning', text: 'Inspecting the package.' },
      { type: 'tool-call', id: 'call-1', name: 'read_file', arguments: '{"path":"package.json"}' },
    ], { kind: 'subagent-settled', form: 'notice', summary: 'The child stopped.' })],
  }, { wireModel: 'gpt-5.6-sol', imageUrl })

  assert.deepEqual(request.input, [{
    type: 'message',
    role: 'user',
    content: [
      { type: 'input_text', text: 'Its closing message:' },
      { type: 'input_text', text: '[Embedded reasoning]\nInspecting the package.' },
      { type: 'input_text', text: '[Embedded tool call: read_file]\n{"path":"package.json"}' },
    ],
  }])
})

test('projects system updates from a switched conversation into Codex instructions', async () => {
  const system = text => message('system', [{ type: 'text', text }], { kind: 'system-prompt', sections: [] })
  const user = text => message('user', [{ type: 'text', text }], { kind: 'user' })
  const messages = [system('Initial instructions'), user('Previous task'), system(''),
    system('The following replaces the earlier working context.'), user('Continue on Codex')]
  const before = structuredClone(messages)
  const request = await serializeCodexWireRequest({ ...base, messages }, { wireModel: 'gpt-6.3-astra', imageUrl })
  assert.equal(request.instructions, 'Initial instructions\n\nThe following replaces the earlier working context.')
  assert.deepEqual(request.input.map(item => [item.role, item.content[0].text]), [
    ['user', 'Previous task'], ['user', 'Continue on Codex'],
  ])
  assert.deepEqual(messages, before)
})

test('rejects unsupported controls and content', async () => {
  await assert.rejects(
    serializeCodexWireRequest({ ...base, temperature: 0, messages: [] }, { wireModel: 'model', imageUrl }),
    error => error.code === 'UNSUPPORTED_OPTION' && /temperature/u.test(error.message),
  )
  await assert.rejects(
    serializeCodexWireRequest({ ...base, maxTokens: 8192, messages: [] }, { wireModel: 'model', imageUrl }),
    error => error.code === 'UNSUPPORTED_OPTION' && /maxTokens/u.test(error.message),
  )
  await assert.rejects(
    serializeCodexWireRequest({
      ...base,
      messages: [message('user', [{ type: 'future-content' }], { kind: 'user' })],
    }, { wireModel: 'model', imageUrl }),
    error => error.code === 'UNSUPPORTED_CONTENT' && /future-content/u.test(error.message),
  )
})

test('admits DSH compaction when the backend cannot enforce its output cap', async () => {
  const request = await serializeCodexWireRequest({
    ...base,
    purpose: 'compaction',
    maxTokens: 8192,
    messages: [message('user', [{ type: 'text', text: 'Summarize this session.' }], { kind: 'plugin', plugin: 'compaction' })],
  }, { wireModel: 'gpt-5.6-sol', imageUrl })

  assert.equal('maxTokens' in request, false)
  assert.equal('max_output_tokens' in request, false)
  assert.equal(request.input[0].content[0].text, 'Summarize this session.')
})

test('admits an auxiliary DSH title request while omitting its unsupported output cap', async () => {
  const request = await serializeCodexWireRequest({
    ...base,
    purpose: 'session-title',
    maxTokens: 64,
    messages: [message('user', [{ type: 'text', text: 'Give this session a short title.' }], { kind: 'dsh-session-title-llm' })],
  }, { wireModel: 'gpt-5.6-sol', imageUrl })
  assert.equal('max_output_tokens' in request, false)
  assert.equal(request.input[0].content[0].text, 'Give this session a short title.')
})

let nextMessage = 0
function message(role, content, source) {
  nextMessage += 1
  return { id: `${role}-${String(nextMessage)}`, role, content, source }
}


test('keeps canonical image IDs beside each occurrence across request restore', async () => {
  const first = { ...attachment, name: 'first.png' }
  const second = { ...attachment, attachmentId: `sha256:${'b'.repeat(64)}`, name: 'second.png' }
  const reused = { ...first, name: 'same bytes, another occurrence.png' }
  const request = {
    provider: 'codex-wrapper-advanced', model: 'model',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Compare these images.' },
        { type: 'image', attachment: first }, { type: 'image', attachment: second }] },
      { role: 'tool', toolCallId: 'read-image', content: [
        { type: 'text', text: 'Read image result' }, { type: 'image', attachment: reused }] },
    ],
  }
  const original = structuredClone(request)
  const seen = []
  const options = { wireModel: 'model', imageUrl: async ref => {
    seen.push(ref)
    return 'data:image/png;base64,AA=='
  } }
  const body = await serializeCodexWireRequest(request, options)
  assert.deepEqual(request, original)
  assert.deepEqual(body, await serializeCodexWireRequest(JSON.parse(JSON.stringify(request)), options))
  const [user, tool] = body.input.map(message => message.content ?? message.output)
  assert.equal(user[1].type, 'input_text')
  assert.equal(user[1].text, requestImageHandleText(first, first))
  assert.match(user[1].text, /sha256:a{64}/u)
  assert.equal(user[2].type, 'input_image')
  assert.equal(user[3].text, requestImageHandleText(second, second))
  assert.match(user[3].text, /sha256:b{64}/u)
  assert.equal(user[4].type, 'input_image')
  assert.equal(tool[1].text, requestImageHandleText(reused, reused))
  assert.equal(tool[2].type, 'input_image')
  assert.deepEqual(seen.slice(0, 3), [first, second, reused])
})


test('keeps offloaded image identities without loading or sending their pixels', async () => {
  const body = await serializeCodexWireRequest({
    provider: 'codex-wrapper-advanced', model: 'model',
    messages: [{ role: 'user', content: [{ type: 'image', attachment, offloaded: true }] }],
  }, { wireModel: 'model', imageUrl: async () => { throw new Error('Offloaded pixels must not be read') } })
  assert.deepEqual(body.input[0].content, [{ type: 'input_text', text: offloadedImageText(attachment) }])
})
