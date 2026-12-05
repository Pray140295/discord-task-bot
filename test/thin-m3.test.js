'use strict';

// M3 Thin patch — VM verification against the exact candidate source.
// Proves: actor authorization (server-side), Effort Engine junction, read-only suggestion,
// and that the M2 extension + existing contracts are preserved.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const CANDIDATE = fs.readFileSync(path.resolve(__dirname, '..', '..', 'DISCORD-V2', 'G1-CANARY', 'm3', 'DiscordAPI.js'), 'utf8');
const TOKEN = 'z'.repeat(32);
const TASK = 'TASK-261205181509-D8E9948C';
const NANCY = '111111111111111111';
const OTHER = '222222222222222222';

// R1 fallback schema: REQUEST_ID=2(1), DESIGNER=15(14), STATUS=16(15), ROUND=17(16),
// START=19(18), REVIEW=20(19), DONE=21(20), MESSAGE_ID=23(22), SYNC_STATUS=28(27), READ_WIDTH=29
function makeRow(requestId, designer, status, extra = {}) {
  const r = new Array(29).fill('');
  r[1] = requestId; r[14] = designer; r[15] = status; r[16] = extra.round || '1';
  if (extra.start) r[18] = extra.start;
  if (extra.messageId) r[22] = extra.messageId;
  if (extra.syncStatus) r[27] = extra.syncStatus;
  return r;
}

