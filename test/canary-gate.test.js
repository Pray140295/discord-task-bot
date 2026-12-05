'use strict';

// G1 CANARY GATE — targeted local acceptance suite (runs in-process: `node test/canary-gate.test.js`).
// Covers the 12 acceptance cases from the G1 brief against the ACTUAL bot.js source (VM-loaded, no network).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const BOT_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
const CANARY_TASK = 'TASK-261205120000-DEADBEEF';
const CANARY_CHANNEL = '999988887777666555';
const OTHER_TASK_1 = 'TASK-261205120000-11111111';
const OTHER_TASK_2 = 'TASK-261205120000-22222222';

class ChainBuilder {
  constructor() { this.data = { fields: [] }; }
  setTitle(value) { this.data.title = value; return this; }
  setColor(value) { this.data.color = value; return this; }
  addFields(...fields) { this.data.fields.push(...fields); return this; }
  setCustomId(value) { this.data.customId = value; return this; }
  setLabel(value) { this.data.label = value; return this; }
  setStyle(value) { this.data.style = value; return this; }
  addComponents(component) { (this.data.components ||= []).push(component); return this; }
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
    const message = makeMessage(`sent-${channel.sent}-${Date.now() % 100000}`, requestId, channel);
    stored.unshift(message);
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
  CHANNEL_TASK_NEW: 'new-channel',
  CHANNEL_REVIEW: 'review-channel',
  CHANNEL_DONE: 'done-channel'
};
const CANARY_ENV = {
  DISCORD_RUNTIME_MODE: 'CANARY',
  DISCORD_CANARY_TASK_ID: CANARY_TASK,
  DISCORD_CANARY_CHANNEL_ID: CANARY_CHANNEL
};

function makeTask(requestId, extra = {}) {
  return {
    requestId, sender: 's', team: 't', brand: 'b', category: 'c',
    deadline: 'd', priority: 'p', format: 'f', quantity: 1, brief: 'x',
    fileRef: '', designer: '', status: 'New', round: '1', syncStatus: '', messageId: '', ...extra
  };
}

function loadBot({ channels = {}, env = {}, apiHandler } = {}) {
  const handlers = {};
  const restHandlers = {};
  const logs = [];
  const axiosCalls = [];
  const timers = [];
  const channelFetchCalls = [];

  const client = {
    user: { id: 'bot-user', tag: 'bot#0001' },
    channels: {
      fetch: async id => { channelFetchCalls.push(id); return channels[id] || null; }
    },
    on: (event, handler) => { handlers[event] = handler; },
    once: (event, handler) => { handlers[event] = handler; },
    rest: { on: (event, handler) => { restHandlers[event] = handler; } },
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
          ActionRowBuilder: ChainBuilder,
          ButtonBuilder: ChainBuilder,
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
    poll: sandbox.poll,
    canaryPoll: sandbox.canaryPoll,
    startPolling: sandbox.startPolling,
    api: sandbox.api,
    handlers,
    logs: () => logs.map(l => l.slice(1).map(x => typeof x === 'object' ? JSON.stringify(x) : String(x)).join(' ')),
    axiosCalls,
    timers,
    channelFetchCalls,
    raw: () => logs
  };
}

const getLogs = bot => bot.logs();

// ---------- §4.12 Observer mode unchanged ----------
test('12. observer mode: no CANARY env -> identical guard behavior, no canary path', async () => {
  const bot = loadBot({ env: {} });
  await bot.canaryPoll();
  await bot.poll();
  bot.startPolling();
  assert.equal(bot.axiosCalls.length, 0);
  assert.equal(bot.channelFetchCalls.length, 0);
  assert.equal(bot.timers.filter(ms => ms === 15000).length, 0);
  assert.ok(getLogs(bot).some(m => m.includes('DISCORD_RUNTIME_MODE') && m.includes('OBSERVER')));
  await assert.rejects(bot.api('claimSync', { requestId: CANARY_TASK }), /DIAGNOSTIC_READ_ONLY/);
});

