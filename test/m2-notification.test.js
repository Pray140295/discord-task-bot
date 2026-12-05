'use strict';

// M2 NOTIFY — automatic new-task notification with IMMUTABLE creation-timestamp watermark.
// Runs in-process (`node test/m2-notification.test.js`) against the REAL bot.js source (VM-loaded).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const BOT_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');

// Canonical fixture IDs (embedded creation clocks, Asia/Ho_Chi_Minh):
//   G1  TASK-261204111447-18A358B5 -> 2026-12-04T04:47:00Z
//   N1  TASK-261205140000-AAAA0001 -> 2026-12-05T07:00:00Z
//   N2  TASK-261205140100-BBBB0002 -> 2026-12-05T07:01:00Z
const G1_TASK = 'TASK-261204111447-18A358B5';
const NEW1 = 'TASK-261205140000-AAAA0001';
const NEW2 = 'TASK-261205140100-BBBB0002';
const NEW_CHANNEL = '1511385282346487883';

class ChainBuilder {
  constructor() { this.data = { fields: [] }; }
  setTitle(v) { this.data.title = v; return this; }
  setColor(v) { this.data.color = v; return this; }
  addFields(...f) { this.data.fields.push(...f); return this; }
  setCustomId(v) { this.data.customId = v; return this; }
  setLabel(v) { this.data.label = v; return this; }
  setStyle(v) { this.data.style = v; return this; }
  addComponents(c) { (this.data.components ||= []).push(c); return this; }
}

function makeMessage(id, requestId, channel) {
  return {
    id: String(id),
    url: `https://discord.test/messages/${id}`,
    author: { id: 'bot-user' },
    channel,
    embeds: [{ fields: [{ name: 'Request ID', value: requestId }] }]
  };
}

function makeChannel(id) {
  const channel = { id, sent: 0, deletes: 0, messageFetches: 0 };
  const stored = [];
  channel.messages = {
    async fetch(arg) {
      channel.messageFetches += 1;
      if (typeof arg === 'string') {
        const exact = stored.find(m => m.id === arg);
        if (!exact) throw new Error('Unknown message');
        return exact;
      }
      const page = stored.slice(0, arg.limit || 50);
      const collection = new Map(page.map(m => [m.id, m]));
      collection.last = () => page[page.length - 1];
      return collection;
    },
    async bulkDelete() { channel.deletes += 1; throw new Error('Unexpected bulk delete'); }
  };
  channel.send = async payload => {
    channel.sent += 1;
    const requestId = payload.embeds[0].data.fields.find(f => f.name === 'Request ID').value;
    const message = makeMessage(`sent-${channel.sent}-${Math.random().toString(16).slice(2, 6)}`, requestId, channel);
    stored.unshift(message); // newest first
    return message;
  };
  channel._stored = stored;
  return channel;
}

const BASE_ENV = {
  DISCORD_TOKEN: 'discord-token',
  GOOGLE_SCRIPT_URL: 'https://apps-script.test/exec',
  GOOGLE_SCRIPT_TOKEN: 'x'.repeat(32),
  MANAGER_ROLE_ID: 'manager',
  CHANNEL_TASK_NEW: NEW_CHANNEL,
  CHANNEL_REVIEW: 'review-channel',
  CHANNEL_DONE: 'done-channel'
};
const NOTIFY_ENV = { DISCORD_RUNTIME_MODE: 'NOTIFY' };

function makeTask(requestId, extra = {}) {
  return {
    requestId, sender: 's', team: 't', brand: 'b', category: 'c',
    deadline: 'd', priority: 'p', format: 'f', quantity: 1, brief: 'x',
    fileRef: '', designer: '', status: 'New', round: '1', syncStatus: '', messageId: '', ...extra
  };
}

