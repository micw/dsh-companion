/** Report only canonical terminal failure metadata, never request bodies or credentials. */
export function runtimeSmokeTurnFailure(events) {
  const ending = events.findLast(event => event.type === 'turn/end');
  if (ending?.data?.reason?.kind !== 'error') return undefined;
  const failure = ending.data.reason.error;
  return {
    turn: ending.data.turn,
    code: failure?.code,
    message: typeof failure?.message === 'string' ? failure.message.slice(0, 2000) : 'Missing canonical failure message',
    ...(typeof failure?.status === 'number' ? { status: failure.status } : {}),
  };
}