test('12b. observer with guard lifted still uses the original full sync path (pre-existing, not canary)', async () => {
  const canary = makeChannel(CANARY_CHANNEL);
  const newCh = makeChannel('new-channel');
  const bot = loadBot({
    channels: { [CANARY_CHANNEL]: canary, 'new-channel': newCh },
    env: { DISCORD_DIAGNOSTIC_READ_ONLY: 'false' },
    apiHandler: body => {
      if (body.action === 'unsynced') return [makeTask(CANARY_TASK)]; // poll() (full sync path) still consumes the batch
      if (body.action === 'designers') return [{ name: 'DESIGNER', discordUserId: '111', channelId: '222' }];
      if (body.action === 'claimSync') return { success: true, claimed: true };
      if (body.action === 'discordInfo') return { success: true, changed: true };
    }
  });
  await bot.poll();
  assert.equal(newCh.sent, 1);
  assert.equal(canary.sent, 0); // full sync path targets CHANNEL_TASK_NEW, never the canary channel
});

// ---------- §4.1/§4.2 Fail-closed config ----------
test('1. missing canary task id -> fail-closed observer, zero sends and zero claims', async () => {
  const canary = makeChannel(CANARY_CHANNEL);
  const bot = loadBot({
    channels: { [CANARY_CHANNEL]: canary },
    env: { DISCORD_RUNTIME_MODE: 'CANARY', DISCORD_CANARY_CHANNEL_ID: CANARY_CHANNEL },
    apiHandler: body => { if (body.action === 'task' && body.requestId === CANARY_TASK) return makeTask(CANARY_TASK); }
  });
  await bot.canaryPoll();
  bot.startPolling();
  assert.equal(bot.axiosCalls.length, 0);
  assert.equal(canary.sent, 0);
  assert.equal(bot.timers.filter(ms => ms === 15000).length, 0);
  assert.ok(getLogs(bot).some(m => m.includes('CANARY_CONFIG_INVALID') && m.includes('invalid_canary_task_id')));
});

test('2. invalid canary task id format -> fail-closed observer', async () => {
  const bot = loadBot({
    env: { DISCORD_RUNTIME_MODE: 'CANARY', DISCORD_CANARY_TASK_ID: 'NOT-A-TASK', DISCORD_CANARY_CHANNEL_ID: CANARY_CHANNEL }
  });
  await bot.canaryPoll();
  assert.equal(bot.axiosCalls.length, 0);
  assert.ok(getLogs(bot).some(m => m.includes('CANARY_CONFIG_INVALID') && m.includes('invalid_canary_task_id')));
});

test('2b. unknown runtime mode -> fail-closed observer', async () => {
  const bot = loadBot({ env: { DISCORD_RUNTIME_MODE: 'FULL' } });
  await bot.canaryPoll();
  assert.equal(bot.axiosCalls.length, 0);
  assert.ok(getLogs(bot).some(m => m.includes('CANARY_CONFIG_INVALID') && m.includes('unknown_runtime_mode')));
});

test('2c. canary refuses to arm when the guard is disabled', async () => {
  const bot = loadBot({
    env: { DISCORD_RUNTIME_MODE: 'CANARY', DISCORD_CANARY_TASK_ID: CANARY_TASK, DISCORD_CANARY_CHANNEL_ID: CANARY_CHANNEL, DISCORD_DIAGNOSTIC_READ_ONLY: 'false' }
  });
  assert.ok(getLogs(bot).some(m => m.includes('CANARY_CONFIG_INVALID') && m.includes('guard_must_remain_enabled')));
  await bot.canaryPoll(); // fell back to observer -> full poll guarded? guard=false would run full poll only via poll(); canaryPoll returns
  assert.equal(bot.axiosCalls.length, 0);
});

// ---------- §4.5 Missing destination fails closed ----------
test('5. canary channel missing/inaccessible -> zero sends, zero claims, error reported', async () => {
  const bot = loadBot({
    channels: {}, // destination not resolvable
    env: CANARY_ENV,
    apiHandler: body => { if (body.action === 'task' && body.requestId === CANARY_TASK) return makeTask(CANARY_TASK); }
  });
  await bot.canaryPoll();
  assert.equal(bot.axiosCalls.filter(c => c.action === 'claimSync').length, 0);
  assert.equal(bot.axiosCalls.filter(c => c.action === 'discordInfo').length, 0);
  assert.ok(getLogs(bot).some(m => m.includes('CANARY_SYNC_ERROR') && m.includes('not a sendable text channel')));
});

