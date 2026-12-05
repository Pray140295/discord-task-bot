'use strict';

// M2 LIMITED THIN API EXTENSION — VM verification of the CANDIDATE DiscordAPI.candidate.js
// (frozen v33 production source + read-only newTasks action). Google Apps Script services mocked.
// Proves: auth gate, watermark boundary semantics, exclusions, bounds, ordering, zero writes,
// deterministic behavior, and that the existing `task` response shape is unchanged.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const CANDIDATE = fs.readFileSync(path.resolve(__dirname, '..', '..', 'DISCORD-V2', 'G1-CANARY', 'thin-extension', 'DiscordAPI.candidate.js'), 'utf8');
const TOKEN = 'y'.repeat(32);

// R1 schema constants per DiscordAPI COL fallback (V14_detectMasterSchema_ absent in VM)
// REQUEST_ID=2 (idx1), DESIGNER=15 (idx14), STATUS=16 (idx15), ROUND=17, MESSAGE_ID=23 (idx22),
// SYNC_STATUS=28 (idx27), READ_WIDTH=29.
function makeRow(requestId, status, syncStatus, messageId) {
  const r = new Array(29).fill('');
  r[1] = requestId;
  r[14] = 'NANCY';
  r[15] = status;
  r[16] = 'R1';
  r[22] = messageId;
  r[27] = syncStatus;
  return r;
}

const ids = {
  old: 'TASK-261201000000-00000001',           // 2026-12-01 00:00 ICT
  g1: 'TASK-261204111447-18A358B5',            // 2026-12-04 11:47 ICT (G1 canary)
  n1: 'TASK-261205140000-AAAA0001',            // 2026-12-05 14:00 ICT
  n2: 'TASK-261205140100-BBBB0002',            // 2026-12-05 14:01 ICT
  pend: 'TASK-261205140200-CCCC0003',
  canc: 'TASK-261205140300-DDDD0004',
  bad: 'NOT-A-CANONICAL-ID'
};

function buildSandbox(rows) {
  let flushes = 0, writes = 0;
  const sheet = {
    getLastRow: () => 4 + rows.length,
    getRange: (row, col, numRows = 1, numCols = 1) => {
      const startIdx = row - 5; // data rows start at row 5
      const slice = startIdx >= 0 ? rows.slice(startIdx, startIdx + numRows) : [];
      return {
        getValues: () => slice.map(r => (numCols >= 29 ? r.slice() : r.slice(col - 1, col - 1 + numCols))),
        getValue: () => '',
        setValue: v => { writes += 1; return v; },
        setValues: v => { writes += 1; return v; },
        getRichTextValue: () => null,
        setDataValidation: () => {}
      };
    }
  };
  const sandbox = {
    PropertiesService: { getScriptProperties: () => ({ getProperty: k => (k === 'DISCORD_API_TOKEN' ? TOKEN : null), setProperty() {}, deleteProperty() {} }) },
    ContentService: { createTextOutput: s => ({ _s: s, setMimeType() { return this; } }), MimeType: { JSON: 'JSON' } },
    SpreadsheetApp: { flush: () => { flushes += 1; } },
    LockService: { getScriptLock: () => ({ tryLock: () => true, waitLock() {}, releaseLock() {} }) },
    console: { log() {}, warn() {}, error() {} },
    getSS: () => ({ getSheetByName: name => (name === 'Thông Tin Task' ? sheet : null) }),
    _metrics: { get flushes() { return flushes; }, get writes() { return writes; } }
  };
  vm.createContext(sandbox);
  vm.runInContext(CANDIDATE, sandbox, { filename: 'DiscordAPI.candidate.js' });
  return {
    doPost: sandbox.doPost,
    doGet: sandbox.doGet,
    metrics: sandbox._metrics,
    call: body => {
      const res = sandbox.doPost({ postData: { contents: JSON.stringify({ apiToken: TOKEN, ...body }) } });
      return JSON.parse(res._s);
    }
  };
}

test('auth gate: wrong/missing token -> UNAUTHORIZED before dispatch', () => {
  const t = buildSandbox([makeRow(ids.n1, 'New', '', '')]);
  const bad = t.doPost({ postData: { contents: JSON.stringify({ apiToken: 'WRONG', action: 'newTasks' }) } });
  assert.equal(JSON.parse(bad._s).code, 'UNAUTHORIZED');
  const none = t.doPost({ postData: { contents: JSON.stringify({ action: 'newTasks' }) } });
  assert.equal(JSON.parse(none._s).code, 'UNAUTHORIZED');
});

