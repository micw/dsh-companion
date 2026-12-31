// Static source keeps the worker runnable from a bundled or embedded entry point.
// No request value is interpolated into this program.
export const workerSource = String.raw`
'use strict';
const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const { createHmac, randomBytes, randomUUID } = require('node:crypto');
const db = new DatabaseSync(workerData.path);
const epoch = randomUUID();
const secret = randomBytes(32);
let revision = 0;
db.exec([
  'PRAGMA journal_mode = DELETE;',
  'PRAGMA temp_store = MEMORY;',
  'CREATE TABLE sessions (id TEXT PRIMARY KEY, header TEXT NOT NULL, cwd TEXT, parent TEXT, origin TEXT,',
  '  created_at REAL NOT NULL, live INTEGER NOT NULL, persisted INTEGER NOT NULL, outline_revision INTEGER NOT NULL, inherited_through INTEGER) STRICT;',
  'CREATE TABLE documents (rowid INTEGER PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL,',
  '  time REAL NOT NULL, type TEXT NOT NULL, surface TEXT NOT NULL) STRICT;',
  'CREATE TABLE outline (session_id TEXT NOT NULL, position INTEGER NOT NULL, seq INTEGER NOT NULL,',
  '  ordinal INTEGER, depth INTEGER, text TEXT, PRIMARY KEY (session_id, position)) STRICT, WITHOUT ROWID;',
  'CREATE INDEX documents_session ON documents(session_id);',
  "CREATE VIRTUAL TABLE terms USING fts5(text, tokenize='unicode61 remove_diacritics 2');",
].join(' '));
const eraseTerms = db.prepare('DELETE FROM terms WHERE rowid IN (SELECT rowid FROM documents WHERE session_id = ?)');
const eraseDocs = db.prepare('DELETE FROM documents WHERE session_id = ?');
const eraseSession = db.prepare('DELETE FROM sessions WHERE id = ?');
const eraseOutline = db.prepare('DELETE FROM outline WHERE session_id = ?');
const addOutline = db.prepare('INSERT INTO outline VALUES (?, ?, ?, ?, ?, ?)');
const outlineSession = db.prepare('SELECT header, outline_revision, inherited_through FROM sessions WHERE id = ?');
const outlinePage = db.prepare('SELECT position, seq, ordinal, depth, text FROM outline WHERE session_id = ? AND position > ? ORDER BY position LIMIT ?');
const addSession = db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
const addDocument = db.prepare('INSERT INTO documents(session_id, seq, time, type, surface) VALUES (?, ?, ?, ?, ?)');
const addTerms = db.prepare('INSERT INTO terms(rowid, text) VALUES (?, ?)');
const readHeader = db.prepare('SELECT header FROM sessions WHERE id = ?');
const types = new Set(['session/title', 'user/message', 'assistant/message']);
const surfaces = new Set(['current', 'shadowed', 'log-only']);
function bad(code) { throw Object.assign(new Error(code), { code }); }
function write(updates) {
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const { sessionId, snapshot } of updates) {
      eraseTerms.run(sessionId);
      eraseDocs.run(sessionId);
      eraseOutline.run(sessionId);
      eraseSession.run(sessionId);
      if (!snapshot) continue;
      const { header, cwd, parent, createdAt, live, persisted, documents, outline = [] } = snapshot;
      const fork = outline.findLast(row => row.kind === 'fork');
      addSession.run(sessionId, JSON.stringify(header), cwd, parent, snapshot.origin ?? null, createdAt, +live, +persisted, revision + 1, fork ? fork.seq - 1 : null);
      outline.forEach((row, position) => {
        if (row.kind === 'heading') addOutline.run(sessionId, position, row.seq, row.ordinal, row.depth, row.text);
        else addOutline.run(sessionId, position, row.seq, null, null, null);
      });
      for (const { seq, time, type, surface, text } of documents) {
        if (!types.has(type) || !surfaces.has(surface) || typeof text !== 'string' || !text.trim()) continue;
        const { lastInsertRowid } = addDocument.run(sessionId, seq, time, type, surface);
        addTerms.run(lastInsertRowid, text);
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  revision++;
}
function sign(value) { return createHmac('sha256', secret).update(value).digest('base64url'); }
function search(request) {
  const { query, sessionId, sessionFilters = [], eventFilters = [], limit = 20, cursor } = request;
  if (typeof query !== 'string' || query.length > 2048 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) bad('invalid-request');
  // Quote every token. Only a single star attached to the final token can opt into a prefix.
  const text = query.trimEnd();
  const rawTokens = [...text.matchAll(/[\p{L}\p{N}\p{M}\p{Co}]+/gu)];
  const lastToken = rawTokens.at(-1);
  const last = lastToken?.[0];
  const prefix = last !== undefined && [...last].length >= 3 && text.slice(lastToken.index + last.length) === '*';
  const tokenValues = rawTokens.map(token => token[0]);
  const tokens = [...new Set(tokenValues)];
  if (tokens.length > 64) bad('invalid-request');
  const quote = token => '"' + token + '"';
  const exactMatch = tokens.map(quote).join(' AND ');
  const match = prefix ? [...new Set(tokenValues.slice(0, -1))].map(quote).concat(quote(last) + '*').join(' AND ') : exactMatch;
  const generation = epoch + ':' + revision;
  const identity = JSON.stringify([match, sessionId, sessionFilters, eventFilters, limit]);
  let offset = 0;
  if (cursor !== undefined) {
    if (typeof cursor !== 'string' || cursor.length > 200) bad('invalid-cursor');
    const parts = cursor.split('.');
    if (parts.length !== 3 || !/^\d+$/.test(parts[1])) bad('invalid-cursor');
    if (parts[0] !== generation) bad('stale-cursor');
    offset = Number(parts[1]);
    if (!Number.isSafeInteger(offset) || parts[2] !== sign(JSON.stringify([generation, offset, identity]))) bad('invalid-cursor');
  }
  const target = sessionId === undefined ? undefined : readHeader.get(sessionId);
  const result = { generation, hits: [], ...(target && { session: JSON.parse(target.header) }) };
  if (!match) return result;
  const params = [match];
  const conditions = ['terms MATCH ?'];
  const equals = (column, value) => { params.push(value); return column + ' IS ?'; };
  const values = (column, list) => {
    if (list.length > 128) bad('invalid-request');
    conditions.push('(' + (list.map(value => equals(column, value)).join(' OR ') || '0') + ')');
  };
  const range = (column, { from, to }) => {
    if (from !== undefined) { conditions.push(column + ' >= ?'); params.push(from); }
    if (to !== undefined) { conditions.push(column + ' <= ?'); params.push(to); }
  };
  if (sessionFilters.length + eventFilters.length > 32) bad('invalid-request');
  if (sessionId !== undefined) conditions.push(equals('s.id', sessionId));
  for (const filter of sessionFilters) {
    switch (filter.kind) {
      case 'id': values('s.id', filter.values); break;
      case 'cwd': values('s.cwd', filter.values); break;
      case 'parent': values('s.parent', filter.values); break;
      case 'origin': values('s.origin', filter.values); break;
      case 'created-at': range('s.created_at', filter); break;
      case 'availability': conditions.push('(' + (filter.values.map(value => {
        if (value === 'live') return 's.live = 1';
        if (value === 'persisted') return 's.persisted = 1';
        bad('invalid-request');
      }).join(' OR ') || '0') + ')'); break;
      default: bad('invalid-request');
    }
  }
  for (const filter of eventFilters) {
    switch (filter.kind) {
      case 'type': values('d.type', filter.values); break;
      case 'surface': values('d.surface', filter.values); break;
      case 'seq': range('d.seq', filter); break;
      case 'time': range('d.time', filter); break;
      default: bad('invalid-request');
    }
  }
  const order = (prefix ? 'prefixOnly, ' : '') + 'score, time DESC, sessionId, seq DESC, docId';
  const grouped = sessionId === undefined;
  // Apply the exact tier both when choosing each session's best hit and when paging sessions.
  const sql = 'WITH ' + (prefix ? 'exact AS MATERIALIZED (SELECT rowid, bm25(terms) AS score FROM terms WHERE terms MATCH ?), ' : '') +
    'matches AS MATERIALIZED (' +
    ' SELECT s.id AS sessionId, d.seq, d.time, d.type, d.surface, d.rowid AS docId, ' +
    (prefix ? '(exact.rowid IS NULL) AS prefixOnly, coalesce(exact.score, bm25(terms))' : 'bm25(terms)') + ' AS score' +
    ' FROM terms JOIN documents d ON d.rowid = terms.rowid JOIN sessions s ON s.id = d.session_id' +
    (prefix ? ' LEFT JOIN exact ON exact.rowid = terms.rowid' : '') +
    ' WHERE ' + conditions.join(' AND ') + ')' +
    (grouped ? ', grouped AS (SELECT *, row_number() OVER (PARTITION BY sessionId ORDER BY ' + order + ') AS position FROM matches)' : '') +
    ' SELECT m.*, s.header, s.live, s.persisted FROM ' + (grouped ? 'grouped' : 'matches') + ' m JOIN sessions s ON s.id = m.sessionId' +
    (grouped ? ' WHERE m.position = 1' : '') + ' ORDER BY ' + order + ' LIMIT ? OFFSET ?';
  const rows = db.prepare(sql).all(...(prefix ? [exactMatch, ...params] : params), limit + 1, offset);
  // An FTS5 prefix scan can ignore a rowid equality constraint; use equal range bounds.
  const excerpt = db.prepare("SELECT snippet(terms, 0, '', '', ' … ', 24) AS text FROM terms WHERE " +
    (prefix ? 'rowid BETWEEN ? AND ?' : 'rowid = ?') + ' AND terms MATCH ?');
  result.hits = rows.slice(0, limit).map(({ sessionId, header, live, persisted, seq, time, type, surface, docId, prefixOnly }) => {
    const { text } = prefix ? excerpt.get(docId, docId, prefixOnly ? match : exactMatch) : excerpt.get(docId, match);
    const snippet = text.length > 512 ? text.slice(0, 511).replace(/[\uD800-\uDBFF]$/, '') + '…' : text;
    return { sessionId, header: JSON.parse(header), live: !!live, persisted: !!persisted, seq, time, type, surface, snippet };
  });
  if (rows.length > limit) {
    const next = offset + limit;
    result.nextCursor = generation + '.' + next + '.' + sign(JSON.stringify([generation, next, identity]));
  }
  return result;
}
function outline(request) {
  const { sessionId, cursor, limit = 50 } = request;
  if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 512 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) bad('invalid-request');
  const session = outlineSession.get(sessionId);
  let position = -1;
  const generation = session ? epoch + ':' + session.outline_revision : undefined;
  const signature = (gen, pos) => sign(JSON.stringify(['outline', sessionId, gen, pos]));
  if (cursor !== undefined) {
    if (typeof cursor !== 'string' || cursor.length > 200) bad('invalid-cursor');
    const parts = cursor.split('.');
    if (parts.length !== 3 || !/^\d+$/.test(parts[1])) bad('invalid-cursor');
    position = Number(parts[1]);
    if (!Number.isSafeInteger(position) || parts[2] !== signature(parts[0], position)) bad('invalid-cursor');
    if (parts[0] !== generation) bad('stale-cursor');
  }
  if (!session) return { entries: [] };
  const rows = outlinePage.all(sessionId, position, limit + 1);
  const entries = rows.slice(0, limit).map(({ seq, ordinal, depth, text }) =>
    depth === null ? { kind: 'fork', seq } : { kind: 'heading', seq, ordinal, depth, text });
  const next = rows.length > limit ? rows[limit - 1].position : undefined;
  return { entries, session: JSON.parse(session.header),
    ...(session.inherited_through === null ? {} : { inheritedThrough: session.inherited_through }),
    ...(next === undefined ? {} : { nextCursor: generation + '.' + next + '.' + signature(generation, next) }) };
}
parentPort.on('message', ({ kind, data }) => {
  try {
    const result = kind === 'write' ? write(data) : data.outline ? outline(data.outline) : search(data.search);
    parentPort.postMessage({ ok: true, result });
  } catch (error) {
    const code = ['invalid-request', 'invalid-cursor', 'stale-cursor'].includes(error.code) ? error.code : 'unavailable';
    parentPort.postMessage({ ok: false, code });
  }
});
parentPort.postMessage({ ready: true });
`