test('5b. invalid canary channel id format -> fail-closed observer', async () => {
  const bot = loadBot({
    env: { DISCORD_RUNTIME_MODE: 'CANARY', DISCORD_CANARY_TASK_ID: CANARY_TASK, DISCORD_CANARY_CHANNEL_ID: 'not-a-snowflake' }
  });
  await bot.canaryPoll();
  assert.equal(bot.axiosCalls.length, 0);
  assert.ok(getLogs(bot).some(m => m.includes('CANARY_CONFIG_INVALID') && m.includes('invalid_canary_channel_id')));
});

// ---------- §4.3/§4.4/§4.6 Only the allowlisted task, approved channel only ----------
test('3+4+6. direct task fetch: single claim/send/finalize on the approved channel', async () => {
  const canary = makeChannel(CANARY_CHANNEL);
  const bot = loadBot({
    channels: { [CANARY_CHANNEL]: canary },
    env: CANARY_ENV,
    apiHandler: body => {
      if (body.action === 'task' && body.requestId === CANARY_TASK) return makeTask(CANARY_TASK);
      if (body.action === 'claimSync') return { success: true, claimed: true };
      if (body.action === 'discordInfo') return { success: true, changed: true };
    }
  });
  await bot.canaryPoll();
  const claims = bot.axiosCalls.filter(c => c.action === 'claimSync');
  const finalizes = bot.axiosCalls.filter(c => c.action === 'discordInfo');
  assert.equal(claims.length, 1);
  assert.equal(claims[0].requestId, CANARY_TASK);
  assert.equal(finalizes.length, 1);
  assert.equal(finalizes[0].requestId, CANARY_TASK);
  assert.equal(canary.sent, 1);
  assert.deepEqual(bot.channelFetchCalls, [CANARY_CHANNEL]); // approved channel only
  assert.ok(getLogs(bot).some(m => m.includes('CANARY_SYNCED')));
  assert.ok(getLogs(bot).some(m => m.includes('CANARY_TASK_MATCH') && m.includes('"found":true')));
  assert.ok(getLogs(bot).some(m => m.includes('CANARY_CLAIM_RESULT') && m.includes('"claimed":true')));
  assert.ok(getLogs(bot).some(m => m.includes('CANARY_SEND_RESULT')));
  assert.ok(getLogs(bot).some(m => m.includes('CANARY_PERSIST_RESULT')));
});

test('G1-RC. unsynced batch excludes the canary task (root cause 2026-12-05) -> direct task fetch still processes it', async () => {
  const canary = makeChannel(CANARY_CHANNEL);
  const bot = loadBot({
    channels: { [CANARY_CHANNEL]: canary },
    env: CANARY_ENV,
    apiHandler: body => {
      // Emulates production: >100 older unsynced rows fill the row-ordered unsynced batch,
      // so the canary task (row 533) is absent from it — yet the `task` action still resolves it.
      if (body.action === 'unsynced') {
        return Array.from({ length: 101 }, (_, i) => makeTask('TASK-000000000000-' + String(i).padStart(8, '0')));
      }
      if (body.action === 'task' && body.requestId === CANARY_TASK) return makeTask(CANARY_TASK);
      if (body.action === 'claimSync') return { success: true, claimed: true };
      if (body.action === 'discordInfo') return { success: true, changed: true };
    }
  });
  await bot.canaryPoll();
  assert.equal(canary.sent, 1);
  assert.equal(bot.axiosCalls.filter(c => c.action === 'claimSync').length, 1);
  assert.ok(getLogs(bot).some(m => m.includes('CANARY_SYNCED')));
});

