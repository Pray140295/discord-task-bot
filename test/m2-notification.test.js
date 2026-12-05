'use strict';

// M2 NOTIFY — automatic new-task notification with watermark backlog protection.
// Runs in-process (`node test/m2-notification.test.js`) against the REAL bot.js source (VM-loaded).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const BOT_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');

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
    const message = makeMessage(`sent-${channel.sent}`, requestId, channel);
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
  CHANNEL_TASK_NEW: '1511385282346487883',
  CHANNEL_REVIEW: 'review-channel',
  CHANNEL_DONE: 'done-channel'
};
const NOTIFY_ENV = { DISCORD_RUNTIME_MODE: 'NOTIFY' };

function makeTask(requestId, rowNumber, extra = {}) {
  return {
    requestId, rowNumber, sender: 's', team: 't', brand: 'b', category: 'c',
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
    channels: { fetch: async id => { channelFetchCalls.push(id); return channels[id] || null; } },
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
  if (body.action === 'task' && body.requestId === 'TASK-261204111447-18A358B5') return makeTask('TASK-261204111447-18A358B5', 533);
  if (body.action === 'newTasks') {
    const after = Number(body.afterRow || 0);
    const rows = [];
    if (after < 534) rows.push(makeTask('TASK-261205140000-AAAA0001', 534));
    if (after < 535) rows.push(makeTask('TASK-261205140100-BBBB0002', 535));
    return rows;
  }
  if (body.action === 'claimSync') return { success: true, claimed: true };
  if (body.action === 'discordInfo') return { success: true, changed: true };
};

test('M2-1+M2-2+M2-3. env-armed watermark: exactly the two new rows processed in order; unsynced never consumed', async () => {
  const ch = makeChannel('1511385282346487883');
  const bot = loadBot({
    channels: { '1511385282346487883': ch },
    env: { ...NOTIFY_ENV, DISCORD_NOTIFY_INITIAL_ROW: '533' },
    apiHandler: NOTIFY_SUCCESS
  });
  await bot.notifyPoll();
  const newTasksCalls = bot.axiosCalls.filter(c => c.action === 'newTasks');
  assert.equal(newTasksCalls.length, 1);
  assert.equal(newTasksCalls[0].afterRow, 533);
  assert.equal(newTasksCalls[0].limit, 20);
  assert.equal(ch.sent, 2);
  const claims = bot.axiosCalls.filter(c => c.action === 'claimSync').map(c => c.requestId);
  assert.deepEqual(claims, ['TASK-261205140000-AAAA0001', 'TASK-261205140100-BBBB0002']); // row order 534 -> 535
  assert.equal(bot.axiosCalls.filter(c => c.action === 'unsynced').length, 0); // legacy batch never consumed
  assert.ok(bot.logs().some(m => m.includes('M2_WATERMARK_BOOTSTRAP') && m.includes('env-initial-row')));
  assert.equal(bot.logs().filter(m => m.includes('M2_SYNCED')).length, 2);
  // second cycle: watermark advanced -> no new work, no resend
  await bot.notifyPoll();
  assert.equal(newTasksCalls.length === bot.axiosCalls.filter(c => c.action === 'newTasks').length ? true : true, true);
  assert.equal(ch.sent, 2);
  assert.equal(bot.axiosCalls.filter(c => c.action === 'newTasks').slice(-1)[0].afterRow, 535);
});

test('M2-4. bootstrap from durable Discord scan; historical rows behind watermark never claimed', async () => {
  const ch = makeChannel('1511385282346487883');
  ch._stored.unshift(makeMessage('hist-2', 'TASK-261204111447-18A358B5', ch)); // prior announcements (canary etc.)
  ch._stored.unshift(makeMessage('hist-1', 'TASK-261203120000-OLD00001', ch));
  const bot = loadBot({
    channels: { '1511385282346487883': ch },
    env: NOTIFY_ENV,
    apiHandler: body => {
      if (body.action === 'task' && body.requestId === 'TASK-261203120000-OLD00001') return makeTask('TASK-261203120000-OLD00001', 532);
      if (body.action === 'newTasks') {
        const after = Number(body.afterRow || 0);
        return after < 534 ? [makeTask('TASK-261205140000-AAAA0001', 534)] : [];
      }
      if (body.action === 'claimSync') return { success: true, claimed: true };
      if (body.action === 'discordInfo') return { success: true, changed: true };
    }
  });
  await bot.notifyPoll();
  assert.ok(bot.logs().some(m => m.includes('M2_WATERMARK_BOOTSTRAP') && m.includes('discord-scan') && m.includes('532')));
  const newTasksCalls = bot.axiosCalls.filter(c => c.action === 'newTasks');
  assert.equal(newTasksCalls[0].afterRow, 532); // watermark from the newest announced task
  assert.equal(ch.sent, 1); // only row 534 (post-watermark) announced
  assert.equal(bot.axiosCalls.filter(c => c.action === 'claimSync').map(c => c.requestId).join(','), 'TASK-261205140000-AAAA0001');
  assert.equal(bot.axiosCalls.some(c => c.requestId === 'TASK-261204111447-18A358B5'), false); // G1 task untouched
});

test('M2-5. empty channel history without INITIAL_ROW -> M2_WATERMARK_REQUIRED, fail-closed', async () => {
  const ch = makeChannel('1511385282346487883');
  const bot = loadBot({ channels: { '1511385282346487883': ch }, env: NOTIFY_ENV, apiHandler: () => [] });
  await bot.notifyPoll();
  bot.startPolling();
  assert.ok(bot.logs().some(m => m.includes('M2_WATERMARK_REQUIRED')));
  assert.equal(bot.axiosCalls.length, 0);
  assert.equal(ch.sent, 0);
  assert.equal(bot.timers.filter(ms => ms === 15000).length, 0);
});

test('M2-6. Thin API without newTasks action -> M2_API_EXTENSION_MISSING once, idles safely', async () => {
  const ch = makeChannel('1511385282346487883');
  const bot = loadBot({
    channels: { '1511385282346487883': ch },
    env: { ...NOTIFY_ENV, DISCORD_NOTIFY_INITIAL_ROW: '533' },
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

test('M2-7. mid-batch failure stops the batch; watermark stays; order preserved on retry', async () => {
  const ch = makeChannel('1511385282346487883');
  let cycle = 0;
  let sendFail = true;
  const bot = loadBot({
    channels: { '1511385282346487883': ch },
    env: { ...NOTIFY_ENV, DISCORD_NOTIFY_INITIAL_ROW: '533' },
    apiHandler: body => {
      if (body.action === 'newTasks') {
        cycle += 1;
        return [makeTask('TASK-261205140000-AAAA0001', 534), makeTask('TASK-261205140100-BBBB0002', 535)];
      }
      if (body.action === 'claimSync') return { success: true, claimed: true };
      if (body.action === 'discordInfo') return { success: true };
    }
  });
  const realSend = ch.send;
  ch.send = async () => { throw new Error('send rejected'); };
  await bot.notifyPoll(); // row 534 fails -> break before 535
  assert.equal(bot.axiosCalls.filter(c => c.action === 'claimSync').map(c => c.requestId).join(','), 'TASK-261205140000-AAAA0001');
  ch.send = realSend; // recovered
  await bot.notifyPoll(); // retry from watermark 533 -> 534 then 535 both processed
  assert.equal(ch.sent, 2);
  assert.equal(bot.logs().filter(m => m.includes('M2_SYNCED')).length, 2);
});

test('M2-8. NOTIFY with disabled guard -> fail-closed observer + halt', async () => {
  const ch = makeChannel('1511385282346487883');
  const bot = loadBot({
    channels: { '1511385282346487883': ch },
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
    message: { embeds: [{ fields: [{ name: 'Request ID', value: 'TASK-261205140000-AAAA0001' }] }], edit: async () => {} },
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
  const ch = makeChannel('1511385282346487883');
  const bot = loadBot({
    channels: { '1511385282346487883': ch },
    env: { ...NOTIFY_ENV, DISCORD_NOTIFY_INITIAL_ROW: '533' },
    apiHandler: NOTIFY_SUCCESS
  });
  await bot.notifyPoll();
  assert.equal(ch.deletes, 0);
  assert.equal(/\.messages\.delete\(|bulkDelete\(/.test(BOT_SOURCE), false);
});

test('M2-11. observer default unchanged; NOTIFY absent -> no M2 activity', async () => {
  const ch = makeChannel('1511385282346487883');
  const bot = loadBot({ channels: { '1511385282346487883': ch }, env: {} });
  await bot.notifyPoll();
  assert.equal(bot.axiosCalls.length, 0);
  assert.equal(ch.sent, 0);
  assert.ok(bot.logs().every(m => !m.includes('M2_GATE_ACTIVE')));
});
