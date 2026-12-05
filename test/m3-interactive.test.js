'use strict';

// M3 bot patch — VM verification: scoped INTERACTIVE mode, actor claims, suggestion button,
// and byte-level preservation of M2 NOTIFY behaviour.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const BOT_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
const NEW_CHANNEL = '1511385282346487883';
const TASK = 'TASK-261205181509-D8E9948C';
const FLOOR = '1796464800000';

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

function makeChannel(id) {
  const channel = { id, sent: 0, sentPayloads: [], deletes: 0 };
  const stored = [];
  channel.messages = {
    async fetch(arg) {
      if (typeof arg === 'string') { const m = stored.find(x => x.id === arg); if (!m) throw new Error('Unknown message'); return m; }
      const page = stored.slice(0, arg.limit || 50);
      const c = new Map(page.map(m => [m.id, m])); c.last = () => page[page.length - 1]; return c;
    },
    async bulkDelete() { channel.deletes += 1; throw new Error('Unexpected delete'); }
  };
  channel.send = async payload => {
    channel.sent += 1; channel.sentPayloads.push(payload);
    const rid = payload.embeds[0].data.fields.find(f => f.name === 'Request ID').value;
    const msg = { id: `sent-${channel.sent}`, url: `https://discord.test/${channel.sent}`, channel, embeds: payload.embeds };
    stored.unshift(msg); return msg;
  };
  channel._stored = stored;
  return channel;
}

const BASE_ENV = {
  DISCORD_TOKEN: 't', GOOGLE_SCRIPT_URL: 'https://x.test/exec', GOOGLE_SCRIPT_TOKEN: 'x'.repeat(32),
  MANAGER_ROLE_ID: 'manager', CHANNEL_TASK_NEW: NEW_CHANNEL, CHANNEL_REVIEW: 'r', CHANNEL_DONE: 'd'
};

function makeTask(requestId, extra = {}) {
  return { requestId, sender: 's', team: 't', brand: 'b', category: 'c', deadline: 'd', priority: 'p', format: 'f', quantity: 1, brief: 'x', fileRef: '', designer: '', status: 'New', round: '1', syncStatus: '', messageId: '', ...extra };
}

function loadBot({ channels = {}, env = {}, apiHandler } = {}) {
  const handlers = {}, logs = [], axiosCalls = [], timers = [];
  const client = {
    user: { id: 'bot-user', tag: 'bot#1' },
    channels: { fetch: async id => channels[id] || null },
    on: (e, h) => { handlers[e] = h; }, once: (e, h) => { handlers[e] = h; },
    rest: { on: () => {} }, login: async () => {}, isReady: () => true
  };
  const sandbox = {
    require(n) {
      if (n === 'dotenv') return { config() {} };
      if (n === 'axios') return { post: async (_u, body) => { axiosCalls.push(body); return { data: apiHandler ? await apiHandler(body) : { success: true } }; } };
      if (n === 'express') return () => ({ get() {}, listen() {} });
      if (n === 'discord.js') return {
        Client: function () { return client; },
        GatewayIntentBits: { Guilds: 1, GuildMessages: 2, MessageContent: 4 },
        ActionRowBuilder: ChainBuilder, ButtonBuilder: ChainBuilder,
        ButtonStyle: { Primary: 1, Success: 2, Secondary: 3, Danger: 4 }, EmbedBuilder: ChainBuilder
      };
      throw new Error('Unexpected module: ' + n);
    },
    process: { env: { ...BASE_ENV, ...env }, exitCode: 0 },
    console: { log: (...a) => logs.push(['log', ...a]), warn: (...a) => logs.push(['warn', ...a]), error: (...a) => logs.push(['error', ...a]) },
    setTimeout(fn, ms) { timers.push(ms); return timers.length; }, clearTimeout() {}
  };
  vm.createContext(sandbox);
  vm.runInContext(BOT_SOURCE, sandbox, { filename: 'bot.js' });
  return {
    notifyPoll: sandbox.notifyPoll, startPolling: sandbox.startPolling, handlers,
    logs: () => logs.map(l => l.slice(1).map(x => (typeof x === 'object' ? JSON.stringify(x) : String(x))).join(' ')),
    axiosCalls, timers
  };
}

