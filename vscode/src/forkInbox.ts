import { isDeepStrictEqual } from 'node:util';

interface RecordValue { [key: string]: unknown }
const record = (value: unknown): value is RecordValue => typeof value === 'object' && value !== null && !Array.isArray(value);

/** A sequenced inbox control frame arrived before its corresponding durable journal entries. */
export class ForkInboxJournalPending extends Error {}

/** Only a fresh, idle child with a journal covering its inbox watermark can discard inherited work. */
export function forkInboxIds(state: unknown, window: unknown, inbox: unknown, atSeq: number, inboxSeq: unknown): readonly string[] {
  if (!Number.isSafeInteger(atSeq) || atSeq < 0 || !record(state) || state.running !== false
    || (state.pendingSubmissions !== undefined && (!Array.isArray(state.pendingSubmissions) || state.pendingSubmissions.length !== 0))) {
    throw new Error('Fork inbox preparation requires an idle child without submissions');
  }
  if (!record(window) || !Array.isArray(window.entries)) throw new Error('Fork history is unavailable');
  if (typeof inboxSeq !== 'number' || !Number.isSafeInteger(inboxSeq) || inboxSeq < atSeq + 1) throw new Error('Fork inbox Host watermark is unavailable');
  const events = window.entries.filter(entry => record(entry) && entry.type === 'event')
    .map(entry => record(entry.event) ? entry.event : undefined);
  const tail = events.at(-1);
  if (tail === undefined || typeof tail.seq !== 'number' || tail.seq < inboxSeq) throw new ForkInboxJournalPending('Fork journal has not observed the inbox watermark');
  const marker = events.findIndex(event => event?.seq === atSeq + 1 && event.type === 'session/end-seed'
    && record(event.data) && event.data.inherited === true);
  if (marker < 0) throw new Error('Fork seed boundary is unavailable or does not match the source cut');
  let previous = atSeq + 1;
  for (const event of events.slice(marker + 1)) {
    if (event === undefined || event.seq !== ++previous || !record(event.data)) throw new Error('Fork own history is incomplete');
    if (event.type === 'agent/inbox/spliced') {
      const data = event.data;
      if (!['next-turn', 'next-step'].includes(String(data.target)) || !Array.isArray(data.inserted)
        || data.inserted.length !== 0 || !Number.isSafeInteger(data.removedCount) || Number(data.removedCount) <= 0
        || !Number.isSafeInteger(data.start) || Number(data.start) < 0) throw new Error('Fork already has its own inbox admissions');
    } else if (!['session/title', 'model/selection', 'permission/preset'].includes(String(event.type))) {
      throw new Error('Fork already has its own activity');
    }
  }
  if (!record(inbox) || !Array.isArray(inbox['next-turn']) || !Array.isArray(inbox['next-step'])) throw new Error('Fork inbox projection is unavailable');
  const ids: string[] = [];
  for (const item of [...inbox['next-turn'], ...inbox['next-step']]) {
    if (!record(item) || typeof item.id !== 'string' || item.id.length === 0 || ids.includes(item.id)) throw new Error('Fork inbox contains invalid identities');
    ids.push(item.id);
  }
  return ids;
}

/** Prove the exact inherited canonical prefix; ordinary forks no longer carry parent lineage. */
export function assertForkChild(list: unknown, sourceId: string, childId: string,
  sourceWindow: unknown, childWindow: unknown, atSeq: number): void {
  if (sourceId === childId || !record(list) || !record(list.byId) || !record(list.byId[sourceId])
    || !record(list.byId[childId]) || list.byId[childId].origin === 'subagent'
    || (list.byId[childId].parentId !== undefined && list.byId[childId].parentId !== sourceId)) {
    throw new Error('Fork child does not belong to the source Session');
  }
  const prefix = (window: unknown): RecordValue[] => {
    if (!Number.isSafeInteger(atSeq) || atSeq < 0 || !record(window) || !Array.isArray(window.entries)) {
      throw new Error('Fork source prefix is unavailable');
    }
    const events = window.entries.filter(entry => record(entry) && entry.type === 'event')
      .map(entry => record(entry.event) ? entry.event : undefined)
      .filter((event): event is RecordValue => event !== undefined && typeof event.seq === 'number' && event.seq <= atSeq);
    if (events.length !== atSeq + 1 || events.some((event, index) => event.seq !== index)) {
      throw new Error('Fork source prefix is incomplete');
    }
    return events;
  };
  const source = prefix(sourceWindow);
  const child = prefix(childWindow);
  if (source.at(-1)?.type !== 'turn/end' || !isDeepStrictEqual(source, child)) {
    throw new Error('Fork inherited prefix does not match the source Session cut');
  }
  if (!record(childWindow) || !Array.isArray(childWindow.entries)
    || !childWindow.entries.some(entry => record(entry) && entry.type === 'event' && record(entry.event)
      && entry.event.seq === atSeq + 1 && entry.event.type === 'session/end-seed'
      && record(entry.event.data) && entry.event.data.inherited === true)) {
    throw new Error('Fork seed boundary is unavailable or does not match the source cut');
  }
}

/** A successful transport response is not proof that queue removal was accepted. */
export function assertForkRemovalAccepted(value: unknown): void {
  if (!record(value) || value.accepted !== true) throw new Error('DSH did not accept inherited fork inbox removal');
}
