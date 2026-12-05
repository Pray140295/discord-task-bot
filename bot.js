/**
 * THISKYHALL Discord Bot v3.0 (discord.js v14)
 * Requires: npm install discord.js axios express dotenv
 * Required environment: DISCORD_TOKEN, GOOGLE_SCRIPT_URL, GOOGLE_SCRIPT_TOKEN,
 * MANAGER_ROLE_ID, CHANNEL_TASK_NEW, CHANNEL_REVIEW, CHANNEL_DONE.
 * SETTINGS column E = designer channel ID; column C = designer Discord user ID.
 */
require('dotenv').config();
const { Client, GatewayIntentBits, ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } = require('discord.js');
const express = require('express');
const axios = require('axios');

const ENV_KEYS = ['DISCORD_TOKEN','GOOGLE_SCRIPT_URL','GOOGLE_SCRIPT_TOKEN','MANAGER_ROLE_ID','CHANNEL_TASK_NEW','CHANNEL_REVIEW','CHANNEL_DONE'];
const missing = ENV_KEYS.filter(k => !process.env[k]);
if (missing.length) throw new Error(`Missing .env variables: ${missing.join(', ')}`);
if (process.env.GOOGLE_SCRIPT_TOKEN.length < 32) throw new Error('GOOGLE_SCRIPT_TOKEN must contain at least 32 characters');

