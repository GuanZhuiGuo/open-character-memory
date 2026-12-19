import crypto from 'node:crypto';
import { memoryScopeKey } from '../packages/memory-core/src/index.js';
import { scopedMessage } from './message-evidence.js';
import { currentOpenItems } from './memory-maintenance.js';
import { getEventSourceMessage, isMessageSourceSuppressed } from './memory-views.js';
import { config } from './config.js';
import { db } from './db.js';
import { listEvents, listGraph, listMemoryForAdmin } from './memory.js';
import { nowIso, parseJson } from './utils.js';

const sources = new Set(['voice', 'companion']);
const reject = (message, code = 'MEMORY_COMPANION_SCOPE_FORBIDDEN', status = 403) => {
  throw Object.assign(new Error(message), { status, code });
};
export const isCompanionMemoryDelegation = principal => principal?.platformDelegated === true && sources.has(principal.delegationSource);

/** Re-derive the namespace here; a signed service still cannot choose another user's role. */
export function validateCompanionMemoryScope(principal, scope) {
  if (!isCompanionMemoryDelegation(principal)) reject('陪聊记忆需要受限平台委托');
  if (scope.tenantId !== config.memoryService.tenantId || scope.subjectId !== principal.userId
      || !principal.platformTenantId || !principal.platformUserId
      || typeof scope.roleId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(scope.roleId)) {
    reject('陪聊记忆用户或角色不在委托范围内');
  }
  const id = 'chat_' + crypto.createHash('sha256')
    .update([principal.platformTenantId, principal.platformUserId, scope.roleId].join('\0')).digest('hex').slice(0, 32);
  if (scope.agentId !== id || scope.spaceId !== id || scope.branchId !== 'main') reject('陪聊记忆角色空间不匹配');
  validateCompanionMemoryAgent(scope);
  return Object.fromEntries(['tenantId', 'subjectId', 'agentId', 'spaceId', 'branchId', 'roleId'].map(key => [key, scope[key]]));
}

function validateCompanionMemoryAgent(scope, required = false) {
  const agent = db.prepare('SELECT * FROM agents WHERE id=?').get(scope.agentId);
  if (!agent && !required) return null;
  const marker = parseJson(agent?.fixed_attributes_json, {})?.platformManagedMemory;
  if (!agent || agent.scene_id !== 'scene_companion' || agent.scenario_type !== 'companion' || agent.enabled !== 1
      || marker?.purpose !== 'companion_chat' || marker?.schemaVersion !== 1
      || marker?.subjectId !== scope.subjectId || marker?.roleId !== scope.roleId) {
    reject('陪聊记忆角色标识已有其他用途或已停用', 'MEMORY_COMPANION_AGENT_CONFLICT', 409);
  }
  return agent;
}

export function bindCompanionMemory(principal, rawScope) {
  const scope = validateCompanionMemoryScope(principal, rawScope);
  const timestamp = nowIso();
  const marker = { purpose: 'companion_chat', schemaVersion: 1, subjectId: scope.subjectId, roleId: scope.roleId };
  db.prepare(`INSERT OR IGNORE INTO agents(id,name,scene_id,scenario_type,description,system_prompt,
    greeting,avatar_color,enabled,fixed_attributes_json,created_at,updated_at)
    VALUES(?,?,'scene_companion','companion',?,?,'','#5969e8',1,?,?,?)`).run(scope.agentId,
    '陪聊角色 · ' + scope.roleId, '同一用户与同一角色在语音、数字人模式间共享的有证据记忆。',
    '仅从当前用户和该角色的真实对话提取有证据的偏好、共同经历和约定；区分用户自述、角色说法与待确认信息，不编造关系或经历。',
    JSON.stringify({ platformManagedMemory: marker }), timestamp, timestamp);
  const agent = validateCompanionMemoryAgent(scope, true);
  return { bound: true, scope, agent: { id: agent.id, sceneId: agent.scene_id }, readOnlyLibrary: true };
}