function loadBot({ channels = {}, env = {}, apiHandler } = {}) {
  const handlers = {};
  const logs = [];
  const axiosCalls = [];
  const timers = [];
  const channelFetchCalls = [];

  const client = {
    user: { id: 'bot-user', tag: 'bot#0001' },
    channels: { fetch: async id => { channelFetchCalls.push(id); return channels[id] || null; } },
    on: (event, handler) => { handlers[event] = handler; },
    once: (event, handler) => { handlers[event] = handler; },
    rest: { on: () => {} },
    login: async () => undefined,
    isReady: () => true
  };

  const sandbox = {
    require(name) {
      if (name === 'dotenv') return { config() {} };
      if (name === 'axios') {
        return {
          post: async (_url, body) => {
            axiosCalls.push(body);
            if (!apiHandler) return { data: { success: true } };
            return { data: await apiHandler(body) };
          }
        };
      }
      if (name === 'express') return () => ({ get() {}, listen() {} });
      if (name === 'discord.js') {
        return {
          Client: function Client() { return client; },
          GatewayIntentBits: { Guilds: 1, GuildMessages: 2, MessageContent: 4 },
          ActionRowBuilder: ChainBuilder, ButtonBuilder: ChainBuilder,
          ButtonStyle: { Primary: 1, Success: 2, Secondary: 3, Danger: 4 },
          EmbedBuilder: ChainBuilder
        };
      }
      throw new Error(`Unexpected module: ${name}`);
    },
    process: { env: { ...BASE_ENV, ...env }, exitCode: 0 },
    console: {
      log: (...args) => logs.push(['log', ...args]),
      warn: (...args) => logs.push(['warn', ...args]),
      error: (...args) => logs.push(['error', ...args])
    },
    setTimeout(fn, ms) { timers.push(ms); return timers.length; },
    clearTimeout() {}
  };

  vm.createContext(sandbox);
  vm.runInContext(BOT_SOURCE, sandbox, { filename: 'bot.js' });

  return {
    notifyPoll: sandbox.notifyPoll,
    startPolling: sandbox.startPolling,
    handlers,
    logs: () => logs.map(l => l.slice(1).map(x => typeof x === 'object' ? JSON.stringify(x) : String(x)).join(' ')),
    axiosCalls,
    timers,
    channelFetchCalls
  };
}

const NOTIFY_SUCCESS = body => {
  if (body.action === 'newTasks') {
    const since = Number(body.since || 0);
    const rows = [];
    if (since < Date.UTC(2026, 11, 5, 7, 0, 0)) rows.push(makeTask(NEW1));
    if (since < Date.UTC(2026, 11, 5, 7, 1, 0)) rows.push(makeTask(NEW2));
    return rows;
  }
  if (body.action === 'claimSync') return { success: true, claimed: true };
  if (body.action === 'discordInfo') return { success: true, changed: true };
};

test('M2-1+2+3. timestamp watermark: new rows processed in creation order; legacy batch never consumed', async () => {
  const ch = makeChannel(NEW_CHANNEL);
  const bot = loadBot({
    channels: { [NEW_CHANNEL]: ch },
    env: { ...NOTIFY_ENV, DISCORD_NOTIFY_INITIAL_SINCE: G1_TASK },
    apiHandler: NOTIFY_SUCCESS
  });
  await bot.notifyPoll();
  const newTasksCalls = bot.axiosCalls.filter(c => c.action === 'newTasks');
  assert.equal(newTasksCalls.length, 1);
  assert.equal(newTasksCalls[0].since, Date.UTC(2026, 11, 4, 4, 14, 47)); // parsed from the G1 Task ID
  assert.equal(newTasksCalls[0].limit, 20);
  assert.equal(newTasksCalls[0].afterRow, undefined); // no row semantics anywhere
  assert.equal(ch.sent, 2);
  const claims = bot.axiosCalls.filter(c => c.action === 'claimSync').map(c => c.requestId);
  assert.deepEqual(claims, [NEW1, NEW2]); // creation order 07:00 -> 07:01
  assert.equal(bot.axiosCalls.filter(c => c.action === 'unsynced').length, 0); // legacy batch never consumed
  assert.ok(bot.logs().some(m => m.includes('M2_WATERMARK_BOOTSTRAP') && m.includes('env-initial-since')));
  assert.equal(bot.logs().filter(m => m.includes('M2_SYNCED')).length, 2);
  await bot.notifyPoll(); // watermark advanced to 07:01 -> empty batch, no resend
  assert.equal(ch.sent, 2);
  assert.equal(bot.axiosCalls.filter(c => c.action === 'newTasks').slice(-1)[0].since, Date.UTC(2026, 11, 5, 7, 1, 0));
});