const cfg = {
  url: process.env.GOOGLE_SCRIPT_URL, token: process.env.GOOGLE_SCRIPT_TOKEN,
  managerRoleId: process.env.MANAGER_ROLE_ID,
  newChannel: process.env.CHANNEL_TASK_NEW,
  reviewChannel: process.env.CHANNEL_REVIEW,
  doneChannel: process.env.CHANNEL_DONE
};
// DIAG-06E RECOVERY-07A - read-only guard. Fail closed: absent, empty, unrecognized => guard ON.
// Only an explicit DISCORD_DIAGNOSTIC_READ_ONLY=false may lift it.
// Task-send settings (DISCORD_SYNC_SEND_ENABLED / DISCORD_SYNC_ALLOWLIST) never affect this flag.
const DIAGNOSTIC_WRITE_ACTIONS = new Set(['assign','status','claimSync','discordInfo']);
const diagnosticReadOnly = (() => {
  const value = process.env.DISCORD_DIAGNOSTIC_READ_ONLY;
  if (value === undefined || value === null || String(value).trim() === '') return true;
  return String(value).trim().toLowerCase() !== 'false';
})();
console.log('DISCORD_DIAGNOSTIC_READ_ONLY', { enabled: diagnosticReadOnly });
// G1 CANARY GATE (canary/g1-task-gate, based on 105473c) — bounded one-task canary notification.
// Fail-closed contract:
//  - DISCORD_RUNTIME_MODE absent/empty/unknown -> OBSERVER (guard unchanged, zero behavior delta vs 105473c).
//  - CANARY requires DISCORD_CANARY_TASK_ID (canonical TASK-<12 digits>-<8 hex>) and
//    DISCORD_CANARY_CHANNEL_ID (Discord snowflake, 15-22 digits). Anything invalid -> OBSERVER + CANARY_CONFIG_INVALID.
//  - The guard DISCORD_DIAGNOSTIC_READ_ONLY must remain enabled (never set to false) to arm the canary;
//    canary lifts the guard ONLY for claimSync/discordInfo on the exact canary Task ID.
//  - Canary scope: one task, one approved destination channel, notification embed only (no buttons).
//    No duplicate cleanup, no message deletion, no designer notification, no status/assign
//    interactions, no non-canary claims or SYNC_STATUS changes. Unrestricted mode (guard=false)
//    pre-exists in this codebase and remains accessible only by explicitly disabling the guard.
const canaryConfig = (() => {
  const mode = String(process.env.DISCORD_RUNTIME_MODE || '').trim().toUpperCase();
  if (!mode || mode === 'OBSERVER') return { mode: 'OBSERVER' };
  if (mode === 'INTERACTIVE') {
    // M3: automatic notification (same watermark pipeline as NOTIFY) PLUS interactive buttons.
    // The diagnostic guard must stay enabled: no unrestricted guard=false runtime is reachable.
    if (!/^\d{15,22}$/.test(String(cfg.newChannel || '').trim())) { console.error('M3_CONFIG_INVALID', { reason: 'invalid_notification_channel' }); return { mode: 'OBSERVER', requestedInvalid: true }; }
    if (!diagnosticReadOnly) { console.error('M3_CONFIG_INVALID', { reason: 'guard_must_remain_enabled' }); return { mode: 'OBSERVER', requestedInvalid: true }; }
    const rawSince = String(process.env.DISCORD_NOTIFY_INITIAL_SINCE || '').trim();
    let since = null;
    if (/^TASK-[0-9]{12}-[0-9A-Fa-f]{8}$/.test(rawSince)) since = parseTaskCreatedMs(rawSince);
    else if (/^\d{13}$/.test(rawSince)) since = parseInt(rawSince, 10);
    return { mode: 'INTERACTIVE', initialSince: since };
  }
  if (mode === 'NOTIFY') {
    // M2: automatic notification for post-watermark tasks ONLY. Watermark = creation timestamp
    // parsed from the immutable Request ID (TASK-<yyMMddHHmmss>-<hex>, ICT clock) — immune to
    // master row deletion/insertion/reordering. Backlog protection: tasks at/before the watermark
    // are never discovered; legacy unsynced batch is never consumed.
    if (!/^\d{15,22}$/.test(String(cfg.newChannel || '').trim())) { console.error('M2_CONFIG_INVALID', { reason: 'invalid_notification_channel' }); return { mode: 'OBSERVER', requestedInvalid: true }; }
    if (!diagnosticReadOnly) { console.error('M2_CONFIG_INVALID', { reason: 'guard_must_remain_enabled' }); return { mode: 'OBSERVER', requestedInvalid: true }; }
    const initialRaw = String(process.env.DISCORD_NOTIFY_INITIAL_SINCE || '').trim();
    let initialSince = null;
    if (/^TASK-[0-9]{12}-[0-9A-Fa-f]{8}$/.test(initialRaw)) initialSince = parseTaskCreatedMs(initialRaw);
    else if (/^\d{13}$/.test(initialRaw)) initialSince = parseInt(initialRaw, 10);
    return { mode: 'NOTIFY', initialSince };
  }
  if (mode !== 'CANARY') { console.error('CANARY_CONFIG_INVALID', { reason: 'unknown_runtime_mode', mode }); return { mode: 'OBSERVER', requestedInvalid: true }; }
  const taskId = String(process.env.DISCORD_CANARY_TASK_ID || '').trim().toUpperCase();
  const channelId = String(process.env.DISCORD_CANARY_CHANNEL_ID || '').trim();
  if (!/^TASK-[0-9]{12}-[0-9A-F]{8}$/.test(taskId)) { console.error('CANARY_CONFIG_INVALID', { reason: 'invalid_canary_task_id' }); return { mode: 'OBSERVER', requestedInvalid: true }; }
  if (!/^\d{15,22}$/.test(channelId)) { console.error('CANARY_CONFIG_INVALID', { reason: 'invalid_canary_channel_id' }); return { mode: 'OBSERVER', requestedInvalid: true }; }
  if (!diagnosticReadOnly) { console.error('CANARY_CONFIG_INVALID', { reason: 'guard_must_remain_enabled' }); return { mode: 'OBSERVER', requestedInvalid: true }; }
  return { mode: 'CANARY', taskId, channelId };
})();
const runtimeMode = canaryConfig.mode;
const canaryTaskId = canaryConfig.taskId || null;
const canaryChannelId = canaryConfig.channelId || null;
// Review finding #1 fix: when canary was EXPLICITLY requested but the config is invalid, the pre-existing
// guard=false full-sync path must NOT boot (halt instead) — default OBSERVER (no RUNTIME_MODE) is untouched.
const canaryRequestedInvalid = canaryConfig.requestedInvalid === true;
// M3: interactions are permitted ONLY in INTERACTIVE mode, and never with the guard disabled.
const interactionsAllowed = runtimeMode === 'INTERACTIVE';
const notifyInitialSince = canaryConfig.initialSince !== undefined ? canaryConfig.initialSince : null;
// G1 root-cause companion: parse the creation clock embedded in the canonical Request ID
// (TASK-<yyMMddHHmmss>-<8 hex>, Asia/Ho_Chi_Minh per makeUniqueRequestId). Deterministic + immutable.
function parseTaskCreatedMs(requestId) {
  const m = /^TASK-([0-9]{12})-([0-9A-Fa-f]{8})$/.exec(String(requestId || '').trim());
  if (!m) return null;
  const s = m[1];
  const ms = Date.UTC(2000 + parseInt(s.slice(0, 2), 10), parseInt(s.slice(2, 4), 10) - 1, parseInt(s.slice(4, 6), 10),
    parseInt(s.slice(6, 8), 10) - 7, parseInt(s.slice(8, 10), 10), parseInt(s.slice(10, 12), 10));
  return Number.isFinite(ms) ? ms : null;
}
console.log('DISCORD_RUNTIME_MODE', { mode: runtimeMode, canaryTaskId, canaryChannelId: canaryChannelId || null });
const client = new Client({intents:[GatewayIntentBits.Guilds,GatewayIntentBits.GuildMessages,GatewayIntentBits.MessageContent],rest:{retries:0, rejectOnRateLimit:(d)=>Boolean(d)&&d.route==='/gateway/bot', invalidRequestWarningInterval:100, timeout:15e3, offset:50, globalRequestsPerSecond:50}});
// DIAG-06E-P2c-R13 PATCH B - bounded gateway 429 + safe observability.
// No extra requests, no credential logging, no auto re-login, no process exit on 429.
// R15: /ping always HTTP 200; login failure logs allowlisted error name + code only (no message payload).
let loginStopped = false;
let bResponsesLogged = 0, bRateLimitsLogged = 0, bInvalidLogged = 0;
const isGatewayRoute = path => typeof path === 'string' && path.split('?')[0] === '/gateway/bot';
const isRateLimitError = err => Boolean(err) && typeof err.name === 'string' && err.name.startsWith('RateLimitError');
const safeHeader = (headers, key) => { try { const v = headers && typeof headers.get === 'function' ? headers.get(key) : null; return v === null || v === undefined ? null : String(v).slice(0, 60); } catch (_) { return null; } };
const B_ALLOWED_ERROR_NAMES = new Set(['Error','TypeError','RangeError','SyntaxError','AbortError','DiscordAPIError','HTTPError','RateLimitError']);
const B_ALLOWED_ERROR_CODES = new Set(['ABORT_ERR','ECONNRESET','ETIMEDOUT','ENOTFOUND','ECONNREFUSED','ECONNABORTED','EHOSTUNREACH','ENETDOWN','EAI_AGAIN']);
const safeErrorName = err => { const n = String((err && err.name) || '').split('[')[0]; return B_ALLOWED_ERROR_NAMES.has(n) ? n : 'Error'; };
const safeErrorCode = err => { const c = err && err.code; if (typeof c === 'string') return B_ALLOWED_ERROR_CODES.has(c) ? c : null; return Number.isInteger(c) ? c : null; };
client.rest.on('response', (request, response) => {
  if (bResponsesLogged >= 3 || !isGatewayRoute(request && request.path)) return;
  bResponsesLogged++;
  console.log('B_REST_RESPONSE', {
    n: bResponsesLogged,
    route: String((request && request.route) || '').slice(0, 60),
    status: response && response.status !== undefined ? response.status : null,
    retryAfterHeader: safeHeader(response && response.headers, 'retry-after'),
    scope: safeHeader(response && response.headers, 'x-ratelimit-scope'),
    globalHeader: safeHeader(response && response.headers, 'x-ratelimit-global'),
    contentType: safeHeader(response && response.headers, 'content-type')
  });
});
client.rest.on('rateLimited', info => {
  if (bRateLimitsLogged >= 3) return;
  bRateLimitsLogged++;
  console.log('B_RATE_LIMITED', {
    n: bRateLimitsLogged,
    route: String((info && info.route) || '').slice(0, 60),
    method: String((info && info.method) || '').slice(0, 10),
    global: Boolean(info && info.global),
    scope: String((info && info.scope) || '').slice(0, 20),
    retryAfterMs: Number(info && info.retryAfter),
    timeToResetMs: Number(info && info.timeToReset),
    limit: Number.isFinite(info && info.limit) ? Number(info.limit) : 'inf'
  });
});
client.rest.on('invalidRequestWarning', info => {
  if (bInvalidLogged >= 5) return;
  bInvalidLogged++;
  console.log('B_INVALID_REQUEST_WARNING', { n: bInvalidLogged, count: Number(info && info.count), remainingTimeMs: Number(info && info.remainingTime) });
});
const app = express();
app.get('/', (_req,res) => res.send('Bot Online'));
app.get('/ping', (_req,res) => res.status(200).json({ ready: client.isReady(), guardEnabled: diagnosticReadOnly, loginStopped, runtimeMode }));
app.listen(Number(process.env.PORT) || 3000, () => console.log('Health server ready'));