test('3b. canary embed carries the canary title and no components (no status/assign buttons)', async () => {
  const canary = makeChannel(CANARY_CHANNEL);
  let sentPayload = null;
  const bot = loadBot({
    channels: { [CANARY_CHANNEL]: canary },
    env: CANARY_ENV,
    apiHandler: body => {
      if (body.action === 'task' && body.requestId === CANARY_TASK) return makeTask(CANARY_TASK);
      if (body.action === 'claimSync') { sentPayload = null; return { success: true, claimed: true }; }
      if (body.action === 'discordInfo') return { success: true };
    }
  });
  // capture the send payload through a wrapped channel
  canary.send = async payload => { sentPayload = payload; canary.sent += 1; return makeMessage('sent-x', CANARY_TASK, canary); };
  await bot.canaryPoll();
  assert.ok(sentPayload, 'send should have happened');
  assert.equal(sentPayload.embeds[0].data.title.includes('DISCORD-CANARY'), true);
  assert.equal(sentPayload.components, undefined);
  assert.equal(JSON.stringify(sentPayload.allowedMentions), '{"parse":[]}');
});

test('4b. non-canary write attempts are refused at the api() boundary in canary mode', async () => {
  const bot = loadBot({ env: CANARY_ENV });
  for (const requestId of [OTHER_TASK_1, OTHER_TASK_2, 'TASK-000000000000-AAAAAAAA']) {
    await assert.rejects(bot.api('claimSync', { requestId }), /DIAGNOSTIC_READ_ONLY/);
    await assert.rejects(bot.api('discordInfo', { requestId, messageId: '1', channelId: '2' }), /DIAGNOSTIC_READ_ONLY/);
    await assert.rejects(bot.api('assign', { requestId, designer: 'X' }), /DIAGNOSTIC_READ_ONLY/);
    await assert.rejects(bot.api('status', { requestId, status: 'Doing' }), /DIAGNOSTIC_READ_ONLY/);
  }
  assert.equal(bot.axiosCalls.length, 0);
  await bot.api('claimSync', { requestId: CANARY_TASK }); // canary task itself is allowed
  assert.equal(bot.axiosCalls.length, 1);
});

// ---------- §4.7 API business failure is not success ----------
test('7. claimSync business failure -> no send, no false success', async () => {
  const canary = makeChannel(CANARY_CHANNEL);
  const bot = loadBot({
    channels: { [CANARY_CHANNEL]: canary },
    env: CANARY_ENV,
    apiHandler: body => {
      if (body.action === 'task' && body.requestId === CANARY_TASK) return makeTask(CANARY_TASK);
      if (body.action === 'claimSync') return { success: false, code: 'BUSY', message: 'Another operation is running, retry' };
    }
  });
  await assert.rejects(bot.api('claimSync', { requestId: CANARY_TASK }), /Another operation is running/);
  await bot.canaryPoll();
  assert.equal(canary.sent, 0);
  assert.ok(getLogs(bot).some(m => m.includes('CANARY_SYNC_ERROR')));
});

test('7b. discordInfo business failure after send -> error surfaced, not treated as success', async () => {
  const canary = makeChannel(CANARY_CHANNEL);
  const bot = loadBot({
    channels: { [CANARY_CHANNEL]: canary },
    env: CANARY_ENV,
    apiHandler: body => {
      if (body.action === 'task' && body.requestId === CANARY_TASK) return makeTask(CANARY_TASK);
      if (body.action === 'claimSync') return { success: true, claimed: true };
      if (body.action === 'discordInfo') return { success: false, code: 'SERVER_ERROR', message: 'Request could not be processed' };
    }
  });
  await bot.canaryPoll();
  assert.equal(canary.sent, 1); // message exists on Discord...
  assert.ok(getLogs(bot).some(m => m.includes('CANARY_SYNC_ERROR'))); // ...but the failure is reported
});

// ---------- §4.8/§4.9 No duplicate across polls and restarts ----------
test('8. repeated polling after send -> no duplicate embed (reconcile by scan)', async () => {
  const canary = makeChannel(CANARY_CHANNEL);
  let pollN = 0;
  const bot = loadBot({
    channels: { [CANARY_CHANNEL]: canary },
    env: CANARY_ENV,
    apiHandler: body => {
      if (body.action === 'task' && body.requestId === CANARY_TASK) {
        pollN += 1;
        // cycle 1: fresh task; cycle 2+: server has the message persisted (POSTING + messageId would be absent
        // here since finalize succeeded -> SYNCED; emulate reconcile-after-send with messageId for scan path)
        return pollN === 1 ? makeTask(CANARY_TASK) : makeTask(CANARY_TASK, { syncStatus: 'POSTING', messageId: 'sent-1' });
      }
      if (body.action === 'claimSync') return { success: true, claimed: true };
      if (body.action === 'discordInfo') return { success: true };
    }
  });
  await bot.canaryPoll();
  await bot.canaryPoll();
  await bot.canaryPoll();
  assert.equal(canary.sent, 1);
  const finalizeCalls = bot.axiosCalls.filter(c => c.action === 'discordInfo').length;
  assert.ok(finalizeCalls >= 2); // idempotent re-finalize via scan, never a resend
});