test('M2-4. bootstrap from durable Discord scan; G1 task never re-claimed', async () => {
  const ch = makeChannel(NEW_CHANNEL);
  ch._stored.unshift(makeMessage('hist-1', G1_TASK, ch)); // prior announcement ledger
  const bot = loadBot({
    channels: { [NEW_CHANNEL]: ch },
    env: NOTIFY_ENV,
    apiHandler: body => {
      if (body.action === 'newTasks') {
        const since = Number(body.since || 0);
        return since < Date.UTC(2026, 11, 5, 7, 0, 0) ? [makeTask(NEW1)] : [];
      }
      if (body.action === 'claimSync') return { success: true, claimed: true };
      if (body.action === 'discordInfo') return { success: true, changed: true };
    }
  });
  await bot.notifyPoll();
  assert.ok(bot.logs().some(m => m.includes('M2_WATERMARK_BOOTSTRAP') && m.includes('discord-scan') && m.includes(G1_TASK)));
  const newTasksCalls = bot.axiosCalls.filter(c => c.action === 'newTasks');
  assert.equal(newTasksCalls[0].since, Date.UTC(2026, 11, 4, 4, 14, 47));
  assert.equal(ch.sent, 1); // only N1 (post-watermark) announced
  assert.equal(bot.axiosCalls.filter(c => c.action === 'claimSync').map(c => c.requestId).join(','), NEW1);
  assert.equal(bot.axiosCalls.some(c => c.requestId === G1_TASK), false); // G1 metadata untouched
});

test('M2-5. no parseable history and no INITIAL_SINCE -> M2_WATERMARK_REQUIRED, fail-closed', async () => {
  const ch = makeChannel(NEW_CHANNEL);
  const bot = loadBot({ channels: { [NEW_CHANNEL]: ch }, env: NOTIFY_ENV, apiHandler: () => [] });
  await bot.notifyPoll();
  bot.startPolling();
  assert.ok(bot.logs().some(m => m.includes('M2_WATERMARK_REQUIRED')));
  assert.equal(bot.axiosCalls.length, 0);
  assert.equal(ch.sent, 0);
  assert.equal(bot.timers.filter(ms => ms === 15000).length, 0);
});

test('M2-6. Thin API without newTasks action -> M2_API_EXTENSION_MISSING once, idles safely', async () => {
  const ch = makeChannel(NEW_CHANNEL);
  const bot = loadBot({
    channels: { [NEW_CHANNEL]: ch },
    env: { ...NOTIFY_ENV, DISCORD_NOTIFY_INITIAL_SINCE: G1_TASK },
    apiHandler: body => {
      if (body.action === 'newTasks') return { success: false, code: 'INVALID_ACTION', message: 'Unknown action' };
      return { success: true };
    }
  });
  await bot.notifyPoll();
  await bot.notifyPoll();
  await bot.notifyPoll();
  assert.equal(bot.logs().filter(m => m.includes('M2_API_EXTENSION_MISSING')).length, 1);
  assert.equal(ch.sent, 0);
  assert.equal(bot.axiosCalls.filter(c => c.action === 'claimSync').length, 0);
});

test('M2-7. mid-batch failure: cursor does not advance past the failure; order preserved on retry', async () => {
  const ch = makeChannel(NEW_CHANNEL);
  let sendFail = true;
  const bot = loadBot({
    channels: { [NEW_CHANNEL]: ch },
    env: { ...NOTIFY_ENV, DISCORD_NOTIFY_INITIAL_SINCE: G1_TASK },
    apiHandler: body => {
      if (body.action === 'newTasks') {
        const since = Number(body.since || 0);
        const rows = [];
        if (since < Date.UTC(2026, 11, 5, 7, 0, 0)) rows.push(makeTask(NEW1));
        if (since < Date.UTC(2026, 11, 5, 7, 1, 0)) rows.push(makeTask(NEW2));
        return rows;
      }
      if (body.action === 'claimSync') return { success: true, claimed: true };
      if (body.action === 'discordInfo') return { success: true };
    }
  });
  ch.send = async () => { throw new Error('send rejected'); };
  await bot.notifyPoll(); // N1 claim ok, send throws -> cursor stays at G1 ts; N2 never attempted
  const firstClaims = bot.axiosCalls.filter(c => c.action === 'claimSync').map(c => c.requestId).join(',');
  assert.equal(firstClaims, NEW1);
  ch.send = async payload => { ch.sent += 1; const rid = payload.embeds[0].data.fields.find(f => f.name === 'Request ID').value; ch._stored.unshift(makeMessage(`ok-${ch.sent}`, rid, ch)); return makeMessage(`ok-${ch.sent}`, rid, ch); };
  await bot.notifyPoll(); // retry from same watermark -> N1 then N2
  await bot.notifyPoll(); // cycle 3: request carries the advanced watermark (set during cycle 2) -> empty batch
  assert.equal(ch.sent, 2);
  assert.equal(bot.logs().filter(m => m.includes('M2_SYNCED')).length, 2);
  const lastSince = bot.axiosCalls.filter(c => c.action === 'newTasks').slice(-1)[0].since;
  assert.equal(lastSince, Date.UTC(2026, 11, 5, 7, 1, 0)); // watermark = ts(N2), advanced only after both succeeded
});