function apiProblem(action, data) {
  let msg = data?.message || data?.code || 'API returned an invalid response';
  if (data?.code) msg = `${data.code}: ${msg}`;
  throw new Error(`${action}: ${msg}`);
}
async function api(action, data = {}) {
  // Canary allowance: claimSync/discordInfo ONLY for the exact canary Task ID (fail-closed for everything else).
  const canaryFinalize = runtimeMode === 'CANARY'
    && (action === 'claimSync' || action === 'discordInfo')
    && idOf(data && data.requestId).toUpperCase() === canaryTaskId;
  // M2 NOTIFY allowance: claimSync/discordInfo only for rows the watermark pipeline surfaces
  // (server-side claimSync fence remains the eligibility boundary).
  const notifyFinalize = (runtimeMode === 'NOTIFY' || runtimeMode === 'INTERACTIVE') && (action === 'claimSync' || action === 'discordInfo');
  // M3: the only mutating actions unlocked by INTERACTIVE are the two the buttons use.
  const interactiveWrite = runtimeMode === 'INTERACTIVE' && (action === 'assign' || action === 'status');
  if (diagnosticReadOnly && DIAGNOSTIC_WRITE_ACTIONS.has(action) && !canaryFinalize && !notifyFinalize && !interactiveWrite) {
    throw new Error(`DIAGNOSTIC_READ_ONLY: write action blocked (${action})`);
  }
  const res = await axios.post(cfg.url, { ...data, action, apiToken: cfg.token }, {
    timeout: 30000, maxRedirects: 5, headers:{'Content-Type':'application/json'}
  });
  if (typeof res.data !== 'object' || res.data === null || typeof res.data === 'string') apiProblem(action, res.data);
  if (res.data.success === false) apiProblem(action, res.data);
  return res.data;
}
let designerCache = [], designerCacheAt = 0;
async function getDesigners(force=false) {
  if (!force && designerCache.length && Date.now()-designerCacheAt < 120000) return designerCache;
  try {
    const list = await api('designers');
    if (!Array.isArray(list)) throw new Error('Designer list is not an array');
    designerCache = list.filter(d => d && typeof d.name === 'string' && d.name.trim());
    designerCacheAt = Date.now();
  } catch (err) {
    console.error('Designer fetch failed:', err.message);
    if (!designerCache.length) throw err;
  }
  return designerCache;
}
const idOf = x => String(x || '').trim();
const short = (x,limit=200) => {
  const value = String(x === null || x === undefined || x === '' ? '-' : x);
  return value.length > limit ? value.slice(0,limit-1)+'…' : value;
};
function createTaskEmbed(task, title='📋 TASK') {
  let url = String(task.fileRef || '').trim();
  let file = /^https?:\/\/\S+$/i.test(url) && url.length <= 850 ? `[Mở File](${url.replace(/[)\\]/g, '')})` : short(url || '-', 850);
  return new EmbedBuilder().setTitle(title).setColor('#5865F2').addFields(
    {name:'Request ID',value:short(task.requestId)},
    {name:'Người gửi',value:short(task.sender)},
    {name:'Team',value:short(task.team)},
    {name:'Thương hiệu',value:short(task.brand)},
    {name:'Phân loại',value:short(task.category)},
    {name:'Deadline',value:short(task.deadline)},
    {name:'Độ gấp',value:short(task.priority)},
    {name:'Kích thước',value:short(task.format)},
    {name:'Số lượng',value:short(task.quantity)},
    {name:'Brief',value:short(task.brief,850)},
    {name:'File tham khảo',value:file},
    {name:'Designer',value:short(task.designer)},
    {name:'Trạng thái',value:short(task.status)},
    {name:'Round',value:short(task.round)}
  );
}
function assignRows(designers) {
  if (!designers.length) throw new Error('No designers in SETTINGS; refuse to send unassignable task');
  if (designers.length > 25) throw new Error('Discord supports at most 25 buttons; reduce designer list/use select menu');
  const rows=[];
  designers.forEach((d,index) => {
    if (!d.name || d.name.length > 80 || `assign_${d.name}`.length > 100) throw new Error('Designer name exceeds Discord button limits');
    if (index % 5 === 0) rows.push(new ActionRowBuilder());
    rows[rows.length-1].addComponents(new ButtonBuilder()
      .setCustomId(`assign_${d.name}`).setLabel(d.name).setStyle(ButtonStyle.Primary));
  });
  return rows;
}
const STATUS_CODES = {doing:'Doing',review:'Review',revision:'Revision',done:'Done'};
function statusRows(reqId) {
  const buttons = [
    ['doing','Đang làm',ButtonStyle.Primary],
    ['review','Chờ Review',ButtonStyle.Success],
    ['revision','Yêu cầu sửa',ButtonStyle.Secondary],
    ['done','Duyệt Done',ButtonStyle.Danger]
  ];
  const row = new ActionRowBuilder();
  for (const [code,label,style] of buttons) {
    const customId = `status:${code}:${reqId}`;
    if (customId.length > 100) throw new Error('Request ID too long for Discord button');
    row.addComponents(new ButtonBuilder().setCustomId(customId).setLabel(label).setStyle(style));
  }
  return [row];
}
function suggestRow(reqId) {
  const customId=`suggest:${reqId}`;
  if (customId.length > 100) return [];
  return [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(customId).setLabel('💡 Gợi ý Designer').setStyle(ButtonStyle.Secondary))];
}
function taskActionRows(designers, reqId) {
  // Discord caps a message at 5 action rows; reserve one for the read-only suggestion.
  try {
    const rows=assignRows(designers);
    if (rows.length < 5) return [...rows, ...suggestRow(reqId)];
    return rows;
  } catch(err) {
    console.warn('M3_COMPONENTS_DEGRADED:', err.message);
    return suggestRow(reqId);
  }
}
function embeddedRequestId(msg) {
  const field = msg.embeds?.[0]?.fields?.find(f => f.name === 'Request ID');
  return idOf(field?.value);
}
async function scanRecentTasks(channel, limit=300) {
  const found = new Map(), duplicate=[];
  let before;
  for (let read=0;read<limit;read+=100) {
    const batch=await channel.messages.fetch({...{limit:Math.min(100,limit-read)}, ...(before?{before}:{})});
    if (!batch.size) break;
    for (const msg of batch.values()) {
      if (msg.author.id !== client.user.id) continue;
      const id=embeddedRequestId(msg);
      if (!id) continue;
      if (found.has(id)) duplicate.push(msg);
      else found.set(id,msg);
    }
    before=batch.last()?.id;
    if (batch.size < Math.min(100,limit-read)) break;
  }
  return {found,duplicate};
}
async function duplicateReport() {
  if (diagnosticReadOnly) {
    console.log('DIAGNOSTIC_READ_ONLY: duplicate audit skipped');
    return 0;
  }
  const channel=await client.channels.fetch(cfg.newChannel);
  if (!channel || !channel.messages) throw new Error('New task channel is not a text channel');
  const {duplicate}=await scanRecentTasks(channel);
  console.log(`Duplicate audit: ${duplicate.length} duplicates among latest 300 messages. No automatic deletion.`);
  return duplicate.length;
}
const processing = new Set();
let polling = false;
const warnings = new Set();
async function poll() {
  if (diagnosticReadOnly) {
    console.log('DIAGNOSTIC_READ_ONLY: poll skipped');
    return;
  }
  if (polling) return;
  polling=true;
  try {
    const tasks=await api('unsynced');
    if (!Array.isArray(tasks)) throw new Error('unsynced returned non-array');
    if (!tasks.length) return;
    const channel=await client.channels.fetch(cfg.newChannel);
    if (!channel || typeof channel.send !== 'function' || !channel.messages) throw new Error('Configured task channel cannot send/fetch messages');
    let scan = await scanRecentTasks(channel,300);
    for (const task of tasks) {
      const reqId=idOf(task.requestId);
      if (!reqId || processing.has(reqId)) continue;
      processing.add(reqId);
      try {
        // Old sends and uncertain POSTING sends: reconcile rather than sending a duplicate.
        let existing=scan.found.get(reqId);
        if (task.messageId && !existing) {
          try { existing=await channel.messages.fetch(String(task.messageId)); } catch (_) {}
        }
        if (existing) {
          await api('discordInfo',{requestId:reqId,messageId:existing.id,channelId:existing.channel.id,messageUrl:existing.url});
          continue;
        }
        const state=String(task.syncStatus || '').toUpperCase();
        if (state === 'POSTING' || state === 'RECONCILE_REQUIRED' || task.messageId) {
          if (!warnings.has(reqId)) console.error(`RECONCILE MANUALLY: ${reqId} in state ${state || 'HAS_MESSAGE_ID'}; not automatically reposting`);
          warnings.add(reqId);
          continue;
        }
        const designers=await getDesigners();
        const rows=assignRows(designers);
        const claim=await api('claimSync',{requestId:reqId});
        if (!claim.claimed) continue;
        // If send fails after claim, leave POSTING and reconcile rather than blindly retry.
        const msg=await channel.send({embeds:[createTaskEmbed(task,'📋 TASK MỚI')],components:rows,allowedMentions:{parse:[]}});
        scan.found.set(reqId,msg);
        await api('discordInfo',{requestId:reqId,messageId:msg.id,channelId:channel.id,messageUrl:msg.url});
        console.log('SYNCED:',reqId,msg.id);
      } catch(err) { console.error('SYNC ERROR:',reqId,err.message); }
      finally { processing.delete(reqId); }
    }
  } catch(err) { console.error('POLL ERROR:',err.message); }
  finally { polling=false; }
}
function startPolling() {
  if (runtimeMode === 'CANARY') {
    // G1 canary: bounded single-task loop; the guarded observer/full-sync loops stay unreachable.
    const loop=async()=>{ await canaryPoll(); setTimeout(loop,15000); };
    loop().catch(err=>console.error('CANARY_POLL_LOOP_ERROR:',err));
    return;
  }
  if (runtimeMode === 'NOTIFY' || runtimeMode === 'INTERACTIVE') {
    // M2/M3: watermark-based new-task loop; backlog rows are never consumed.
    const loop=async()=>{ await notifyPoll(); setTimeout(loop,15000); };
    loop().catch(err=>console.error('M2_POLL_LOOP_ERROR:',err));
    return;
  }
  if (diagnosticReadOnly) {
    console.log('DIAGNOSTIC_READ_ONLY: polling loop not started');
    return;
  }
  const loop=async()=>{ await poll(); setTimeout(loop,15000); };
  loop().catch(err=>console.error('POLL LOOP ERROR:',err));
}
// G1 canary poll: exactly one allowlisted Task ID, one approved destination channel.
// Reuses the reconcile-before-send discipline and server-side claimSync fencing of the sync path.
// G1 root cause fix (2026-12-05): the unsynced batch caps at ~100 rows in row order (DiscordAPI.js
// getUnsyncedTasks anti-starvation slice) and excluded Master row 533 behind a 6-week unsynced backlog.
// The canary therefore fetches its single task directly via the existing read action `task`
// (getTaskById) — Apps Script remains untouched; claimSync still enforces server-side eligibility.
async function canaryPoll() {
  if (runtimeMode !== 'CANARY') return;
  if (polling) return;
  polling=true;
  try {
    console.log('CANARY_POLL_STARTED', { taskId: canaryTaskId });
    const task=await api('task',{requestId:canaryTaskId});
    if (!task || !task.requestId) { console.log('CANARY_TASK_MATCH', { found:false }); return; }
    const state=String(task.syncStatus || '').toUpperCase();
    console.log('CANARY_TASK_MATCH', { found:true, syncStatus: state || 'EMPTY', hasMessageId: Boolean(task.messageId) });
    if (state === 'SYNCED') { console.log('CANARY_ALREADY_SYNCED', { taskId: canaryTaskId }); return; }
    if (processing.has(canaryTaskId)) return;
    processing.add(canaryTaskId);
    try {
      const channel=await client.channels.fetch(canaryChannelId);
      if (!channel || typeof channel.send !== 'function' || !channel.messages) throw new Error('Canary destination channel is not a sendable text channel');
      // Reconcile before send: scan the approved channel, then the persisted Message ID.
      const scan = await scanRecentTasks(channel,300);
      let existing=scan.found.get(canaryTaskId);
      if (task.messageId && !existing) {
        try { existing=await channel.messages.fetch(String(task.messageId)); } catch (_) {}
      }
      if (existing) {
        console.log('CANARY_PERSIST_RESULT', { path:'reconcile-scan', messageId: existing.id });
        await api('discordInfo',{requestId:canaryTaskId,messageId:existing.id,channelId:existing.channel.id,messageUrl:existing.url});
        return; // already posted; never resend
      }
      if (state === 'POSTING' || state === 'RECONCILE_REQUIRED' || task.messageId) {
        if (!warnings.has(canaryTaskId)) console.error(`CANARY_RECONCILE_MANUALLY: ${canaryTaskId} in state ${state || 'HAS_MESSAGE_ID'}; not automatically reposting`);
        warnings.add(canaryTaskId);
        return;
      }
      const claim=await api('claimSync',{requestId:canaryTaskId});
      console.log('CANARY_CLAIM_RESULT', { claimed: Boolean(claim.claimed), reason: claim.reason || null });
      if (!claim.claimed) return; // ALREADY_SENT / NEEDS_RECONCILIATION / BUSY — never resend
      // If send fails after claim, POSTING remains and the canary reconciles instead of reposting.
      const msg=await channel.send({embeds:[createTaskEmbed(task,'🧪 [DISCORD-CANARY] TASK MỚI')],allowedMentions:{parse:[]}});
      console.log('CANARY_SEND_RESULT', { messageId: msg.id });
      const persist=await api('discordInfo',{requestId:canaryTaskId,messageId:msg.id,channelId:channel.id,messageUrl:msg.url});
      console.log('CANARY_PERSIST_RESULT', { changed: Boolean(persist.changed), messageId: msg.id });
      console.log('CANARY_SYNCED:',canaryTaskId,msg.id);
    } catch(err) { console.error('CANARY_SYNC_ERROR:',canaryTaskId,err.message); }
    finally { processing.delete(canaryTaskId); }
  } catch(err) { console.error('CANARY_POLL_ERROR:',err.message); }
  finally { polling=false; }
}
// ===== M2 NOTIFY: automatic notification for newly created tasks (post-watermark rows only) =====
// Watermark = master row number of the newest announced task. Bootstrapped from the DURABLE Discord
// channel scan (server SYNCED fence covers any scan-window loss). Legacy unsynced batch is never
// consumed in NOTIFY mode, so the 100-row cap + historical backlog can never starve or leak sends.
let notifyWatermarkSince = null; // epoch ms — immutable creation-timestamp boundary
let m2ApiMissingLogged = false;
async function notifyBootstrap(channel) {
  if (notifyInitialSince !== null) {
    notifyWatermarkSince = notifyInitialSince;
    console.log('M2_WATERMARK_BOOTSTRAP', { since: notifyWatermarkSince, from: 'env-initial-since' });
    return;
  }
  const scan = await scanRecentTasks(channel, 300);
  for (const reqId of scan.found.keys()) { // newest-first; skip unparseable entries, keep scanning older
    const ts = parseTaskCreatedMs(reqId);
    if (ts !== null) {
      notifyWatermarkSince = ts;
      console.log('M2_WATERMARK_BOOTSTRAP', { since: ts, from: 'discord-scan', taskId: reqId });
      return;
    }
  }
  console.error('M2_WATERMARK_REQUIRED: no parseable announcement history and no DISCORD_NOTIFY_INITIAL_SINCE; refusing to start (backlog protection)');
}
async function notifyPoll() {
  if (runtimeMode !== 'NOTIFY' && runtimeMode !== 'INTERACTIVE') return;
  if (polling) return;
  polling = true;
  try {
    const channel = await client.channels.fetch(cfg.newChannel);
    if (!channel || typeof channel.send !== 'function' || !channel.messages) throw new Error('Notification channel is not sendable/readable');
    if (notifyWatermarkSince === null) { await notifyBootstrap(channel); if (notifyWatermarkSince === null) return; }
    let batch;
    try {
      batch = await api('newTasks', { since: notifyWatermarkSince, limit: 20 });
    } catch (err) {
      if (!m2ApiMissingLogged && /INVALID_ACTION/.test(err.message)) {
        m2ApiMissingLogged = true;
        console.error('M2_API_EXTENSION_MISSING: Thin API has no newTasks action yet; NOTIFY idles (no backlog consumption)');
      } else {
        console.error('M2_POLL_ERROR:', err.message);
      }
      return;
    }
    if (!Array.isArray(batch)) throw new Error('newTasks returned non-array');
    for (const task of batch) {
      const ts = parseTaskCreatedMs(task && task.requestId);
      // Inclusive boundary (>=): two tasks created in the same second can straddle two polls —
      // strict > would silently lose the straggler. The SYNCED fence prevents duplicates.
      if (ts === null || ts < notifyWatermarkSince) continue;
      const requestId = String(task.requestId).trim();
      if (processing.has(requestId)) continue;
      processing.add(requestId);
      try {
        const scan = await scanRecentTasks(channel, 300);
        let existing = scan.found.get(requestId.toUpperCase());
        if (task.messageId && !existing) {
          try { existing = await channel.messages.fetch(String(task.messageId)); } catch (_) {}
        }
        if (existing) {
          console.log('M2_PERSIST_RESULT', { path: 'reconcile-scan', requestId, messageId: existing.id });
          await api('discordInfo', { requestId, messageId: existing.id, channelId: existing.channel.id, messageUrl: existing.url });
          notifyWatermarkSince = Math.max(notifyWatermarkSince, ts);
          continue; // already posted; never resend
        }
        const state = String(task.syncStatus || '').toUpperCase();
        if (state === 'POSTING' || state === 'RECONCILE_REQUIRED' || task.messageId) {
          if (!warnings.has(requestId)) console.error(`M2_RECONCILE_MANUALLY: ${requestId} in state ${state || 'HAS_MESSAGE_ID'}; not automatically reposting`);
          warnings.add(requestId);
          notifyWatermarkSince = Math.max(notifyWatermarkSince, ts);
          continue;
        }
        const claim = await api('claimSync', { requestId });
        console.log('M2_CLAIM_RESULT', { requestId, claimed: Boolean(claim.claimed), reason: claim.reason || null });
        if (!claim.claimed) { notifyWatermarkSince = Math.max(notifyWatermarkSince, ts); continue; }
        // M3: interactive buttons only in INTERACTIVE mode — NOTIFY output stays byte-identical.
        // M3: the components key is only present in INTERACTIVE mode, so the NOTIFY payload stays identical.
        const payload = { embeds: [createTaskEmbed(task, '📋 TASK MỚI')], allowedMentions: { parse: [] } };
        if (runtimeMode === 'INTERACTIVE') {
          try { payload.components = taskActionRows(await getDesigners(), requestId); }
          catch (err) { console.warn('M3_COMPONENTS_SKIPPED:', err.message); }
        }
        const msg = await channel.send(payload);
        console.log('M2_SEND_RESULT', { requestId, messageId: msg.id });
        const persist = await api('discordInfo', { requestId, messageId: msg.id, channelId: channel.id, messageUrl: msg.url });
        console.log('M2_PERSIST_RESULT', { requestId, changed: Boolean(persist.changed), messageId: msg.id });
        notifyWatermarkSince = Math.max(notifyWatermarkSince, ts);
        console.log('M2_SYNCED:', requestId, msg.id);
      } catch (err) {
        console.error('M2_TASK_ERROR:', task && task.requestId, err.message);
        break; // cursor does NOT advance past a failure; order preserved for retry
      } finally { processing.delete(task && task.requestId); }
    }
  } catch (err) { console.error('M2_POLL_ERROR:', err.message); }
  finally { polling = false; }
}
async function hasManagerRole(interaction) {
  if (!interaction.inGuild()) return false;
  try {
    const member=await interaction.guild.members.fetch(interaction.user.id);
    return member.roles.cache.has(cfg.managerRoleId);
  } catch(err) { console.error('Role lookup failed:',err.message); return false; }
}
async function ensureDesignerNotification(designer,requestId) {
  if (diagnosticReadOnly && !interactionsAllowed) throw new Error('DIAGNOSTIC_READ_ONLY: designer notification blocked');
  const list=await getDesigners(true);
  const d=list.find(x=>x.name.normalize('NFC').toUpperCase() === designer.normalize('NFC').toUpperCase());
  if (!d || !/^\d{15,22}$/.test(String(d.channelId||''))) throw new Error('Missing designer CHANNEL ID in SETTINGS column E');
  const channel=await client.channels.fetch(d.channelId);
  if (!channel || !channel.messages || typeof channel.send !== 'function') throw new Error('Designer channel is inaccessible');
  const {found}=await scanRecentTasks(channel,300);
  if (found.has(requestId)) return false;
  const task=await api('task',{requestId});
  if (!task.requestId) throw new Error('Task no longer exists');
  await channel.send({content:`🎨 Task dành cho ${short(designer,80)}`,embeds:[createTaskEmbed(task,'🎨 TASK ĐƯỢC GIAO')],components:statusRows(requestId),allowedMentions:{parse:[]}});
  return true;
}
async function notifyChannel(channelId,text) {
  if (diagnosticReadOnly && !interactionsAllowed) throw new Error('DIAGNOSTIC_READ_ONLY: channel notification blocked');
  const channel=await client.channels.fetch(channelId);
  if (!channel || typeof channel.send !== 'function') throw new Error('Notification channel inaccessible');
  await channel.send({content:text,allowedMentions:{parse:[]}});
}