test('9. restart with persisted SYNCED state -> CANARY_ALREADY_SYNCED, zero sends', async () => {
  const canary = makeChannel(CANARY_CHANNEL);
  const bot = loadBot({
    channels: { [CANARY_CHANNEL]: canary },
    env: CANARY_ENV,
    apiHandler: body => { if (body.action === 'task' && body.requestId === CANARY_TASK) return makeTask(CANARY_TASK, { syncStatus: 'SYNCED', messageId: 'sent-1' }); }
  });
  await bot.canaryPoll();
  bot.startPolling();
  assert.equal(canary.sent, 0);
  assert.equal(bot.axiosCalls.filter(c => c.action === 'claimSync').length, 0);
  assert.ok(getLogs(bot).some(m => m.includes('CANARY_ALREADY_SYNCED')));
});

test('9b. task returned as POSTING with messageId -> reconcile only, no resend', async () => {
  const canary = makeChannel(CANARY_CHANNEL);
  const bot = loadBot({
    channels: { [CANARY_CHANNEL]: canary },
    env: CANARY_ENV,
    apiHandler: body => {
      if (body.action === 'task' && body.requestId === CANARY_TASK) return makeTask(CANARY_TASK, { syncStatus: 'POSTING', messageId: 'sent-1' });
      if (body.action === 'discordInfo') return { success: true };
    }
  });
  canary._stored.unshift(makeMessage('sent-1', CANARY_TASK, canary)); // historical message discoverable by scan
  await bot.canaryPoll();
  assert.equal(canary.sent, 0);
  assert.equal(bot.axiosCalls.filter(c => c.action === 'claimSync').length, 0);
  assert.equal(bot.axiosCalls.filter(c => c.action === 'discordInfo').length, 1);
});

test('9c. claimSync NEEDS_RECONCILIATION -> no send', async () => {
  const canary = makeChannel(CANARY_CHANNEL);
  const bot = loadBot({
    channels: { [CANARY_CHANNEL]: canary },
    env: CANARY_ENV,
    apiHandler: body => {
      if (body.action === 'task' && body.requestId === CANARY_TASK) return makeTask(CANARY_TASK);
      if (body.action === 'claimSync') return { success: true, claimed: false, reason: 'NEEDS_RECONCILIATION' };
    }
  });
  await bot.canaryPoll();
  assert.equal(canary.sent, 0);
});

// ---------- §4.10 Ambiguous outcomes freeze for reconciliation ----------
test('10. send succeeded but markSynced failed -> next poll reconciles by scan, never resends', async () => {
  const canary = makeChannel(CANARY_CHANNEL);
  let discordInfoAttempts = 0;
  const bot = loadBot({
    channels: { [CANARY_CHANNEL]: canary },
    env: CANARY_ENV,
    apiHandler: body => {
      if (body.action === 'task' && body.requestId === CANARY_TASK) return makeTask(CANARY_TASK); // messageId stays empty (finalize failed)
      if (body.action === 'claimSync') return { success: true, claimed: true };
      if (body.action === 'discordInfo') { discordInfoAttempts += 1; throw new Error('ECONNRESET'); }
    }
  });
  await bot.canaryPoll(); // send ok, finalize throws
  await bot.canaryPoll(); // scan finds the sent message -> finalize retried (fails) -> no resend
  await bot.canaryPoll();
  assert.equal(canary.sent, 1, 'exactly one embed despite repeated cycles');
  assert.equal(bot.axiosCalls.filter(c => c.action === 'claimSync').length, 1, 'claim only once');
  assert.ok(discordInfoAttempts >= 2, 'finalize retried idempotently');
  assert.ok(getLogs(bot).some(m => m.includes('CANARY_SYNC_ERROR')));
});