test('M2-8. NOTIFY with disabled guard -> fail-closed observer + halt', async () => {
  const ch = makeChannel(NEW_CHANNEL);
  const bot = loadBot({
    channels: { [NEW_CHANNEL]: ch },
    env: { DISCORD_RUNTIME_MODE: 'NOTIFY', DISCORD_DIAGNOSTIC_READ_ONLY: 'false' }
  });
  await bot.handlers.clientReady();
  await new Promise(r => setImmediate(r));
  assert.ok(bot.logs().some(m => m.includes('M2_CONFIG_INVALID') && m.includes('guard_must_remain_enabled')));
  assert.equal(bot.timers.filter(ms => ms === 15000).length, 0);
  assert.equal(ch.sent, 0);
});

test('M2-9. interactions remain blocked in NOTIFY mode', async () => {
  const bot = loadBot({ env: NOTIFY_ENV });
  const calls = { deferReply: 0, editReply: 0, roleFetch: 0 };
  await bot.handlers.interactionCreate({
    customId: 'assign_NANCY',
    user: { id: 'user-1' },
    message: { embeds: [{ fields: [{ name: 'Request ID', value: NEW1 }] }], edit: async () => {} },
    isButton: () => true,
    inGuild: () => true,
    guild: { members: { fetch: async () => { calls.roleFetch += 1; return { roles: { cache: new Map() } }; } } },
    deferReply: async () => { calls.deferReply += 1; },
    editReply: async () => { calls.editReply += 1; },
    reply: async () => {},
    deferred: false,
    replied: false
  });
  assert.deepEqual(calls, { deferReply: 0, editReply: 0, roleFetch: 0 });
  assert.equal(bot.axiosCalls.length, 0);
});

