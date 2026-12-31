/** Compile only against the paired candidate SDK; never execute or contact a Host. */
import { DshWebClient, type ISession } from '@deepseek-ai/dsh-api-client-runtime';
type ImageAttachmentRef = Parameters<ISession['readAttachment']>[0];
type MessageId = Parameters<ISession['updateQueue']>[0];
type SessionSeq = NonNullable<Parameters<DshWebClient['sessions']['fork']>[0]['atSeq']>;
import type { CanonicalClientGraph } from '../vscode/src/dshClient.js';

import { brandNumber, brandString } from '@deepseek-ai/dsh-brand';
import { Context } from '@deepseek-ai/cordis';

// The facade accepts validated wire strings. Explicit public brand constructors
// adapt that boundary, leaving every remaining graph member checked structurally.
type Binding = NonNullable<ReturnType<CanonicalClientGraph['sessions']['binding']>>;
type NativeBinding = Awaited<ReturnType<DshWebClient['sessions']['retain']>['ready']>;
function bindingFace(binding: NativeBinding): Binding {
  const session = binding.session;
  return { eventSource: binding.eventSource, session: {
    sessionId: session.sessionId,
    getSnapshot: () => session.getSnapshot(),
    subscribe: listener => session.subscribe(listener),
    projections: session.projections,
    beginSubmission: input => session.beginSubmission(input),
    prompt: (content, mode, signal, requestId) => session.prompt([...content], mode, signal,
      requestId === undefined ? undefined : brandString<NonNullable<Parameters<ISession['prompt']>[3]>>(requestId)),
    readAttachment: attachment => session.readAttachment({ ...attachment,
      attachmentId: brandString<ImageAttachmentRef['attachmentId']>(attachment.attachmentId) }),
    updateQueue: (id, action) => session.updateQueue(brandString<MessageId>(id), action),
    cancel: () => session.cancel(),
    loadOlder: () => session.loadOlder(),
    loadThrough: seq => session.loadThrough(brandNumber<Parameters<ISession['loadThrough']>[0]>(seq)),
  } };
}
export const companionGraph = (client: DshWebClient): CanonicalClientGraph => ({
  connection: client.connection,
  remote: { ...client.remote, $on: (event, listener) => client.remote.$on(event, listener) },
  dispose: () => client.dispose(),
  sessions: {
    ...client.sessions,
    list: client.sessions.list,
    create: options => client.sessions.create(options === undefined ? undefined : { ...options,
      sessionId: options.sessionId === undefined ? undefined : brandString<Parameters<DshWebClient['sessions']['binding']>[0]>(options.sessionId) }),
    fork: options => client.sessions.fork({ ...options,
      sessionId: brandString<Parameters<DshWebClient['sessions']['binding']>[0]>(options.sessionId) }),
    retain: (id, options) => {
      const reference = client.sessions.retain(brandString<Parameters<DshWebClient['sessions']['binding']>[0]>(id), options);
      return { binding: bindingFace(reference.binding), ready: reference.ready.then(bindingFace), release: () => reference.release() };
    },
    binding: id => {
      const binding = client.sessions.binding(brandString<Parameters<DshWebClient['sessions']['binding']>[0]>(id));
      return binding === undefined ? undefined : bindingFace(binding);
    },
    subagentAddress: id => client.sessions.subagentAddress(brandString<Parameters<DshWebClient['sessions']['binding']>[0]>(id)),
    refresh: () => client.sessions.refresh(),
    search: (query, signal) => client.sessions.search(query, signal),
    scopeOf: context => context instanceof Context ? client.sessions.scopeOf(context) : undefined,
  },
});

export async function exercisePublishedClient(client: DshWebClient, attachment: ImageAttachmentRef,
  itemId: MessageId, atSeq: SessionSeq): Promise<void> {
  client.connection.state.getSnapshot();
  const stop = client.sessions.list.subscribe(() => {});
  client.sessions.list.getSnapshot();
  await client.remote.models.catalog();
  await client.sessions.refresh();
  await client.sessions.search('compile-only', new AbortController().signal);
  const id = await client.sessions.create();
  const reference = client.sessions.retain(id, { source: 'controllerOperation' });
  const binding = await reference.ready;
  client.sessions.binding(id);
  binding.eventSource.getSnapshot();
  binding.session.getSnapshot();
  binding.session.projections.faceOf('inbox').getSnapshot();
  const submission = binding.session.beginSubmission({ mode: 'queue', text: 'compile-only', attachments: [],
    onAccept() {}, onRetire(retirement) { if (retirement.reason === 'observed') void retirement.attachments; },
  });
  await binding.session.prompt([{ type: 'text', text: 'compile-only' }], 'queue', undefined, submission.requestId);
  submission.abandon();
  await binding.session.readAttachment(attachment);
  // @ts-expect-error An attachment ID alone is not a canonical image capability.
  await binding.session.readAttachment(attachment.attachmentId);
  await binding.session.updateQueue(itemId, { kind: 'remove' });
  await binding.session.updateQueue(itemId, { kind: 'steer' });
  await client.sessions.fork({ sessionId: id, atSeq });
  await binding.session.loadOlder();
  await binding.session.cancel();
  reference.release();
  stop();
  await client.dispose();
}