test('10b. claim succeeded then send threw -> POSTING frozen, never resent on later cycles (review finding #3)', async () => {
  const canary = makeChannel(CANARY_CHANNEL);
  let claimCalls = 0;
  const bot = loadBot({
    channels: { [CANARY_CHANNEL]: canary },
    env: CANARY_ENV,
    apiHandler: body => {
      // Server-side truth: after a successful claimSync the row is durably POSTING, so later
      // unsynced responses carry syncStatus:'POSTING' with no messageId (finalize never ran).
      if (body.action === 'task' && body.requestId === CANARY_TASK) return makeTask(CANARY_TASK, { syncStatus: claimCalls > 0 ? 'POSTING' : '' });
      if (body.action === 'claimSync') { claimCalls += 1; return { success: true, claimed: true }; }
    }
  });
  const brokenSend = async () => { throw new Error('send rejected by test'); }; // send throws after a successful claim
  canary.send = brokenSend;
  await bot.canaryPoll(); // claim ok, send throws -> CANARY_SYNC_ERROR, POSTING remains
  canary.send = async payload => { canary.sent += 1; return makeMessage(`sent-x-${canary.sent}`, CANARY_TASK, canary); }; // send works again...
  await bot.canaryPoll(); // ...but the POSTING fence must hold: reconcile-only, no claim, no send
  await bot.canaryPoll();
  assert.equal(claimCalls, 1, 'claim must never be re-issued after a POSTING-fenced failure');
  assert.equal(canary.sent, 0, 'frozen POSTING must not auto-repost');
  assert.ok(getLogs(bot).some(m => m.includes('CANARY_SYNC_ERROR')));
  assert.ok(getLogs(bot).some(m => m.includes('CANARY_RECONCILE_MANUALLY')));
});