function fakeInteraction(customId, opts = {}) {
  const rec = { deferReply: 0, editReply: [], reply: [], messageEdit: 0, roleFetch: 0 };
  return {
    rec,
    interaction: {
      customId,
      user: { id: opts.userId || '111111111111111111' },
      message: { embeds: [{ fields: [{ name: 'Request ID', value: opts.reqId || TASK }] }], edit: async () => { rec.messageEdit += 1; } },
      isButton: () => true,
      inGuild: () => true,
      guild: { members: { fetch: async () => { rec.roleFetch += 1; return { roles: { cache: { has: id => Boolean(opts.manager) && id === 'manager' } } }; } } },
      deferReply: async () => { rec.deferReply += 1; },
      editReply: async t => { rec.editReply.push(String(t)); },
      reply: async t => { rec.reply.push(String(t)); },
      deferred: false, replied: false
    }
  };
}

// ---------- mode gating ----------
test('M3 mode: OBSERVER/NOTIFY keep interactions blocked; INTERACTIVE unlocks them', async () => {
  for (const env of [{}, { DISCORD_RUNTIME_MODE: 'NOTIFY', DISCORD_NOTIFY_INITIAL_SINCE: FLOOR }]) {
    const ch = makeChannel(NEW_CHANNEL);
    const bot = loadBot({ channels: { [NEW_CHANNEL]: ch }, env });
    const { interaction, rec } = fakeInteraction(`assign_NANCY`);
    await bot.handlers.interactionCreate(interaction);
    assert.equal(rec.deferReply, 0);
    assert.equal(bot.axiosCalls.length, 0);
  }
});

test('M3 mode: INTERACTIVE requires the guard enabled (no unrestricted path)', async () => {
  const bot = loadBot({ env: { DISCORD_RUNTIME_MODE: 'INTERACTIVE', DISCORD_DIAGNOSTIC_READ_ONLY: 'false' } });
  assert.ok(bot.logs().some(m => m.includes('M3_CONFIG_INVALID') && m.includes('guard_must_remain_enabled')));
  const { interaction, rec } = fakeInteraction('assign_NANCY');
  await bot.handlers.interactionCreate(interaction);
  assert.equal(rec.deferReply, 0);
});

test('M3 mode: INTERACTIVE startup logs the gate and starts the notification loop', async () => {
  const ch = makeChannel(NEW_CHANNEL);
  const bot = loadBot({
    channels: { [NEW_CHANNEL]: ch },
    env: { DISCORD_RUNTIME_MODE: 'INTERACTIVE', DISCORD_NOTIFY_INITIAL_SINCE: FLOOR },
    apiHandler: () => []
  });
  await bot.handlers.clientReady();
  await new Promise(r => setImmediate(r));
  assert.ok(bot.logs().some(m => m.includes('M3_GATE_ACTIVE')));
  assert.equal(bot.timers.filter(ms => ms === 15000).length, 1);
  assert.ok(bot.logs().some(m => m.includes('M2_WATERMARK_BOOTSTRAP') && m.includes('env-initial-since')));
});

// ---------- actor claims ----------
test('M3 actor: assign carries the manager claim', async () => {
  const bot = loadBot({
    env: { DISCORD_RUNTIME_MODE: 'INTERACTIVE', DISCORD_NOTIFY_INITIAL_SINCE: FLOOR },
    apiHandler: b => {
      if (b.action === 'assign') return { success: true, changed: true, designer: 'NANCY', status: 'Assigned' };
      if (b.action === 'task') return makeTask(TASK, { designer: 'NANCY', status: 'Assigned' });
      if (b.action === 'designers') return [{ name: 'NANCY', discordUserId: '111111111111111111', channelId: NEW_CHANNEL }];
    }
  });
  const { interaction, rec } = fakeInteraction('assign_NANCY', { manager: true });
  await bot.handlers.interactionCreate(interaction);
  const call = bot.axiosCalls.find(c => c.action === 'assign');
  assert.equal(call.actorDiscordId, '111111111111111111');
  assert.equal(call.actorIsManager, true);
  assert.equal(rec.editReply.length, 1);
});