test('M2-10. no Discord message deletion anywhere in M2 flow', async () => {
  const ch = makeChannel(NEW_CHANNEL);
  const bot = loadBot({
    channels: { [NEW_CHANNEL]: ch },
    env: { ...NOTIFY_ENV, DISCORD_NOTIFY_INITIAL_SINCE: G1_TASK },
    apiHandler: NOTIFY_SUCCESS
  });
  await bot.notifyPoll();
  assert.equal(ch.deletes, 0);
  assert.equal(/\.messages\.delete\(|bulkDelete\(/.test(BOT_SOURCE), false);
});

test('M2-11. observer default unchanged; NOTIFY absent -> no M2 activity', async () => {
  const ch = makeChannel(NEW_CHANNEL);
  const bot = loadBot({ channels: { [NEW_CHANNEL]: ch }, env: {} });
  await bot.notifyPoll();
  assert.equal(bot.axiosCalls.length, 0);
  assert.equal(ch.sent, 0);
  assert.ok(bot.logs().every(m => !m.includes('M2_GATE_ACTIVE')));
});

test('M2-12. same-second tasks: both announced, none silently lost (inclusive boundary)', async () => {
  const ch = makeChannel(NEW_CHANNEL);
  // Two tasks created in the SAME second (identical embedded clock)
  const bot = loadBot({
    channels: { [NEW_CHANNEL]: ch },
    env: { ...NOTIFY_ENV, DISCORD_NOTIFY_INITIAL_SINCE: G1_TASK },
    apiHandler: body => {
      if (body.action === 'newTasks') return [makeTask('TASK-261205160000-EFFF0007'), makeTask('TASK-261205160000-F0000008')];
      if (body.action === 'claimSync') return { success: true, claimed: true };
      if (body.action === 'discordInfo') return { success: true, changed: true };
    }
  });
  await bot.notifyPoll();
  assert.equal(ch.sent, 2); // both same-second tasks announced
  assert.deepEqual(bot.axiosCalls.filter(c => c.action === 'claimSync').map(c => c.requestId),
    ['TASK-261205160000-EFFF0007', 'TASK-261205160000-F0000008']);
  await bot.notifyPoll(); // watermark = that same second; SYNCED fence prevents duplicates
  assert.equal(ch.sent, 2);
});

// ---------- reliability design-check cases (ChatGPT review) ----------
test('REL-1/2. row deletion + reordering cannot affect discovery (IDs immutable; server contract is creation-ordered)', async () => {
  const ch = makeChannel(NEW_CHANNEL);
  const bot = loadBot({
    channels: { [NEW_CHANNEL]: ch },
    env: { ...NOTIFY_ENV, DISCORD_NOTIFY_INITIAL_SINCE: G1_TASK },
    apiHandler: body => {
      if (body.action === 'newTasks') {
        // Master rows were deleted/reordered server-side — but IDs are immutable, so the
        // server contract (creation-ordered ASC, proven in test/thin-extension.test.js shuffle
        // + sort case) still yields a stable response. No row numbers exist in any request.
        return [makeTask(NEW1), makeTask(NEW2)];
      }
      if (body.action === 'claimSync') return { success: true, claimed: true };
      if (body.action === 'discordInfo') return { success: true, changed: true };
    }
  });
  await bot.notifyPoll();
  assert.equal(ch.sent, 2);
  const claims = bot.axiosCalls.filter(c => c.action === 'claimSync').map(c => c.requestId);
  assert.deepEqual(claims, [NEW1, NEW2]); // creation order; zero row-based requests
  assert.ok(bot.axiosCalls.every(c => c.afterRow === undefined && c.rowNumber === undefined));
});

test('REL-3. ledger regression (older announcement) -> safe: SYNCED fence + no duplicates', async () => {
  const ch = makeChannel(NEW_CHANNEL);
  ch._stored.unshift(makeMessage('old-ledger', 'TASK-261203000000-CCC00003', ch)); // stale ledger (older task)
  const bot = loadBot({
    channels: { [NEW_CHANNEL]: ch },
    env: NOTIFY_ENV,
    apiHandler: body => {
      if (body.action === 'newTasks') {
        const since = Number(body.since || 0);
        const rows = [];
        // N1 already announced+SYNCED (server filter excludes), N2 announced but SYNCED too,
        // N3 is genuinely new -> only N3 may ever be returned.
        if (since < Date.UTC(2026, 11, 5, 7, 2, 0)) rows.push(makeTask('TASK-261205140200-CCCC0003'));
        return rows;
      }
      if (body.action === 'claimSync') return { success: true, claimed: true };
      if (body.action === 'discordInfo') return { success: true, changed: true };
    }
  });
  await bot.notifyPoll();
  assert.ok(bot.logs().some(m => m.includes('M2_WATERMARK_BOOTSTRAP') && m.includes('discord-scan')));
  assert.equal(ch.sent, 1); // only the genuinely new task
  assert.equal(bot.axiosCalls.filter(c => c.action === 'claimSync').map(c => c.requestId).join(','), 'TASK-261205140200-CCCC0003');
});

test('REL-8. Pending/Cancelled tasks are never announced (server contract + bot neutrality)', async () => {
  const ch = makeChannel(NEW_CHANNEL);
  const bot = loadBot({
    channels: { [NEW_CHANNEL]: ch },
    env: { ...NOTIFY_ENV, DISCORD_NOTIFY_INITIAL_SINCE: G1_TASK },
    apiHandler: body => {
      if (body.action === 'newTasks') return []; // server excludes Pending/Cancelled per contract
      if (body.action === 'claimSync') return { success: true, claimed: true };
      if (body.action === 'discordInfo') return { success: true, changed: true };
    }
  });
  await bot.notifyPoll();
  assert.equal(ch.sent, 0);
  assert.equal(bot.axiosCalls.filter(c => c.action === 'claimSync').length, 0);
  // server-side exclusion itself is proven in test/thin-extension.test.js
});