client.on('messageCreate',async message=>{
  if (message.author.bot) return;
  const command = message.content.trim().split(/\s+/);
  if (!['!checkdup','!cleandup','!notify','!reconcile'].includes(command[0])) return;
  if (diagnosticReadOnly && !interactionsAllowed) {
    console.log('DIAGNOSTIC_READ_ONLY: command blocked', command[0]);
    return;
  }
  if (!message.member?.roles?.cache?.has(cfg.managerRoleId)) return message.reply('❌ Không có quyền.');
  try {
    if (command[0] === '!notify') {
      const requestId=command[1];
      if (!requestId) return message.reply('Cú pháp: !notify TASK-...');
      const task=await api('task',{requestId});
      if (!task.requestId || !task.designer) throw new Error('Task chưa được giao');
      const posted=await ensureDesignerNotification(String(task.designer),requestId);
      return message.reply(posted ? '✅ Đã gửi thông báo.' : '✅ Thông báo đã tồn tại trong 300 tin gần nhất.');
    }
    if (command[0] === '!reconcile') {
      const requestId=command[1];
      if (!requestId) return message.reply('Cú pháp: !reconcile TASK-...');
      const channel=await client.channels.fetch(cfg.newChannel);
      const {found}=await scanRecentTasks(channel,300);
      const msg=found.get(requestId);
      if (!msg) return message.reply('⚠️ Không tìm thấy trong 300 tin gần nhất; giữ nguyên POSTING. Kiểm tra thủ công trước khi reset.');
      await api('discordInfo',{requestId,messageId:msg.id,channelId:channel.id,messageUrl:msg.url});
      return message.reply('✅ Đã đối soát Message ID vào Sheet.');
    }
    const count=await duplicateReport();
    await message.reply(`🔎 Đã kiểm tra 300 tin gần nhất: ${count} tin trùng. Để bảo vệ link và audit, bot KHÔNG tự xóa.`);
  } catch(err) { await message.reply(`❌ ${short(err.message,1500)}`); }
});
client.on('interactionCreate',async interaction=>{
  if (!interaction.isButton()) return;
  const customId=interaction.customId;
  const isAssign=customId.startsWith('assign_');
  const isStatus=customId.startsWith('status:') || customId.startsWith('status_');
  const isSuggest=customId.startsWith('suggest:');
  if (!isAssign && !isStatus && !isSuggest) return;
  if (!interactionsAllowed) {
    console.log('INTERACTIONS_DISABLED', { mode: runtimeMode, customId });
    return;
  }
  try {
    await interaction.deferReply({ephemeral:true}); // acknowledge within 3 seconds
    const manager=await hasManagerRole(interaction);
    if (isSuggest) {
      // M3.01 read-only recommendation (Protected Core workload engine). Never assigns.
      const reqId=customId.slice('suggest:'.length).trim();
      if (!reqId) throw new Error('Request ID missing from suggestion button');
      const sug=await api('suggest',{taskId:reqId});
      const cands=Array.isArray(sug.candidates)?sug.candidates:[];
      if (!cands.length) return interaction.editReply(`💡 Không có ứng viên an toàn cho ${reqId}.\n${sug.status||'NO_SUGGESTION'}${sug.reason?' — '+short(sug.reason,300):''}`);
      const lines=cands.slice(0,5).map((c,i)=>`#${i+1} **${c.designer}** — tải dự kiến ${c.projectedUtilizationPct}%${c.deadlineFeasible===false?' ⚠️ không kịp deadline':''}`);
      const rej=(sug.rejected||[]).slice(0,3).map(r=>`• ${r.designer}: ${short(r.reason,120)}`);
      return interaction.editReply(`💡 Gợi ý cho ${reqId} (chỉ đọc — không tự phân công):\n${lines.join('\n')}${rej.length?'\n\nBị loại:\n'+rej.join('\n'):''}`);
    }
    if (isAssign) {
      if (!manager) return interaction.editReply('❌ Chỉ Manager được phân công task.');
      const designer=customId.slice('assign_'.length).trim().normalize('NFC');
      const reqId=embeddedRequestId(interaction.message);
      if (!reqId) throw new Error('Request ID missing from source message');
      const result=await api('assign',{requestId:reqId,designer,actorDiscordId:interaction.user.id,actorIsManager:manager});
      let note=result.warning?`\n⚠️ ${short(result.warning,150)}`:'';
      try { await ensureDesignerNotification(result.designer,reqId); }
      catch(err) { note=`\n⚠️ Task đã assign nhưng chưa thông báo cho Designer: ${short(err.message,250)}. Hãy kiểm tra SETTINGS và thực hiện lại.`; }
      try {
        const task=await api('task',{requestId:reqId});
        await interaction.message.edit({embeds:[createTaskEmbed(task,'✅ ĐÃ PHÂN CÔNG')],components:[],allowedMentions:{parse:[]}});
      } catch(err) { note+=`\n⚠️ Không cập nhật được embed: ${short(err.message,150)}`; }
      return interaction.editReply(`✅ Task ${reqId} được giao cho **${result.designer}**.${note}`);
    }
    let status,reqId;
    if (customId.startsWith('status:')) {
      const m=/^status:(doing|review|revision|done):(.+)$/.exec(customId);
      if (!m) throw new Error('Malformed status button');
      status=STATUS_CODES[m[1]];reqId=m[2];
    } else {
      const m=/^status_(In Progress|Doing|Review|Revision|Done)_(.+)$/.exec(customId);
      if (!m) throw new Error('Malformed legacy status button');
      status=m[1] === 'In Progress' ? 'Doing' : m[1];reqId=m[2];
    }
    const task=await api('task',{requestId:reqId});
    if (!task.requestId) throw new Error('Task not found');
    const designers=await getDesigners(true);
    const assigned=designers.find(d=>d.name.toUpperCase() === String(task.designer||'').trim().normalize('NFC').toUpperCase());
    const owner=Boolean(assigned && assigned.discordUserId && String(assigned.discordUserId) === interaction.user.id);
    if (status === 'Done' || status === 'Revision') {
      if (!manager) return interaction.editReply('❌ Chỉ Manager mới được duyệt Done hoặc yêu cầu Revision.');
    } else if (!manager && !owner) {
      return interaction.editReply('❌ Chỉ designer được giao hoặc Manager mới có thể cập nhật task. Kiểm tra SETTINGS cột C.');
    }
    const result=await api('status',{requestId:reqId,status,actorDiscordId:interaction.user.id,actorIsManager:manager});
    let warning=result.warning?` ⚠️ ${short(result.warning,150)}`:'';
    if (result.changed && status === 'Review') {
      try {await notifyChannel(cfg.reviewChannel,`👀 Task chờ review: ${reqId}`);} catch(err){warning=` ⚠️ Không gửi được thông báo Review: ${short(err.message,150)}`;}
    }
    if (result.changed && status === 'Done') {
      try {await notifyChannel(cfg.doneChannel,`✅ Task hoàn thành: ${reqId}`);} catch(err){warning=` ⚠️ Không gửi được thông báo Done: ${short(err.message,150)}`;}
    }
    try {
      const updated=await api('task',{requestId:reqId});
      await interaction.message.edit({embeds:[createTaskEmbed(updated,'🎨 TASK ĐƯỢC GIAO')],components:(status==='Done'?[]:statusRows(reqId)),allowedMentions:{parse:[]}});
    } catch(err) { warning+=` ⚠️ Embed chưa cập nhật.`; }
    return interaction.editReply(`✅ ${reqId}: **${result.status}**${result.changed?'':' (đã ở trạng thái này)'}${warning}`);
  } catch(err) {
    console.error('INTERACTION ERROR:',err);
    const text=`❌ ${short(err.message,1500)}`;
    try { if (interaction.deferred || interaction.replied) await interaction.editReply(text); else await interaction.reply({content:text,ephemeral:true}); } catch(_) {}
  }
});
client.once("clientReady", async () => {
  console.log('Logged in:',client.user.tag);
  if (runtimeMode === 'CANARY') {
    console.log('CANARY_GATE_ACTIVE: single-task canary polling enabled', { taskId: canaryTaskId, channelId: canaryChannelId });
    startPolling();
    return;
  }
  if (runtimeMode === 'INTERACTIVE') {
    console.log('M3_GATE_ACTIVE: interactive workflow + new-task notification enabled', { channel: cfg.newChannel });
    startPolling();
    return;
  }
  if (runtimeMode === 'NOTIFY') {
    console.log('M2_GATE_ACTIVE: watermark-based new-task notification enabled', { channel: cfg.newChannel });
    startPolling();
    return;
  }
  if (canaryRequestedInvalid && !diagnosticReadOnly) {
    console.error('CANARY_CONFIG_HALT: canary requested with invalid config and guard disabled; full sync disabled pending valid canary configuration');
    return;
  }
  if (diagnosticReadOnly) {
    console.log('DISCORD_DIAGNOSTIC_READ_ONLY_ACTIVE: duplicate audit and polling disabled');
    return;
  }
  duplicateReport().catch(err=>console.error('Initial duplicate audit:',err.message));
  startPolling();
});
function loginOnce() {
  return client.login(process.env.DISCORD_TOKEN).then(() => { console.log('B_LOGIN_OK'); })
    .catch(err => {
      const rl = isRateLimitError(err);
      console.log('B_LOGIN_STOP', {
        rateLimited: rl,
        route: rl ? String(err.route || '').slice(0, 60) : null,
        retryAfterMs: rl ? Number(err.retryAfter) : null,
        timeToResetMs: rl ? Number(err.timeToReset) : null,
        scope: rl ? String(err.scope || '').slice(0, 20) : null,
        global: rl ? Boolean(err.global) : null,
        label: safeErrorName(err),
        code: safeErrorCode(err)
      });
      loginStopped = true;
    });
}
loginOnce();