test('M3 actor: non-manager assign is refused in the bot AND never calls the API', async () => {
  const bot = loadBot({ env: { DISCORD_RUNTIME_MODE: 'INTERACTIVE', DISCORD_NOTIFY_INITIAL_SINCE: FLOOR }, apiHandler: () => ({}) });
  const { interaction, rec } = fakeInteraction('assign_NANCY', { manager: false });
  await bot.handlers.interactionCreate(interaction);
  assert.equal(bot.axiosCalls.filter(c => c.action === 'assign').length, 0);
  assert.match(rec.editReply[0], /Chỉ Manager/);
});

test('M3 actor: status carries the designer claim and manager=false', async () => {
  const bot = loadBot({
    env: { DISCORD_RUNTIME_MODE: 'INTERACTIVE', DISCORD_NOTIFY_INITIAL_SINCE: FLOOR },
    apiHandler: b => {
      if (b.action === 'task') return makeTask(TASK, { designer: 'NANCY', status: 'Assigned' });
      if (b.action === 'designers') return [{ name: 'NANCY', discordUserId: '111111111111111111', channelId: NEW_CHANNEL }];
      if (b.action === 'status') return { success: true, changed: true, status: 'Doing' };
    }
  });
  const { interaction } = fakeInteraction(`status:doing:${TASK}`, { userId: '111111111111111111', manager: false });
  await bot.handlers.interactionCreate(interaction);
  const call = bot.axiosCalls.find(c => c.action === 'status');
  assert.equal(call.status, 'Doing');
  assert.equal(call.actorDiscordId, '111111111111111111');
  assert.equal(call.actorIsManager, false);
});

test('M3 Check A: emitter failure warning surfaces in the user reply — never silent success', async () => {
  const bot = loadBot({
    env: { DISCORD_RUNTIME_MODE: 'INTERACTIVE', DISCORD_NOTIFY_INITIAL_SINCE: FLOOR },
    apiHandler: b => {
      if (b.action === 'task') return makeTask(TASK, { designer: 'NANCY', status: 'Assigned' });
      if (b.action === 'designers') return [{ name: 'NANCY', discordUserId: '111111111111111111', channelId: NEW_CHANNEL }];
      if (b.action === 'status') return { success: true, changed: true, status: 'Doing', warning: 'EFFORT_TRANSITION_FAILED' };
    }
  });
  const { interaction, rec } = fakeInteraction(`status:doing:${TASK}`, { userId: '111111111111111111', manager: false });
  await bot.handlers.interactionCreate(interaction);
  assert.match(rec.editReply[0], /Doing/);
  assert.match(rec.editReply[0], /⚠️/);
  assert.match(rec.editReply[0], /EFFORT_TRANSITION_FAILED/);
});

// ---------- suggestion ----------
test('M3 suggest: button renders candidates ephemerally and never assigns', async () => {
  const bot = loadBot({
    env: { DISCORD_RUNTIME_MODE: 'INTERACTIVE', DISCORD_NOTIFY_INITIAL_SINCE: FLOOR },
    apiHandler: b => {
      if (b.action === 'suggest') return { success: true, status: 'CANDIDATES_FOUND', candidates: [{ designer: 'BEO', projectedUtilizationPct: 71.5, deadlineFeasible: true }], rejected: [{ designer: 'NANCY', reason: 'LANE_HELD_MULTIPLE_DOING' }] };
    }
  });
  const { interaction, rec } = fakeInteraction(`suggest:${TASK}`);
  await bot.handlers.interactionCreate(interaction);
  assert.equal(bot.axiosCalls.filter(c => c.action === 'assign').length, 0, 'suggestion must never assign');
  assert.equal(bot.axiosCalls.filter(c => c.action === 'suggest').length, 1);
  assert.match(rec.editReply[0], /BEO/);
  assert.match(rec.editReply[0], /71\.5%/);
  assert.match(rec.editReply[0], /chỉ đọc/);
});