function build(rows, opts = {}) {
  const state = { writes: [], flushes: 0, emitterCalls: [], coreCalls: [], props: {} };
  const settings = {
    getLastRow: () => 3,
    getRange: () => ({
      getDisplayValues: () => [
        ['Display', 'discordName', NANCY, 'NANCY', '1511385282346487883'],
        ['Display2', 'discordName2', OTHER, 'BEO', '1511385282346487884']
      ]
    })
  };
  const master = {
    getLastRow: () => 4 + rows.length,
    getRange: (row, col, numRows = 1, numCols = 1) => {
      const start = row - 5;
      const slice = start >= 0 ? rows.slice(start, start + numRows) : [];
      return {
        getValues: () => slice.map(r => (numCols >= 29 ? r.slice() : r.slice(col - 1, col - 1 + numCols))),
        getValue: () => (slice[0] ? slice[0][col - 1] : ''),
        setValue: v => { state.writes.push({ row, col, v }); if (slice[0]) slice[0][col - 1] = v; return v; },
        setValues: v => { state.writes.push({ row, col, v }); v[0].forEach((x, i) => { if (slice[0]) slice[0][col - 1 + i] = x; }); return v; },
        getDisplayValue: () => (slice[0] ? slice[0][col - 1] : ''),
        setFormula: () => {}, clearContent: () => {}
      };
    }
  };
  const sandbox = {
    PropertiesService: { getScriptProperties: () => ({ getProperty: k => (k === 'DISCORD_API_TOKEN' ? TOKEN : (state.props[k] ?? null)), setProperty: (k, v) => { state.props[k] = v; }, deleteProperty: k => { delete state.props[k]; } }) },
    ContentService: { createTextOutput: s => ({ _s: s, setMimeType() { return this; } }), MimeType: { JSON: 'JSON' } },
    SpreadsheetApp: { flush: () => { state.flushes += 1; } },
    LockService: { getScriptLock: () => ({ tryLock: () => true, waitLock() {}, releaseLock() {} }) },
    console: { log() {}, warn() {}, error() {} },
    getSS: () => ({ getSheetByName: n => (n === 'Thông Tin Task' ? master : n === 'SETTINGS' ? settings : null) }),
    dispatchToDesigner: () => { state.dispatched = (state.dispatched || 0) + 1; },
    writeLog: () => {},
    notifyZaloReview_: () => false,
    getNextRoundText: r => (r === 'R1' ? 'R2' : 'R1'),
    V162_emitEffortTransition_: (taskId, designer, status, asOf) => { state.emitterCalls.push({ taskId, designer, status, asOf }); return { ok: true }; },
    V16_callCore_: (action, payload) => {
      state.coreCalls.push({ action, payload });
      if (opts.coreThrows) throw new Error('V16_CORE_UNREACHABLE');
      return opts.coreResponse || { ok: true, status: 'CANDIDATES_FOUND', candidates: [{ designer: 'BEO', projectedUtilizationPct: 71.5, projectedRemainingHours: 12.5, deadlineFeasible: true }], rejected: [{ designer: 'NANCY', reason: 'LANE_HELD_MULTIPLE_DOING' }] };
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(CANDIDATE, sandbox, { filename: 'DiscordAPI.js' });
  const call = body => {
    const res = sandbox.doPost({ postData: { contents: JSON.stringify({ apiToken: TOKEN, ...body }) } });
    return JSON.parse(res._s);
  };
  return { call, state, rows };
}

// ---------- Effort junction ----------
test('M3 effort junction: Doing opens a session via the canonical emitter (exactly once)', () => {
  const rows = [makeRow(TASK, 'NANCY', 'Assigned')];
  const t = build(rows);
  const res = t.call({ action: 'status', requestId: TASK, status: 'Doing', actorDiscordId: NANCY, actorIsManager: false });
  assert.equal(res.status, 'Doing');
  assert.equal(res.changed, true);
  assert.equal(t.state.emitterCalls.length, 1);
  assert.deepEqual({ ...t.state.emitterCalls[0] }, { taskId: TASK, designer: 'NANCY', status: 'Doing', asOf: t.state.emitterCalls[0].asOf });
  assert.equal(typeof t.state.emitterCalls[0].asOf, 'number');
});

test('M3 effort junction: Review closes the session; Revision bumps the round and still emits', () => {
  const rows = [makeRow(TASK, 'NANCY', 'Doing')];
  const t = build(rows);
  t.call({ action: 'status', requestId: TASK, status: 'Review', actorDiscordId: NANCY, actorIsManager: false });
  assert.equal(t.state.emitterCalls.at(-1).status, 'Review');

  const rows2 = [makeRow(TASK, 'NANCY', 'Review', { round: 'R1' })];
  const t2 = build(rows2);
  const res = t2.call({ action: 'status', requestId: TASK, status: 'Revision', actorDiscordId: NANCY, actorIsManager: true });
  assert.equal(res.round, 'R2');
  assert.equal(t2.state.emitterCalls.at(-1).status, 'Revision');
});

test('M3 effort junction: Done emits; unchanged status does NOT emit (idempotent clicks)', () => {
  const rows = [makeRow(TASK, 'NANCY', 'Review')];
  const t = build(rows);
  t.call({ action: 'status', requestId: TASK, status: 'Done', actorDiscordId: NANCY, actorIsManager: true });
  assert.equal(t.state.emitterCalls.length, 1);
  assert.equal(t.state.emitterCalls[0].status, 'Done');

  // duplicate click: same status -> changed:false -> no second emission
  const res = t.call({ action: 'status', requestId: TASK, status: 'Done', actorDiscordId: NANCY, actorIsManager: true });
  assert.equal(res.changed, false);
  assert.equal(t.state.emitterCalls.length, 1);
});

test('M3 effort junction: invalid transition emits nothing (no partial session)', () => {
  const rows = [makeRow(TASK, 'NANCY', 'Assigned')];
  const t = build(rows);
  const res = t.call({ action: 'status', requestId: TASK, status: 'Done', actorDiscordId: NANCY, actorIsManager: true });
  assert.equal(res.code, 'INVALID_TRANSITION');
  assert.equal(t.state.emitterCalls.length, 0);
  assert.equal(t.state.writes.length, 0);
});

// ---------- server-side authorization ----------
test('M3 auth: non-manager assign is refused server-side', () => {
  const rows = [makeRow(TASK, '', 'New')];
  const t = build(rows);
  const res = t.call({ action: 'assign', requestId: TASK, designer: 'NANCY', actorDiscordId: OTHER, actorIsManager: false });
  assert.equal(res.code, 'FORBIDDEN');
  assert.equal(t.state.writes.length, 0);
});

test('M3 auth: manager assign succeeds and writes designer+status', () => {
  const rows = [makeRow(TASK, '', 'New')];
  const t = build(rows);
  const res = t.call({ action: 'assign', requestId: TASK, designer: 'NANCY', actorDiscordId: OTHER, actorIsManager: true });
  assert.equal(res.success, true);
  assert.equal(res.designer, 'NANCY');
  assert.equal(res.status, 'Assigned');
});

test('M3 auth: designer may move own task, cannot move another designer task', () => {
  const own = build([makeRow(TASK, 'NANCY', 'Assigned')]);
  assert.equal(own.call({ action: 'status', requestId: TASK, status: 'Doing', actorDiscordId: NANCY, actorIsManager: false }).changed, true);

  const foreign = build([makeRow(TASK, 'BEO', 'Assigned')]);
  const res = foreign.call({ action: 'status', requestId: TASK, status: 'Doing', actorDiscordId: NANCY, actorIsManager: false });
  assert.equal(res.code, 'FORBIDDEN');
  assert.equal(foreign.state.emitterCalls.length, 0);
});

test('M3 auth: Done/Revision are Manager-only even for the assigned designer', () => {
  const t = build([makeRow(TASK, 'NANCY', 'Review')]);
  const res = t.call({ action: 'status', requestId: TASK, status: 'Done', actorDiscordId: NANCY, actorIsManager: false });
  assert.equal(res.code, 'FORBIDDEN');
  assert.equal(t.state.emitterCalls.length, 0);
});

test('M3 auth: malformed actor identity is rejected', () => {
  const t = build([makeRow(TASK, 'NANCY', 'Assigned')]);
  const res = t.call({ action: 'status', requestId: TASK, status: 'Doing', actorDiscordId: 'not-a-snowflake', actorIsManager: false });
  assert.equal(res.code, 'INVALID_ACTOR');
});

test('M3 auth: absent actor keeps legacy trusted-token behaviour (backward compatible)', () => {
  const t = build([makeRow(TASK, 'NANCY', 'Assigned')]);
  const res = t.call({ action: 'status', requestId: TASK, status: 'Doing' });
  assert.equal(res.changed, true);
});

// ---------- read-only suggestion ----------
test('M3 suggest: delegates to the Core workload engine and never writes', () => {
  const t = build([makeRow(TASK, '', 'New')]);
  const res = t.call({ action: 'suggest', taskId: TASK });
  assert.equal(res.success, true);
  assert.equal(t.state.coreCalls.length, 1);
  assert.equal(t.state.coreCalls[0].action, 'suggest_for_task');
  assert.equal(JSON.stringify(t.state.coreCalls[0].payload), JSON.stringify({ taskId: TASK }));
  assert.equal(res.candidates.length, 1);
  assert.equal(res.candidates[0].designer, 'BEO');
  assert.equal(res.candidates[0].projectedUtilizationPct, 71.5);
  assert.equal(res.rejected[0].reason, 'LANE_HELD_MULTIPLE_DOING');
  assert.equal(t.state.writes.length, 0, 'suggestion must not mutate the Sheet');
  assert.equal(t.state.emitterCalls.length, 0);
  assert.equal(t.state.dispatched || 0, 0);
});

test('M3 suggest: Core failure is surfaced, not swallowed', () => {
  const t = build([makeRow(TASK, '', 'New')], { coreThrows: true });
  const res = t.call({ action: 'suggest', taskId: TASK });
  assert.equal(res.success, false);
  assert.equal(res.code, 'SUGGEST_FAILED');
  assert.match(res.message, /Core suggestion failed/);
});

test('M3 suggest: missing task id is rejected without a Core call', () => {
  const t = build([]);
  const res = t.call({ action: 'suggest' });
  assert.equal(res.code, 'INVALID_TASK_ID');
  assert.equal(t.state.coreCalls.length, 0);
});

// ---------- preservation ----------
test('M3 preserves M2: newTasks still works and is read-only', () => {
  const rows = [makeRow('TASK-261205170000-AAAA0001', '', 'New')];
  const t = build(rows);
  const res = t.call({ action: 'newTasks', since: 0, limit: 5 });
  assert.equal(Array.isArray(res), true);
  assert.equal(res[0].requestId, 'TASK-261205170000-AAAA0001');
  assert.equal(t.state.writes.length, 0);
  assert.equal(t.state.flushes, 0);
});

test('M3 preserves auth gate + doGet + unknown action', () => {
  const t = build([]);
  const bad = JSON.parse(t.call({ action: 'suggest', taskId: TASK, apiToken: 'WRONG' }).code ? JSON.stringify(t.call({ action: 'suggest', taskId: TASK, apiToken: 'WRONG' })) : '{}');
  assert.equal(bad.code, 'UNAUTHORIZED');
  assert.equal(t.call({ action: 'nope' }).code, 'INVALID_ACTION');
});

test('M3 preserves claimSync/discordInfo fencing', () => {
  const rows = [makeRow(TASK, 'NANCY', 'Assigned')];
  const t = build(rows);
  const claim = t.call({ action: 'claimSync', requestId: TASK });
  assert.equal(claim.claimed, true);
  const again = t.call({ action: 'claimSync', requestId: TASK });
  assert.equal(again.claimed, false);
  assert.equal(again.reason, 'NEEDS_RECONCILIATION');
});