// ---------- §4.11 No startup deletion ----------
test('11. startup and all cycles never delete Discord messages', async () => {
  const canary = makeChannel(CANARY_CHANNEL);
  const newCh = makeChannel('new-channel');
  const bot = loadBot({
    channels: { [CANARY_CHANNEL]: canary, 'new-channel': newCh },
    env: CANARY_ENV,
    apiHandler: body => {
      if (body.action === 'task' && body.requestId === CANARY_TASK) return makeTask(CANARY_TASK);
      if (body.action === 'claimSync') return { success: true, claimed: true };
      if (body.action === 'discordInfo') return { success: true };
    }
  });
  await bot.handlers.clientReady();
  await bot.canaryPoll();
  assert.equal(canary.deletes, 0);
  assert.equal(newCh.deletes, 0);
  assert.equal(/\.messages\.delete\(|bulkDelete\(/.test(BOT_SOURCE), false, 'no deletion API usage anywhere in bot.js');
});

test('11b. canary startup logs the gate and starts only the canary loop', async () => {
  const bot = loadBot({
    env: CANARY_ENV,
    apiHandler: body => { if (body.action === 'task' && body.requestId === CANARY_TASK) return makeTask(CANARY_TASK, { syncStatus: 'SYNCED', messageId: 'sent-1' }); }
  });
  await bot.handlers.clientReady();
  await new Promise(r => setImmediate(r)); // let the first canary cycle finish scheduling the loop timer
  assert.ok(getLogs(bot).some(m => m.includes('CANARY_GATE_ACTIVE')));
  assert.equal(bot.timers.filter(ms => ms === 15000).length, 1);
  assert.ok(getLogs(bot).every(m => !m.includes('duplicate audit')));
  assert.ok(getLogs(bot).every(m => !m.includes('CANARY_CONFIG_INVALID')));
});

// ---------- Review-driven hardening ----------
test('R1. CANARY + invalid config + guard=false -> HALT (no full-sync boot, review finding #1)', async () => {
  const newCh = makeChannel('new-channel');
  const bot = loadBot({
    channels: { 'new-channel': newCh },
    env: { DISCORD_RUNTIME_MODE: 'CANARY', DISCORD_CANARY_TASK_ID: 'BAD', DISCORD_DIAGNOSTIC_READ_ONLY: 'false' },
    apiHandler: body => {
      if (body.action === 'unsynced') return [makeTask(OTHER_TASK_1), makeTask(OTHER_TASK_2)];
      if (body.action === 'claimSync') return { success: true, claimed: true };
      if (body.action === 'discordInfo') return { success: true };
    }
  });
  await bot.handlers.clientReady();
  await new Promise(r => setImmediate(r));
  assert.ok(getLogs(bot).some(m => m.includes('CANARY_CONFIG_INVALID')));
  assert.ok(getLogs(bot).some(m => m.includes('CANARY_CONFIG_HALT')));
  assert.equal(bot.timers.filter(ms => ms === 15000).length, 0, 'no polling loop may start');
  assert.equal(bot.axiosCalls.length, 0, 'no API calls at all');
  assert.equal(newCh.sent, 0, 'no sends to any channel');
});

test('R2. interactions and chat commands are blocked in canary mode (review finding #4)', async () => {
  const bot = loadBot({ env: CANARY_ENV });
  const calls = { deferReply: 0, editReply: 0, reply: 0, roleFetch: 0 };
  await bot.handlers.interactionCreate({
    customId: `assign_DESIGNER`,
    user: { id: 'user-1' },
    message: { embeds: [{ fields: [{ name: 'Request ID', value: CANARY_TASK }] }], edit: async () => {} },
    isButton: () => true,
    inGuild: () => true,
    guild: { members: { fetch: async () => { calls.roleFetch += 1; return { roles: { cache: new Map() } }; } } },
    deferReply: async () => { calls.deferReply += 1; },
    editReply: async () => { calls.editReply += 1; },
    reply: async () => { calls.reply += 1; },
    deferred: false,
    replied: false
  });
  await bot.handlers.messageCreate({
    author: { bot: false },
    content: `!notify ${CANARY_TASK}`,
    member: { roles: { cache: { has: () => true } } },
    reply: async () => { calls.reply += 1; }
  });
  assert.deepEqual(calls, { deferReply: 0, editReply: 0, reply: 0, roleFetch: 0 });
  assert.equal(bot.axiosCalls.length, 0);
});

test('R3. messageId persisted but unfetchable -> freeze via messageId term, no resend, no claim', async () => {
  const canary = makeChannel(CANARY_CHANNEL);
  const bot = loadBot({
    channels: { [CANARY_CHANNEL]: canary },
    env: CANARY_ENV,
    apiHandler: body => {
      if (body.action === 'task' && body.requestId === CANARY_TASK) return makeTask(CANARY_TASK, { syncStatus: 'POSTING', messageId: '9999999999999' });
      if (body.action === 'claimSync') return { success: true, claimed: true };
    }
  });
  await bot.canaryPoll(); // scan empty; fetch('9999...') throws (unknown message); task.messageId truthy -> reconcile freeze
  await bot.canaryPoll();
  assert.equal(canary.sent, 0);
  assert.equal(bot.axiosCalls.filter(c => c.action === 'claimSync').length, 0);
  assert.ok(getLogs(bot).some(m => m.includes('CANARY_RECONCILE_MANUALLY')));
});

// ---------- static source guards ----------
test('source: no message deletion, no bulk delete, guard set unchanged, canary scope enforced', () => {
  assert.equal(/\.messages\.delete\(|bulkDelete\(/.test(BOT_SOURCE), false);
  assert.match(BOT_SOURCE, /DIAGNOSTIC_WRITE_ACTIONS = new Set\(\['assign','status','claimSync','discordInfo'\]\)/);
  assert.match(BOT_SOURCE, /runtimeMode === 'CANARY'[\s\S]{0,120}claimSync' \|\| action === 'discordInfo'/);
  assert.match(BOT_SOURCE, /guard_must_remain_enabled/);
  assert.match(BOT_SOURCE, /CANARY_CONFIG_HALT/);
  assert.match(BOT_SOURCE, /DISCORD_CANARY_TASK_ID/);
  assert.match(BOT_SOURCE, /DISCORD_CANARY_CHANNEL_ID/);
  assert.match(BOT_SOURCE, /if \(runtimeMode !== 'CANARY'\) return;/);
});