test('M3 suggest: no candidates is reported honestly', async () => {
  const bot = loadBot({
    env: { DISCORD_RUNTIME_MODE: 'INTERACTIVE', DISCORD_NOTIFY_INITIAL_SINCE: FLOOR },
    apiHandler: b => (b.action === 'suggest' ? { success: true, status: 'NOT_ELIGIBLE_STATE', reason: 'task DOING', candidates: [] } : {})
  });
  const { interaction, rec } = fakeInteraction(`suggest:${TASK}`);
  await bot.handlers.interactionCreate(interaction);
  assert.match(rec.editReply[0], /Không có ứng viên/);
});

// ---------- M2 preservation ----------
test('M3 preserves M2: NOTIFY embed has NO components (byte-identical behaviour)', async () => {
  const ch = makeChannel(NEW_CHANNEL);
  const bot = loadBot({
    channels: { [NEW_CHANNEL]: ch },
    env: { DISCORD_RUNTIME_MODE: 'NOTIFY', DISCORD_NOTIFY_INITIAL_SINCE: FLOOR },
    apiHandler: b => {
      if (b.action === 'newTasks') return [makeTask(TASK)];
      if (b.action === 'claimSync') return { success: true, claimed: true };
      if (b.action === 'discordInfo') return { success: true, changed: true };
    }
  });
  await bot.notifyPoll();
  assert.equal(ch.sent, 1);
  assert.equal(ch.sentPayloads[0].components, undefined, 'NOTIFY must not attach buttons');
});

test('M3 preserves M2: INTERACTIVE embed carries assign buttons + one suggestion button', async () => {
  const ch = makeChannel(NEW_CHANNEL);
  const bot = loadBot({
    channels: { [NEW_CHANNEL]: ch },
    env: { DISCORD_RUNTIME_MODE: 'INTERACTIVE', DISCORD_NOTIFY_INITIAL_SINCE: FLOOR },
    apiHandler: b => {
      if (b.action === 'newTasks') return [makeTask(TASK)];
      if (b.action === 'claimSync') return { success: true, claimed: true };
      if (b.action === 'discordInfo') return { success: true, changed: true };
      if (b.action === 'designers') return [{ name: 'NANCY', discordUserId: '111111111111111111', channelId: NEW_CHANNEL }];
    }
  });
  await bot.notifyPoll();
  const comps = ch.sentPayloads[0].components;
  assert.ok(Array.isArray(comps) && comps.length === 2, 'one assign row + one suggest row');
  const ids = comps.flatMap(r => (r.data.components || []).map(c => c.data.customId));
  assert.ok(ids.includes('assign_NANCY'));
  assert.ok(ids.includes(`suggest:${TASK}`));
});

test('M3 preserves M2: watermark dedup + backlog floor unchanged in INTERACTIVE', async () => {
  const ch = makeChannel(NEW_CHANNEL);
  let calls = 0;
  const bot = loadBot({
    channels: { [NEW_CHANNEL]: ch },
    env: { DISCORD_RUNTIME_MODE: 'INTERACTIVE', DISCORD_NOTIFY_INITIAL_SINCE: FLOOR },
    apiHandler: b => {
      if (b.action === 'newTasks') { calls += 1; return [makeTask(TASK)]; }
      if (b.action === 'claimSync') return { success: true, claimed: true };
      if (b.action === 'discordInfo') return { success: true, changed: true };
      if (b.action === 'designers') return [{ name: 'NANCY', discordUserId: '111111111111111111', channelId: NEW_CHANNEL }];
    }
  });
  await bot.notifyPoll();
  await bot.notifyPoll();
  await bot.notifyPoll();
  assert.equal(ch.sent, 1, 'no duplicate embed across cycles');
  const lastSince = bot.axiosCalls.filter(c => c.action === 'newTasks').slice(-1)[0].since;
  assert.ok(lastSince >= Number(FLOOR));
});

test('M3 preserves M2: no message deletion anywhere', async () => {
  assert.equal(/\.messages\.delete\(|bulkDelete\(/.test(BOT_SOURCE), false);
});