/** This projection exposes no write endpoint or Studio administration capability. */
export function companionMemoryLibrary(principal, rawScope) {
  const scope = validateCompanionMemoryScope(principal, rawScope);
  validateCompanionMemoryAgent(scope, true);
  const legacy = { userId: scope.subjectId, agentId: scope.agentId, storyId: scope.spaceId, branchId: scope.branchId };
  const observations = db.prepare(`SELECT id,thread_id,status,created_at,updated_at FROM memory_observations
    WHERE tenant_id=? AND user_id=? AND agent_id=? AND story_id=? AND branch_id=?
    ORDER BY created_at DESC,id DESC LIMIT 50`).all(scope.tenantId, scope.subjectId, scope.agentId, scope.spaceId, scope.branchId);
  const messages = db.prepare(`SELECT role,content,created_at FROM memory_observation_messages
    WHERE observation_id=? ORDER BY ordinal`);
  const graph = listGraph(legacy);
  for (const field of ['entities', 'edges', 'events', 'eventEntities', 'claims']) graph[field] = graph[field].slice(0, 200);
  return { readOnly: true, scope, memories: listMemoryForAdmin(legacy, 'companion'),
    events: listEvents(legacy, { order: 'created' }), graph,
    observations: observations.map(row => ({ id: row.id, threadId: row.thread_id, status: row.status,
      createdAt: row.created_at, updatedAt: row.updated_at, messages: messages.all(row.id).map(message => ({
        role: message.role, content: message.content, createdAt: message.created_at
      })) })) };
}

const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const genericTerms = new Set(('用户 计划 时间 最近 之前 上次 一下 想要 想去 现在 今天 明天 后天 周末 继续 事情 什么 这个 那个 怎么 还有 我们 记得 可以 聊聊 你们 需要 已经 准备 ' +
  'the and you your our that this about for what how who when where last next today tomorrow weekend need plan plans continue remember').split(' '));