test('newTasks: boundary + exclusions + ordering', () => {
  const rows = [
    makeRow(ids.old, 'New', '', ''),            // older than watermark -> excluded
    makeRow(ids.g1, 'Assigned', 'SYNCED', '1578679644704739401'), // G1 task SYNCED -> excluded
    makeRow(ids.n1, 'New', '', ''),             // eligible
    makeRow(ids.n2, 'Assigned', '', ''),        // eligible
    makeRow(ids.pend, 'Pending', '', ''),       // policy exclusion
    makeRow(ids.canc, 'Cancelled', '', ''),     // policy exclusion
    makeRow(ids.bad, 'New', '', ''),            // malformed ID -> excluded
    makeRow('TASK-261205140200-EFFF0005', 'New', 'POSTING', ''),  // frozen -> excluded
    makeRow('TASK-261205140300-F0000006', 'New', '', '1578679644704739999') // has Message ID -> excluded
  ];
  // shuffle insertion order to prove deterministic creation-order output
  rows.sort(() => Math.random() - 0.5);
  const t = buildSandbox(rows);
  const res = t.call({ action: 'newTasks', since: Date.UTC(2026, 11, 4, 4, 14, 47), limit: 20 });
  assert.equal(res.success, undefined);
  assert.deepEqual(res.map(x => x.requestId), [ids.n1, ids.n2]); // creation order ASC, only eligible
  assert.ok(res.every(x => typeof x.createdMs === 'number' && x.createdMs > Date.UTC(2026, 11, 4, 4, 14, 47)));
  assert.equal(t.metrics.writes, 0, 'zero Sheet writes');
  assert.equal(t.metrics.flushes, 0, 'zero flushes');
});

test('M2-RC: >100 historical unsynced rows cannot starve discovery', () => {
  const rows = [];
  for (let i = 0; i < 120; i++) rows.push(makeRow('TASK-261201000000-' + String(i).padStart(8, '0'), 'New', '', '')); // older than watermark
  rows.push(makeRow(ids.n1, 'New', '', ''));
  rows.push(makeRow(ids.n2, 'New', '', ''));
  const t = buildSandbox(rows);
  const res = t.call({ action: 'newTasks', since: Date.UTC(2026, 11, 4, 4, 14, 47), limit: 20 });
  assert.deepEqual(res.map(x => x.requestId), [ids.n1, ids.n2]); // backlog never blocks new discovery
});

test('bounds: limit clamped to <=50, default 20; empty sheet -> []', () => {
  const rows = [];
  for (let i = 0; i < 60; i++) rows.push(makeRow('TASK-261205150000-' + String(i).padStart(8, '0'), 'New', '', ''));
  const t = buildSandbox(rows);
  const r50 = t.call({ action: 'newTasks', since: 0, limit: 500 });
  assert.equal(r50.length, 50);
  const rDef = t.call({ action: 'newTasks' });
  assert.equal(rDef.length, 20);
  const empty = buildSandbox([]);
  assert.deepEqual(empty.call({ action: 'newTasks', since: 0 }), []);
});

test('same-second straggler: task at the watermark second is still discovered (inclusive >=)', () => {
  const rows = [
    makeRow(ids.g1, 'Assigned', 'SYNCED', '1578679644704739401'), // announced at its own second
    makeRow('TASK-261205160000-EFFF0007', 'New', 'SYNCED', '1578679644705001'), // announced, same second as straggler
    makeRow('TASK-261205160000-F0000008', 'New', '', '') // straggler created in the SAME second, not yet announced
  ];
  const t = buildSandbox(rows);
  // watermark = the shared creation second (advanced by the announced sibling)
  const res = t.call({ action: 'newTasks', since: Date.UTC(2026, 11, 5, 9, 0, 0) });
  assert.deepEqual(res.map(x => x.requestId), ['TASK-261205160000-F0000008']); // SYNCED sibling excluded; straggler discovered
});

test('existing contracts preserved: task response shape unchanged; existing actions still dispatched', () => {
  const rows = [makeRow(ids.g1, 'Assigned', 'SYNCED', '1578679644704739401')];
  const t = buildSandbox(rows);
  const task = t.call({ action: 'task', requestId: ids.g1 });
  assert.equal(task.requestId, ids.g1);
  assert.equal(task.syncStatus, 'SYNCED');
  assert.equal('createdMs' in task, false, 'task response gains NO new fields (smaller exception footprint)');
  assert.equal('rowNumber' in task, false);
  const unknown = t.call({ action: 'definitelyNotAnAction' });
  assert.equal(unknown.code, 'INVALID_ACTION');
  const get = t.doGet({});
  assert.equal(JSON.parse(get._s).code, 'METHOD_NOT_ALLOWED');
});