function topicTerms(query) {
  const words = new Set();
  for (const { segment, isWordLike } of segmenter.segment(query.normalize('NFKC').toLowerCase())) {
    if (isWordLike && segment.length >= (/^[a-z]+$/.test(segment) ? 3 : 2) && !genericTerms.has(segment)) words.add(segment);
  }
  return [...words];
}
const stopTopic = /别再?(?:提|聊|说|问|提醒)|不(?:要|用|想)再?(?:提|聊|说|问|提醒)|忘掉|(?:别|不用|不要).{0,5}(?:继续聊|接着聊|再聊)|不去了|取消|改口|纠正|更正|说错|已(?:经)?(?:完成|结束|解决|做完)|办完了|\b(cancel(?:led|ed)?|done|finished|forget it|drop it|(?:don['’]t|do not|never) (?:ask|mention|bring up|talk|continue|remind|discuss))\b/iu;
const resumeLater = /(?:下次|回头|之后|改天|明天).{0,10}(?:接着聊|再聊|继续聊|提醒我|问我)|\b(?:ask me|remind me|let['’]s (?:talk|continue)).{0,30}(?:next time|later|tomorrow)\b/iu;
const resumeRequest = /^(?:我们|请|能不能)?(?:(?:继续|接着)(?:上次|之前)(?:的)?(?:话题|聊|说)|还有什么(?:没聊完|没完成|待办)|(?:let['’]s )?pick up where we left off|unfinished business)(?:吧|吗)?[?？!！。.]?$/iu;

// Only original, completed observations can support a suggestion. Also look
// past the last maintenance batch: a queued cancellation counts immediately.
function stillOpen(scope, message) {
  const key = memoryScopeKey(scope);
  const source = db.prepare(`SELECT m.rowid AS seq FROM memory_observation_messages m
    JOIN memory_observations o ON o.id=m.observation_id
    WHERE m.id=? AND o.scope_key=? AND o.tenant_id=? AND o.user_id=? AND o.agent_id=?
    AND o.story_id=? AND o.branch_id=? AND o.status='completed' AND m.role='user'`).get(
    message.id, key, scope.tenantId, scope.subjectId, scope.agentId, scope.spaceId, scope.branchId);
  if (!source || isMessageSourceSuppressed(message.id, { tenantId: scope.tenantId, userId: scope.subjectId,
    agentId: scope.agentId, storyId: scope.spaceId, branchId: scope.branchId })) return false;
  const newer = db.prepare(`SELECT m.content FROM memory_observations o
    JOIN memory_observation_messages m ON m.observation_id=o.id
    WHERE o.scope_key=? AND m.rowid>? AND m.role='user' LIMIT 49`).all(key, source.seq);
  return newer.length <= 48 && !newer.some(row => stopTopic.test(row.content));
}

function selectFollowup(scope, query, session) {
  if (stopTopic.test(query)) return null;
  const terms = session ? [] : topicTerms(query);
  const resume = !session && resumeRequest.test(query);
  if (!session && !resume && !terms.length) return null;
  const candidates = [];
  for (const item of currentOpenItems(scope)) {
    const title = item.title.normalize('NFKC').toLowerCase();
    const message = item.sourceMessages.filter(m => m.role === 'user' && m.content.trim())
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
    if (!message || stopTopic.test(message.content) || stopTopic.test(item.title)) continue;
    const age = Date.now() - Date.parse(message.createdAt);
    if (!(age >= 0 && age <= 7 * 86400_000)) continue;
    const original = message.content.normalize('NFKC').toLowerCase();
    const score = terms.filter(term => title.includes(term) && original.includes(term)).length;
    if (session ? !resumeLater.test(original) : !score && !resume) continue;
    if (!topicTerms(title).some(term => original.includes(term))) continue;
    candidates.push({ text: item.title, message, age, score });
  }
  return candidates.sort((a, b) => b.score - a.score || a.age - b.age).find(item => stillOpen(scope, item.message));
}

export function companionRecall(principal, body, pack) {
  const scope = validateCompanionMemoryScope(principal, body.scope);
  validateCompanionMemoryAgent(scope, true);
  const legacy = { tenantId: scope.tenantId, userId: scope.subjectId, agentId: scope.agentId, storyId: scope.spaceId, branchId: scope.branchId };
  const followup = selectFollowup(scope, pack.query, body.options?.continuity === 'session');
  const selected = new Map();
  const eventIds = new Set([...pack.events.map(row => row.id), ...pack.facts.map(row => row.eventId),
    ...pack.relations.map(row => row.evidenceEventId)]);
  for (const eventId of eventIds) {
    if (!eventId) continue;
    const message = getEventSourceMessage(eventId, legacy);
    if (message && !selected.has(message.id)) selected.set(message.id, { message, eventId });
    if (selected.size === 3) break;
  }
  // Preferences can be extracted without any event. Resolve only the
  // evidence of selected, active claims, never a nearby unlinked message.
  if (selected.size < 3 && pack.facts.length) {
    const ids = db.prepare(`SELECT ev.message_id AS id FROM claims c
      JOIN all_claim_evidence ev ON ev.claim_id=c.id
      WHERE c.id=? AND c.user_id=? AND c.agent_id=? AND c.story_id=? AND c.branch_id=?
        AND c.status='active' AND c.transaction_to='' AND COALESCE(c.event_id,'')=''
      ORDER BY ev.created_at DESC, ev.message_id LIMIT 3`);
    for (const fact of pack.facts) {
      if (fact.eventId || !fact.id) continue;
      for (const { id } of ids.all(fact.id, legacy.userId, legacy.agentId, legacy.storyId, legacy.branchId)) {
        if (selected.has(id) || isMessageSourceSuppressed(id, legacy)) continue;
        const row = scopedMessage(legacy, id);
        if (row?.content.trim()) selected.set(id, { message: { ...row, createdAt: row.created_at }, eventId: '' });
        if (selected.size === 3) break;
      }
      if (selected.size === 3) break;
    }
  }
  if (followup && !selected.has(followup.message.id)) {
    if (selected.size === 3) selected.delete([...selected.keys()].at(-1));
    selected.set(followup.message.id, { message: followup.message, eventId: '' });
  }
  const sources = [...selected.values()].map(({ message, eventId }) => {
    const chars = Array.from(message.content.trim());
    return { eventId, quote: chars.length > 240 ? chars.slice(0, 239).join('') + '…' : chars.join(''),
      speaker: message.role, observedAt: message.createdAt };
  });
  return { ...pack, sources, followups: followup ? [{ text: followup.text }] : [] };
}
