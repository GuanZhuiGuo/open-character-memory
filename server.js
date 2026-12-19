import { platformEnabled, platformPrincipal, platformLoginUrl, platformWorkspaceRequest, platformWorkspaceShell, protectPlatformRequest } from './lib/platform.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  chat, createConversation, DEFAULT_LONG_TERM_MEMORY_UPDATE_INTERVAL_TURNS,
  extractConversationMemoryNow, getConversationMemoryExtractionStatus,
  getConversationMessages, listConversations, MAIN_MODEL_MESSAGE_LIMIT,
  replayTraceWithoutShortTermMemory
} from './lib/agent.js';
import {
  answerArchitectureQuestion, getArchitectureIndexStatus, SYSTEM_VERSION
} from './lib/architecture.js';
import { artifactUploadContract, getArtifact, readArtifactBytes, saveArtifact } from './lib/artifacts.js';
import { getCapabilityRuntimeStatus } from './lib/capabilities.js';
import { config } from './lib/config.js';
import {
  DEFAULT_CONVERSATION_CONTEXT_OPTIONS, ensureConversationContextSchema, getConversationContextStatus
} from './lib/conversation-context.js';
import {
  ensureEntityRepairSchema, getEntityRepairDetails, mergeEntities, splitEntity, replayEntityRepairProjections
} from './lib/entity-repair.js';
import {
  migrateMemoryReviews, listMemoryReviews, getMemoryReview, generateMemoryReview, getMemoryReadiness
} from './lib/memory-review.js';
import {
  ensureMemoryMaintenanceSchema, discoverMaintenanceActivity, getMemoryMaintenanceStatus, getMemoryMaintenancePolicy,
  configureMemoryMaintenanceRuntime,
  enqueueMemoryMaintenance, processMemoryMaintenanceRun,
  applyMemoryMaintenanceCandidate, rejectMemoryMaintenanceCandidate,
  startMemoryMaintenanceWorker, stopMemoryMaintenanceWorker
} from './lib/memory-maintenance.js';
import { db, initializeDatabase } from './lib/db.js';
import {
  cancelDeepAgentRun, createDeepAgentRun, decideDeepAgentApproval, getDeepAgentRun,
  getDeepAgentRuntimeStatus, listDeepAgentRuns, resolveDeepAgentReconciliation,
  startDeepAgentWorker, stopDeepAgentWorker
} from './lib/deep-agent-runtime.js';
import {
  flushGraphProjectionOutbox, getGraphStoreStatus, initializeGraphStore, projectGraphScope
} from './lib/graph-store.js';
import { rebuildMemoryViews } from './lib/memory-views.js';
import { getAgentRuntimeStatus } from './lib/pi-runtime.js';
import { closeSandboxRuntime, getSandboxRuntimeStatus } from './lib/sandbox-runtime.js';
import { getSubagentRuntimeStatus } from './lib/subagent-runtime.js';
import { checkModelHealth, configuredModels } from './lib/providers/index.js';
import { getReleaseNotes } from './lib/releases.js';
import {
  CORE_RELATION_FAMILIES, ENTITY_TYPE_ONTOLOGY, EVENT_OPERATIONS,
  EXTRACTION_CONTEXT_MAX_MESSAGES, EXTRACTION_CONTEXT_MAX_TURNS, EXTRACTION_INTERVAL_MAX_TURNS,
  assessMemoryAnswerability, formatRetrievedMemory,
  getEventExtractionProfile, getExtractionPromptContract, getRetrievalProfile, listEvents,
  listGraph, listMemoryForAdmin, listMemorySchemas, RELATIONSHIP_STAGE_THRESHOLDS,
  retrieveMemory, setMemoryValue
} from './lib/memory.js';
import {
  expandMemory, forgetMemory, getMemoryJob, getMemoryServiceCapabilities, mutateMemory,
  observeMemory, recallMemory, startMemoryJobWorker, stopMemoryJobWorker
} from './lib/memory-service.js';
import { bindCompanionMemory, companionMemoryLibrary, companionRecall, isCompanionMemoryDelegation, validateCompanionMemoryScope } from './lib/platform-companion-memory.js';
import { getTrace, listTraces } from './lib/trace.js';
import { parseSkillPackage } from './lib/skill-package.js';
import { listPlots, listProps, listTools, listTriggers } from './lib/triggers.js';
import { hash, json, nowIso, parseJson, safeText, uid } from './lib/utils.js';
import { createZip } from './lib/zip.js';

initializeDatabase();
ensureConversationContextSchema();
ensureEntityRepairSchema();
migrateMemoryReviews();
ensureMemoryMaintenanceSchema();
if (process.env.PLATFORM_ENABLED === 'true') {
  const { capturePlatformJob, hasPlatformJob, withPlatformJob } = await import('./lib/platform.js');
  const jobKey = (scope) => `maintenance:${JSON.stringify([
    scope.tenantId, scope.subjectId, scope.agentId, scope.spaceId, scope.branchId
  ])}`;
  configureMemoryMaintenanceRuntime({
    capture: (scope) => capturePlatformJob(jobKey(scope)),
    canRun: (scope) => hasPlatformJob(jobKey(scope)),
    run: (scope, callback) => withPlatformJob(jobKey(scope), callback)
  });
}
await initializeGraphStore();

const projectDir = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(projectDir, 'public');
const vendorFiles = new Map([
  ['/vendor/marked.umd.js', path.join(projectDir, 'node_modules/marked/lib/marked.umd.js')],
  ['/vendor/purify.min.js', path.join(projectDir, 'node_modules/dompurify/dist/purify.min.js')]
]);
const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.zip': 'application/zip',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};
const ADMIN_SESSION_COOKIE = 'memory_admin_session';
const USER_SESSION_COOKIE = 'memory_user_session';
const ADMIN_SESSION_SECONDS = 12 * 60 * 60;
const USER_SESSION_SECONDS = 7 * 24 * 60 * 60;
const CHAT_MESSAGE_MAX_CHARACTERS = 1000;
const REGISTRATION_USER_LIMIT = 15;
const PROP_UPLOAD_MAX_BYTES = 5 * 1024 * 1024;

class HttpError extends Error {
  constructor(status, message, code = 'REQUEST_FAILED', details = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function sendJson(response, status, payload, headers = {}) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers
  });
  response.end(JSON.stringify(payload));
}

function beginNdjson(response) {
  response.writeHead(200, {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
    'X-Accel-Buffering': 'no',
    'X-Content-Type-Options': 'nosniff'
  });
  response.flushHeaders?.();
}

function writeNdjson(response, payload) {
  if (response.destroyed || response.writableEnded) return false;
  try {
    return response.write(`${JSON.stringify(payload)}\n`);
  } catch {
    return false;
  }
}

function sendBuffer(response, status, buffer, contentType, filename) {
  const originalName = String(filename || 'download');
  const asciiName = originalName.replace(/[^a-zA-Z0-9._-]/g, '_') || 'download';
  response.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': buffer.length,
    'Content-Disposition': `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(originalName)}`,
    'Cache-Control': 'private, max-age=300',
    'X-Content-Type-Options': 'nosniff'
  });
  response.end(buffer);
}

function parseCookies(request) {
  const cookies = {};
  for (const part of String(request.headers.cookie || '').split(';')) {
    const index = part.indexOf('=');
    if (index < 1) continue;
    cookies[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
  }
  return cookies;
}

function cookieHeader(name, value, maxAge) {
  return `${name}=${encodeURIComponent(value)}; Path=${config.basePath || '/'}; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`;
}

function clearAuthCookies() {
  return [
    cookieHeader(ADMIN_SESSION_COOKIE, '', 0),
    cookieHeader(USER_SESSION_COOKIE, '', 0)
  ];
}

function passwordDigest(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

function verifyPassword(password, account) {
  const supplied = Buffer.from(passwordDigest(password, account.password_salt), 'hex');
  const expected = Buffer.from(account.password_hash, 'hex');
  return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
}

function normalizeUsername(value) {
  const username = safeText(value, 32).trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{2,31}$/.test(username)) {
    throw new HttpError(400, '登录名需为 3-32 位小写字母、数字、点、下划线或短横线', 'INVALID_USERNAME');
  }
  return username;
}

function validatePassword(value) {
  const password = String(value || '');
  if (password.length < 8 || password.length > 128) {
    throw new HttpError(400, '密码长度需为 8-128 个字符', 'INVALID_PASSWORD');
  }
  return password;
}

function sessionExpiry(seconds) {
  return new Date(Date.now() + seconds * 1000).toISOString();
}

function createUserSession(userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  const timestamp = nowIso();
  const expiresAt = sessionExpiry(USER_SESSION_SECONDS);
  db.prepare('DELETE FROM user_sessions WHERE expires_at <= ?').run(timestamp);
  db.prepare('INSERT INTO user_sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
    .run(hash(token), userId, expiresAt, timestamp);
  return { token, expiresAt };
}

function publicUser(row) {
  return row ? {
    id: row.id || row.user_id,
    name: row.name,
    display_name: row.display_name,
    avatar_color: row.avatar_color,
    status: row.status
  } : null;
}

function getMemoryServicePrincipal(request) {
  if (platformEnabled()) return null;
  const configuredKey = config.memoryService?.apiKey || '';
  const authorization = String(request.headers.authorization || '');
  if (!configuredKey || !authorization.startsWith('Bearer ')) return null;
  const supplied = crypto.createHash('sha256').update(authorization.slice(7).trim()).digest();
  const expected = crypto.createHash('sha256').update(configuredKey).digest();
  if (!crypto.timingSafeEqual(supplied, expected)) return null;
  return {
    role: 'service',
    userId: null,
    tenantId: config.memoryService.tenantId,
    displayName: 'Memory Service'
  };
}

function getPrincipal(request) {
  if (platformEnabled()) return platformPrincipal(db, request);
  const servicePrincipal = getMemoryServicePrincipal(request);
  if (servicePrincipal) return servicePrincipal;
  const cookies = parseCookies(request);
  const adminToken = cookies[ADMIN_SESSION_COOKIE];
  if (adminToken) {
    const session = db.prepare('SELECT * FROM admin_sessions WHERE token_hash = ?').get(hash(adminToken));
    if (session && new Date(session.expires_at).getTime() > Date.now()) {
      return { role: 'admin', userId: null, displayName: '管理员' };
    }
  }
  const userToken = cookies[USER_SESSION_COOKIE];
  if (!userToken) return null;
  const row = db.prepare(`SELECT us.expires_at, ua.username, u.*
    FROM user_sessions us
    JOIN user_accounts ua ON ua.user_id = us.user_id
    JOIN users u ON u.id = us.user_id
    WHERE us.token_hash = ? AND u.status = 'active'`).get(hash(userToken));
  if (!row || new Date(row.expires_at).getTime() <= Date.now()) return null;
  return {
    role: 'user',
    userId: row.id,
    username: row.username,
    displayName: row.display_name,
    user: publicUser(row)
  };
}

function requirePrincipal(request, response) {
  const principal = getPrincipal(request);
  if (principal) return principal;
  sendJson(response, 401, { error: '请先登录', code: 'AUTH_REQUIRED' });
  return null;
}

function requireAdminPrincipal(principal, response) {
  if (principal.role === 'admin') return true;
  sendJson(response, 403, { error: '该功能仅管理员可用', code: 'ADMIN_REQUIRED' });
  return false;
}

function requireMemoryWriterPrincipal(principal, response) {
  if (['admin', 'service'].includes(principal.role)) return true;
  sendJson(response, 403, { error: '记忆确定性写入仅允许管理员或受信服务', code: 'MEMORY_WRITER_REQUIRED' });
  return false;
}

function assertUserAccess(principal, requestedUserId) {
  const userId = safeText(requestedUserId, 100).trim();
  if (!userId) throw new HttpError(400, '缺少用户作用域', 'USER_SCOPE_REQUIRED');
  if ((principal.role === 'user' || principal.platformDelegated) && principal.userId !== userId) {
    throw new HttpError(403, '无权访问其他用户的记忆或数据', 'USER_SCOPE_FORBIDDEN');
  }
  return userId;
}

function userMayAccessRoute(pathname, method) {
  if (pathname === '/api/memory/maintenance' && method === 'GET') return true;
  if (pathname === '/api/memory/maintenance/run' && method === 'POST') return true;
  if (/^\/api\/memory\/maintenance\/proposals\/[^/]+\/decision$/.test(pathname) && method === 'POST') return true;
  if (pathname === '/api/memory/reviews' && ['GET', 'POST'].includes(method)) return true;
  if (pathname === '/api/memory/readiness' && method === 'GET') return true;
  if (/^\/api\/memory\/reviews\/[^/]+$/.test(pathname) && method === 'GET') return true;
  if (/^\/api\/memory\/entities\/[^/]+\/repair$/.test(pathname) && method === 'GET') return true;
  if (['/api/memory/entities/merge', '/api/memory/entities/split'].includes(pathname) && method === 'POST') return true;
  if (/^\/api\/conversations\/[^/]+\/context$/.test(pathname) && method === 'GET') return true;
  if (pathname === '/v1/memory/capabilities' && method === 'GET') return true;
  if (['/v1/memory/bind', '/v1/memory/observe', '/v1/memory/recall', '/v1/memory/expand', '/v1/memory/library'].includes(pathname)
    && method === 'POST') return true;
  if (/^\/v1\/memory\/jobs\/[^/]+$/.test(pathname) && method === 'GET') return true;
  if (pathname === '/api/conversations' && ['GET', 'POST'].includes(method)) return true;
  if (pathname === '/api/chat' && method === 'POST') return true;
  if (pathname === '/api/artifacts/upload' && method === 'POST') return true;
  if (/^\/api\/conversations\/[^/]+\/memory-extraction$/.test(pathname)
    && ['GET', 'POST'].includes(method)) return true;
  if (pathname === '/api/feedback' && method === 'POST') return true;
  if (/^\/api\/traces\/[^/]+\/replay-no-short-term$/.test(pathname) && method === 'POST') return true;
  if (pathname === '/api/deep-agent/runs' && ['GET', 'POST'].includes(method)) return true;
  if (/^\/api\/deep-agent\/runs\/[^/]+(?:\/cancel)?$/.test(pathname) && ['GET', 'POST'].includes(method)) return true;
  if (/^\/api\/deep-agent\/approvals\/[^/]+\/decision$/.test(pathname) && method === 'POST') return true;
  if (['/api/memory/retrieval-test', '/api/architecture/ask', '/api/admin/health/models', '/api/admin/health/ark'].includes(pathname)
    && method === 'POST') return true;
  if (method !== 'GET') return false;
  if ([
    '/api/bootstrap', '/api/platform/resources', '/api/agents', '/api/scenes', '/api/memory/schemas', '/api/memory/values',
    '/api/memory/history', '/api/memory/graph', '/api/memory/events', '/api/plots', '/api/triggers',
    '/api/tools', '/api/props', '/api/traces', '/api/architecture/overview', '/api/artifacts/contract'
  ].includes(pathname)) return true;
  return /^\/api\/conversations\/[^/]+$/.test(pathname)
    || /^\/api\/artifacts\/[^/]+\/download$/.test(pathname)
    || /^\/api\/props\/templates\/(skill\.zip|mcp\.json)$/.test(pathname)
    || /^\/api\/scenes\/[^/]+\/(retrieval-profile|event-extraction-profile|extraction-contract)$/.test(pathname)
    || /^\/api\/traces\/[^/]+$/.test(pathname);
}

async function readBody(request, maxBytes = 2_000_000) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw new Error(`请求体超过 ${Math.ceil(maxBytes / 1_000_000)}MB 限制`);
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('请求体不是合法 JSON');
  }
}

function queryScope(url) {
  return {
    userId: url.searchParams.get('user_id') || '',
    agentId: url.searchParams.get('agent_id') || '',
    storyId: url.searchParams.get('story_id') || 'main_story',
    branchId: url.searchParams.get('branch_id') || 'main'
  };
}

function memoryScopeWithAccess(principal, scope = {}) {
  const subjectId = scope.subjectId ?? scope.subject_id ?? scope.userId ?? scope.user_id;
  const normalized = {
    ...scope,
    tenantId: scope.tenantId ?? scope.tenant_id ?? config.memoryService.tenantId,
    subjectId: assertUserAccess(principal, subjectId),
    agentId: scope.agentId ?? scope.agent_id ?? '',
    spaceId: scope.spaceId ?? scope.space_id ?? scope.storyId ?? scope.story_id ?? 'main_story',
    branchId: scope.branchId ?? scope.branch_id ?? 'main'
  };
  if (isCompanionMemoryDelegation(principal)) return validateCompanionMemoryScope(principal, normalized);
  if (principal.platformDelegated) {
    const purpose = normalized.agentId === 'edu-learning' ? 'learning' : normalized.agentId === 'edu-authoring' ? 'authoring' : null;
    if (principal.delegationSource !== 'education' || normalized.tenantId !== config.memoryService.tenantId
        || !purpose || typeof normalized.spaceId !== 'string'
        || !new RegExp('^' + purpose + '-[a-f0-9]{24}$').test(normalized.spaceId) || normalized.branchId !== 'main') {
      throw new HttpError(403, '教育记忆作用域不在委托范围内', 'MEMORY_DELEGATION_SCOPE_FORBIDDEN');
    }
    validateEducationMemoryAgent(normalized);
    // Drop aliases and unrecognized scope fields after canonical validation.
    return Object.fromEntries(['tenantId','subjectId','agentId','spaceId','branchId'].map(key => [key, normalized[key]]));
  }
  return normalized;
}

function validateEducationMemoryAgent(scope, required = false) {
  const agent = db.prepare('SELECT * FROM agents WHERE id=?').get(scope.agentId);
  if (!agent && !required) return null;
  const purpose = scope.agentId === 'edu-learning' ? 'learning' : 'authoring';
  const stored = (parseJson(agent?.fixed_attributes_json, {}) || {}).platformManagedMemory;
  if (!agent || agent.scene_id !== 'scene_education' || agent.scenario_type !== 'education' || agent.enabled !== 1
      || !stored || stored.sourceService !== 'education' || stored.purpose !== purpose || stored.schemaVersion !== 1) {
    throw new HttpError(409, '教育记忆角色标识已有其他用途或已停用', 'MEMORY_EDUCATION_AGENT_CONFLICT');
  }
  return agent;
}

function bindEducationMemory(principal, scope) {
  if (!principal.platformDelegated || principal.delegationSource !== 'education') {
    throw new HttpError(403, '教育记忆绑定需要受限平台委托', 'MEMORY_DELEGATION_REQUIRED');
  }
  const purpose = scope.agentId === 'edu-learning' ? 'learning' : 'authoring';
  const marker = { sourceService:'education', purpose, schemaVersion:1 };
  const timestamp = nowIso();
  db.prepare(`INSERT OR IGNORE INTO agents(id,name,scene_id,scenario_type,description,system_prompt,
    greeting,avatar_color,enabled,fixed_attributes_json,created_at,updated_at)
    VALUES(?,?,'scene_education','education',?,?,'','#7c3aed',1,?,?,?)`).run(scope.agentId,
      purpose === 'learning' ? '教育学习记忆' : '教育备课记忆',
      purpose === 'learning' ? '当前平台用户的学习偏好、知识掌握与稳定错因。' : '当前平台用户的备课偏好、课程目标与内容设计约束。',
      purpose === 'learning' ? '围绕当前用户的学习记录维护有证据的教育记忆，区分知识掌握、学习偏好与待确认信息。' : '围绕当前用户的备课记录维护有证据的教学设计记忆，区分课程目标、素材约束与待确认信息。',
      JSON.stringify({ platformManagedMemory:marker }), timestamp, timestamp);
  const agent = validateEducationMemoryAgent(scope, true);
  return { bound:true, scope, agent:{ id:agent.id, sceneId:agent.scene_id } };
}

function memoryScopeFromQuery(principal, searchParams) {
  return memoryScopeWithAccess(principal, {
    tenantId: searchParams.get('tenant_id') || config.memoryService.tenantId,
    subjectId: searchParams.get('subject_id') || searchParams.get('user_id') || '',
    agentId: searchParams.get('agent_id') || '',
    spaceId: searchParams.get('space_id') || searchParams.get('story_id') || 'main_story',
    branchId: searchParams.get('branch_id') || 'main',
    ...(isCompanionMemoryDelegation(principal) ? { roleId: searchParams.get('role_id') || '' } : {})
  });
}

function decodeRows(rows, fields) {
  return rows.map((row) => {
    const output = { ...row };
    for (const field of fields) output[field.replace(/_json$/, '')] = parseJson(row[field]);
    return output;
  });
}

function updateAgent(id, body) {
  const current = db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  if (!current) throw new Error('角色不存在');
  const sceneId = body.scene_id || current.scene_id || 'scene_companion';
  const scene = db.prepare('SELECT * FROM scenes WHERE id = ? AND enabled = 1').get(sceneId);
  if (!scene) throw new Error('角色必须归属于一个有效场景');
  const rawAttributes = body.fixed_attributes ?? parseJson(current.fixed_attributes_json, {});
  if (!rawAttributes || typeof rawAttributes !== 'object' || Array.isArray(rawAttributes)) {
    throw new Error('角色固定属性必须是键值对象');
  }
  const fixedAttributes = {};
  for (const [rawKey, rawValue] of Object.entries(rawAttributes).slice(0, 30)) {
    const key = safeText(rawKey, 60).trim();
    const value = safeText(rawValue, 600).trim();
    if (key && value) fixedAttributes[key] = value;
  }
  const nextProfile = {
    name: safeText(body.name ?? current.name, 80),
    sceneId: scene.id,
    scenarioType: scene.scenario_type,
    description: safeText(body.description ?? current.description, 500),
    systemPrompt: safeText(body.system_prompt ?? current.system_prompt, 30000),
    greeting: safeText(body.greeting ?? current.greeting, 1000),
    fixedAttributes
  };
  const currentAttributes = parseJson(current.fixed_attributes_json, {}) || {};
  const changedProtectedFields = [
    nextProfile.name !== current.name ? '角色名称' : '',
    nextProfile.sceneId !== current.scene_id ? '所属场景' : '',
    nextProfile.systemPrompt !== current.system_prompt ? '核心人设提示词' : '',
    json(fixedAttributes) !== json(currentAttributes) ? '角色固定属性' : ''
  ].filter(Boolean);
  const impact = changedProtectedFields.length ? {
    conversations: Number(db.prepare('SELECT COUNT(*) AS count FROM conversations WHERE agent_id = ?').get(id).count),
    events: Number(db.prepare('SELECT COUNT(*) AS count FROM events WHERE agent_id = ?').get(id).count),
    claims: Number(db.prepare('SELECT COUNT(*) AS count FROM claims WHERE agent_id = ?').get(id).count),
    structuredMemories: Number(db.prepare("SELECT COUNT(*) AS count FROM memory_values WHERE agent_id = ? AND status = 'active'").get(id).count)
  } : { conversations: 0, events: 0, claims: 0, structuredMemories: 0 };
  const affectedMemoryCount = impact.events + impact.claims + impact.structuredMemories;
  if (changedProtectedFields.length && (affectedMemoryCount || impact.conversations)
    && body.confirm_profile_change !== true) {
    throw new HttpError(
      409,
      '修改角色核心人设可能与已经产生的记忆和共同剧情矛盾，需要二次确认',
      'ROLE_PROFILE_CHANGE_CONFIRMATION_REQUIRED',
      { changedFields: changedProtectedFields, ...impact, currentVersion: Number(current.profile_version || 1) }
    );
  }
  const timestamp = nowIso();
  const nextVersion = changedProtectedFields.length ? Number(current.profile_version || 1) + 1 : Number(current.profile_version || 1);
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`UPDATE agents SET name = ?, scene_id = ?, scenario_type = ?, description = ?, system_prompt = ?,
      greeting = ?, avatar_color = ?, enabled = ?, fixed_attributes_json = ?, profile_version = ?, updated_at = ? WHERE id = ?`)
      .run(
        nextProfile.name, nextProfile.sceneId, nextProfile.scenarioType,
        nextProfile.description, nextProfile.systemPrompt, nextProfile.greeting,
        body.avatar_color || current.avatar_color,
        body.enabled === undefined ? current.enabled : Number(Boolean(body.enabled)),
        json(fixedAttributes), nextVersion, timestamp, id
      );
    if (changedProtectedFields.length) {
      db.prepare(`INSERT INTO agent_profile_history
        (id, agent_id, old_profile_json, new_profile_json, affected_memory_count,
         warning_acknowledged, version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
        uid('agent_profile'), id, json({
          name: current.name,
          sceneId: current.scene_id,
          scenarioType: current.scenario_type,
          systemPrompt: current.system_prompt,
          fixedAttributes: currentAttributes
        }), json(nextProfile), affectedMemoryCount, Number(Boolean(body.confirm_profile_change)), nextVersion, timestamp
      );
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
}

function createAgent(body) {
  const scene = db.prepare('SELECT * FROM scenes WHERE id = ? AND enabled = 1').get(body.scene_id);
  if (!scene) throw new Error('请选择一个有效场景');
  const name = safeText(body.name, 80).trim();
  const systemPrompt = safeText(body.system_prompt, 30000).trim();
  if (!name || !systemPrompt) throw new Error('角色名称和核心人设提示词不能为空');
  const id = uid('agent');
  const timestamp = nowIso();
  const attributes = body.fixed_attributes && typeof body.fixed_attributes === 'object'
    ? body.fixed_attributes : {};
  db.prepare(`INSERT INTO agents
    (id, name, scene_id, scenario_type, description, system_prompt, greeting, avatar_color,
     enabled, fixed_attributes_json, profile_version, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 1, ?, ?)`)
    .run(
      id, name, scene.id, scene.scenario_type, safeText(body.description, 500), systemPrompt,
      safeText(body.greeting || '你来了。今天想从哪里聊起？', 1000),
      /^#[0-9a-f]{6}$/i.test(body.avatar_color || '') ? body.avatar_color : '#2563eb',
      json(attributes), timestamp, timestamp
    );
  return db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
}

function createScene(body) {
  const name = safeText(body.name, 80).trim();
  if (!name) throw new Error('场景名称不能为空');
  const id = uid('scene');
  const scenarioType = `custom_${id.replace(/[^a-z0-9]/gi, '').slice(-18).toLowerCase()}`;
  const timestamp = nowIso();
  const icon = /^[a-z0-9-]{2,40}$/i.test(body.icon || '') ? body.icon : 'sparkles';
  const accentColor = /^#[0-9a-f]{6}$/i.test(body.accent_color || '') ? body.accent_color : '#2563eb';
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`INSERT INTO scenes
      (id, name, scenario_type, description, icon, accent_color, enabled, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`)
      .run(id, name, scenarioType, safeText(body.description, 1000), icon, accentColor, timestamp, timestamp);
    db.prepare(`INSERT INTO memory_profiles
      (id, scene_id, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(uid('profile'), id, `${name}记忆设置`, `维护${name}中的固定规则、当前状态与长期事件。`, timestamp, timestamp);
    db.prepare(`INSERT INTO event_extraction_profiles
      (id, scene_id, name, enabled, execution_mode, trigger_point, extraction_interval_turns,
       context_turns, include_assistant, max_events_per_turn, min_importance,
       allowed_event_types_json, update_signals_json, event_instruction, entity_instruction,
       relation_instruction, custom_rules, created_at, updated_at)
      VALUES (?, ?, ?, 1, 'blocking_after_assistant', 'after_every_x_assistant_messages_persisted',
        ?, 2, 1, 3, 0.35, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        uid('extraction'), id, `${name}长期记忆抽取`, DEFAULT_LONG_TERM_MEMORY_UPDATE_INTERVAL_TURNS,
        json(['episode', 'promise', 'relationship', 'plot']),
        json(['改为', '取消', '作废', '确认', '现在', '以后']),
        '抽取对后续对话有复用价值的经历、约定、关系节点与剧情进展；忽略寒暄和一次性噪声。',
        '实体必须来自被接受的事件，统一人名、地点、物品与剧情对象的别名。',
        '关系边必须有事件证据；可变化事实写为带版本的声明，不覆盖原始证据。',
        '区分用户事实、角色言行与共同故事；角色单方生成的内容不得自动升级为已确认事实。',
        timestamp, timestamp
      );
    db.prepare(`INSERT INTO retrieval_profiles
      (id, scene_id, name, vector_enabled, keyword_enabled, graph_enabled, intent_filter_enabled,
       min_similarity, min_keyword_score, event_top_k, claim_top_k, edge_top_k,
       vector_weight, keyword_weight, importance_weight, recency_weight, recency_half_life_days,
       catalog_min_similarity, vector_only_min_similarity, planner_enabled, planner_max_candidates,
       corrective_planner_enabled, planner_max_follow_up_queries, agent_memory_tools_enabled,
       agent_memory_max_calls, agent_memory_max_queries, graph_hops, granularity_enabled,
       granularity_router_mode, granularity_ab_percent, granularity_score_weight,
       association_enabled, association_min_similarity, association_max_degree, ppr_enabled,
       ppr_damping, ppr_iterations, ppr_top_k, ppr_score_weight,
       context_filter_mode, context_filter_min_candidates, context_filter_min_keep,
       created_at, updated_at)
      VALUES (?, ?, ?, 1, 1, 1, 1, 0.42, 0.08, 4, 20, 20, 0.70, 0.16, 0.10, 0.04,
        30, 0.28, 0.42, 1, 12, 1, 2, 1, 2, 3, 1, 1, 'shadow', 50, 0.35,
        1, 0.50, 6, 1, 0.85, 12, 8, 0.15, 'shadow', 2, 1, ?, ?)`)
      .run(uid('retrieval'), id, `${name}混合召回`, timestamp, timestamp);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return listScenes().find((scene) => scene.id === id);
}

function normalizePropKey(value) {
  const key = safeText(value, 60).trim().toLowerCase();
  if (!/^[a-z][a-z0-9_-]{2,59}$/.test(key)) {
    throw new Error('道具 Key 需为 3-60 位小写字母、数字、下划线或短横线，并以字母开头');
  }
  return key;
}

function containsInlineSecret(value, parentKey = '') {
  if (Array.isArray(value)) return value.some((item) => containsInlineSecret(item, parentKey));
  if (value && typeof value === 'object') {
    return Object.entries(value).some(([key, item]) => containsInlineSecret(item, key));
  }
  if (typeof value !== 'string') return false;
  const secretKey = /^(api[_-]?key|access[_-]?token|token|password|secret|authorization)$/i.test(parentKey);
  if (!secretKey) return /bearer\s+[a-z0-9._-]{12,}/i.test(value);
  const normalized = value.trim();
  if (!normalized || /^(oauth2?|none)$/i.test(normalized)) return false;
  return !/^\$\{secret:[a-z0-9._/-]+\}$/i.test(normalized);
}

function validateMcpManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('MCP JSON 顶层必须是对象');
  }
  if (containsInlineSecret(manifest)) {
    throw new Error('MCP JSON 不允许包含明文密钥，请使用 ${secret:NAME} 或 secret_ref');
  }
  const transport = manifest.server?.transport || manifest.transport || 'streamable_http';
  if (!['streamable_http', 'stdio'].includes(transport)) {
    throw new Error('MCP transport 仅支持 streamable_http 或 stdio 描述');
  }
  const server = manifest.server || manifest;
  if (transport === 'streamable_http') {
    let url;
    try {
      url = new URL(server.url);
    } catch {
      throw new Error('MCP streamable_http 缺少有效 server.url');
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new Error('MCP server.url 仅允许不含账密的 HTTP(S) 地址');
    }
  } else if (!String(server.command || '').trim()) {
    throw new Error('MCP stdio 缺少 server.command');
  }
  if (!Array.isArray(manifest.allowed_tools) || !manifest.allowed_tools.length) {
    throw new Error('MCP 必须配置非空 allowed_tools 白名单');
  }
  return manifest;
}

function publicProp(row) {
  return {
    id: row.id,
    agent_id: row.agent_id,
    key: row.key,
    name: row.name,
    description: row.description,
    package_type: row.package_type,
    manifest: parseJson(row.manifest_json, {}),
    file_name: row.file_name,
    content_hash: row.content_hash,
    version: row.version,
    status: row.status,
    risk_level: row.risk_level,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

function saveProp(body, id = null) {
  const current = id ? db.prepare('SELECT * FROM capability_props WHERE id = ?').get(id) : null;
  if (id && !current) throw new Error('道具不存在');
  const agentId = body.agent_id || current?.agent_id;
  if (!db.prepare('SELECT 1 FROM agents WHERE id = ?').get(agentId)) throw new Error('请选择有效角色');
  const packageType = body.package_type || current?.package_type;
  if (!['skill_zip', 'mcp_json'].includes(packageType)) throw new Error('道具类型仅支持 Skill ZIP 或 MCP JSON');
  const key = normalizePropKey(body.key || current?.key || '');
  const name = safeText(body.name ?? current?.name, 100).trim();
  if (!name) throw new Error('道具名称不能为空');
  let version = safeText(body.version ?? current?.version ?? '1.0.0', 30) || '1.0.0';
  let manifest = packageType === 'mcp_json'
    ? validateMcpManifest(body.manifest ?? parseJson(current?.manifest_json, {}))
    : (body.manifest ?? parseJson(current?.manifest_json, {}));
  const timestamp = nowIso();
  let fileName = current?.file_name || '';
  let storagePath = current?.storage_path || '';
  let contentHash = current?.content_hash || '';

  if (!current && packageType === 'skill_zip') {
    const encoded = String(body.file_base64 || '');
    const file = Buffer.from(encoded, 'base64');
    if (!encoded || !file.length || file.length > PROP_UPLOAD_MAX_BYTES) {
      throw new Error('请选择不超过 5MB 的 Skill ZIP');
    }
    if (file[0] !== 0x50 || file[1] !== 0x4b) throw new Error('Skill 文件不是有效 ZIP');
    const parsedSkill = parseSkillPackage(file, key);
    if (containsInlineSecret(parsedSkill.manifest)) {
      throw new Error('Skill 清单不允许包含明文密钥，请使用 ${secret:NAME}');
    }
    manifest = parsedSkill.manifest;
    version = parsedSkill.manifest.version;
    const uploadDir = path.join(config.rootDir, 'data', 'uploads', 'props');
    fs.mkdirSync(uploadDir, { recursive: true });
    fileName = safeText(body.file_name || `${key}.zip`, 120).replace(/[^a-z0-9._-]/gi, '_');
    storagePath = path.join(uploadDir, `${uid('skill')}.zip`);
    fs.writeFileSync(storagePath, file, { mode: 0o600 });
    contentHash = crypto.createHash('sha256').update(file).digest('hex');
  } else if (!current && packageType === 'mcp_json') {
    fileName = safeText(body.file_name || `${key}.mcp.json`, 120).replace(/[^a-z0-9._-]/gi, '_');
    contentHash = crypto.createHash('sha256').update(json(manifest)).digest('hex');
  }

  const requestedStatus = body.status ?? current?.status ?? 'draft';
  const status = ['draft', 'enabled', 'disabled'].includes(requestedStatus) ? requestedStatus : 'draft';
  const riskLevel = packageType === 'mcp_json' || manifest?.capabilities?.some?.((item) =>
    ['web_search', 'send_message', 'write_data'].includes(typeof item === 'string' ? item : item.key)) ? 'high' : 'medium';
  const row = {
    id: id || uid('prop'), agentId, key, name,
    description: safeText(body.description ?? current?.description ?? '', 1000),
    packageType, manifestJson: json(manifest || {}), fileName, storagePath, contentHash,
    version, status: current ? status : 'draft', riskLevel
  };
  if (current) {
    db.prepare(`UPDATE capability_props SET agent_id = ?, key = ?, name = ?, description = ?,
      manifest_json = ?, version = ?, status = ?, risk_level = ?, updated_at = ? WHERE id = ?`)
      .run(row.agentId, row.key, row.name, row.description, row.manifestJson, row.version,
        row.status, row.riskLevel, timestamp, row.id);
  } else {
    db.prepare(`INSERT INTO capability_props
      (id, agent_id, key, name, description, package_type, manifest_json, file_name,
       storage_path, content_hash, version, status, risk_level, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(row.id, row.agentId, row.key, row.name, row.description, row.packageType,
        row.manifestJson, row.fileName, row.storagePath, row.contentHash, row.version,
        row.status, row.riskLevel, timestamp, timestamp);
  }
  return publicProp(db.prepare('SELECT * FROM capability_props WHERE id = ?').get(row.id));
}

function skillTemplateZip() {
  const manifest = {
    schema_version: 'memory-agent.skill/v1',
    key: 'send_voice_letter',
    name: '语音信笺',
    version: '1.0.0',
    capabilities: [{ key: 'send_audio', risk: 'external_side_effect', confirmation: 'each_call' }],
    entry: 'SKILL.md',
    tools: [{
      name: 'compose_voice_letter',
      description: '根据用户要求生成一份可交给语音服务的信笺文本。',
      input_schema: {
        type: 'object',
        properties: { message: { type: 'string', description: '信笺正文' } },
        required: ['message']
      },
      execution: { type: 'template', template: '语音信笺文本已准备：{{message}}' },
      confirmation: 'none',
      read_only: true
    }]
  };
  return createZip([
    { name: 'skill.json', content: `${JSON.stringify(manifest, null, 2)}\n` },
    { name: 'SKILL.md', content: '# 语音信笺\n\n先理解用户想表达的情绪，再使用 compose_voice_letter 生成简短、自然的信笺文本。不得声称真实音频已发送，除非后续语音服务返回成功回执。\n' }
  ]);
}

function mcpTemplateBuffer() {
  return Buffer.from(`${JSON.stringify({
    schema_version: 'memory-agent.mcp/v1',
    key: 'travel_search',
    name: '旅途查找',
    version: '1.0.0',
    server: {
      transport: 'streamable_http',
      url: 'https://mcp.example.com/mcp',
      authorization: { type: 'oauth2', secret_ref: '${secret:MCP_TRAVEL_TOKEN}' }
    },
    allowed_tools: ['search_places'],
    approval: 'each_call'
  }, null, 2)}\n`, 'utf8');
}

function listScenes() {
  return db.prepare(`SELECT s.*, mp.id AS memory_profile_id, mp.name AS memory_profile_name,
    mp.description AS memory_profile_description, rp.id AS retrieval_profile_id,
    rp.name AS retrieval_profile_name, rp.min_similarity AS retrieval_min_similarity,
    rp.event_top_k AS retrieval_event_top_k,
    ep.id AS event_extraction_profile_id, ep.name AS event_extraction_profile_name,
    ep.enabled AS event_extraction_enabled, ep.context_turns AS event_extraction_context_turns,
    ep.extraction_interval_turns AS event_extraction_interval_turns,
    (SELECT COUNT(*) FROM agents a WHERE a.scene_id = s.id AND a.enabled = 1) AS character_count,
    (SELECT COUNT(*) FROM memory_schemas ms
      WHERE ms.enabled = 1 AND (ms.scenario_type = 'all' OR ms.scenario_type = s.scenario_type)) AS field_count,
    (SELECT COUNT(*) FROM memory_schemas ms
      WHERE ms.enabled = 1 AND ms.pinned = 1
        AND (ms.scenario_type = 'all' OR ms.scenario_type = s.scenario_type)) AS pinned_count
    FROM scenes s
    JOIN memory_profiles mp ON mp.scene_id = s.id
    JOIN retrieval_profiles rp ON rp.scene_id = s.id
    JOIN event_extraction_profiles ep ON ep.scene_id = s.id
    WHERE s.enabled = 1
    ORDER BY s.created_at, s.name`).all();
}

function architectureOverview(sceneId) {
  const scene = db.prepare('SELECT * FROM scenes WHERE id = ? AND enabled = 1').get(sceneId)
    || db.prepare('SELECT * FROM scenes WHERE enabled = 1 ORDER BY created_at LIMIT 1').get();
  if (!scene) throw new Error('没有可用场景');
  const extraction = getEventExtractionProfile(scene.id);
  const retrieval = getRetrievalProfile(scene.id);
  const intimacySchema = db.prepare("SELECT constraints_json FROM memory_schemas WHERE key = 'relationship.intimacy'").get();
  const intimacyConstraints = parseJson(intimacySchema?.constraints_json, {});
  const extractionTurns = Number(extraction?.context_turns || 0);
  const extractionIntervalTurns = Math.max(
    1,
    Number(extraction?.extraction_interval_turns || DEFAULT_LONG_TERM_MEMORY_UPDATE_INTERVAL_TURNS)
  );
  const conversationContext = {
    rollingSummaryEnabled: true,
    tokenThreshold: DEFAULT_CONVERSATION_CONTEXT_OPTIONS.maxContextTokens,
    keepRecentMessages: DEFAULT_CONVERSATION_CONTEXT_OPTIONS.keepRecentMessages,
    summaryMaxTokens: DEFAULT_CONVERSATION_CONTEXT_OPTIONS.maxSummaryTokens,
    sourceMaxTokens: DEFAULT_CONVERSATION_CONTEXT_OPTIONS.maxSourceTokens,
    minBatchMessages: DEFAULT_CONVERSATION_CONTEXT_OPTIONS.minBatchMessages,
    maxPasses: DEFAULT_CONVERSATION_CONTEXT_OPTIONS.maxCompactionPasses,
    budgetUnit: 'estimated_history_tokens',
    trigger: {
      mode: 'before_prompt_when_compactable_history_exists',
      condition: '存在可压缩的完整旧轮次，且待处理消息达到批次门槛或历史上下文超出容量预算',
      tokenEstimate: 'ASCII 字符约 4 字符/token，其他 Unicode 字符约 1.5 token/字符，每条消息另计 6 token',
      budgetIncludes: ['retained_messages', 'summary_with_auxiliary_notice'],
      wholePromptBudgetEnforced: false
    },
    position: {
      after: ['hybrid_memory_retrieval', 'memory_answerability_gate', 'capability_resolution'],
      before: 'prompt_compilation',
      execution: 'awaited_in_chat_request'
    },
    retention: {
      completeTurns: true,
      currentUserMessage: true,
      minimumCompletedExchange: 1,
      recentWindowMayShrinkUnderBudgetPressure: true,
      originalMessagesPreserved: true,
      summaryBoundary: 'after_assistant_message'
    },
    leaseMs: 120_000,
    heartbeatMs: 30_000,
    concurrency: 'per_conversation_process_queue_and_sqlite_lease',
    provenance: {
      scope: ['conversation_id', 'user_id', 'agent_id', 'story_id', 'branch_id'],
      fields: ['coveredMessageIds', 'sourceFingerprint', 'previousSnapshotId', 'model', 'usage'],
      fingerprint: 'sha256_scope_and_source_id_role_content_timestamp',
      sourceChanges: 'invalidate_snapshot_and_rebuild_from_originals',
      commit: 'sqlite_transaction_with_source_fingerprint_and_lease_check'
    },
    failurePolicy: {
      preserveValidPreviousSummary: true,
      preserveAllUncompressedMessages: true,
      failedBatchAdvancesWatermark: false,
      reportBudgetExceeded: true,
      reportRemainingCompactionMessages: true
    },
    skipModes: ['deterministic_grounding', 'no_short_term_memory_replay', 'explicitly_disabled'],
    authority: 'auxiliary_conversation_context',
    writesCanonicalMemory: false,
    currentBehavior: '历史摘要与近期完整对话组成辅助上下文；模型失败保留未压缩原文并报告超预算'
  };
  return {
    scene: { id: scene.id, name: scene.name, scenarioType: scene.scenario_type },
    thresholds: {
      mainModel: {
        messageLimit: MAIN_MODEL_MESSAGE_LIMIT,
        approximateTurns: Math.floor(MAIN_MODEL_MESSAGE_LIMIT / 2),
        unit: 'messages',
        overflowBehavior: '历史对话按容量预算整理为摘要，保留近期完整轮次；原文和摘要水位持久化'
      },
      extraction: {
        intervalTurns: extractionIntervalTurns,
        intervalConfigurableRange: [1, EXTRACTION_INTERVAL_MAX_TURNS],
        alignedWithShortTermMemory: extractionIntervalTurns === Math.floor(MAIN_MODEL_MESSAGE_LIMIT / 2),
        contextTurns: extractionTurns,
        messageLimit: Math.min(EXTRACTION_CONTEXT_MAX_MESSAGES, extractionTurns * 2),
        configurableRange: [1, EXTRACTION_CONTEXT_MAX_TURNS],
        maxEventsPerTurn: Number(extraction?.max_events_per_turn || 0),
        maxEventsPerBatch: Math.min(
          30,
          Number(extraction?.max_events_per_turn || 0) * extractionIntervalTurns
        ),
        maxSemanticClaimsPerBatch: Math.min(40, Math.max(6, extractionIntervalTurns * 5)),
        pipelines: ['event_graph', 'semantic_state'],
        pipelineExecution: 'parallel_then_server_merge',
        semanticEvidenceLevels: ['explicit', 'assistant_utterance', 'accepted', 'inferred'],
        minImportance: Number(extraction?.min_importance || 0),
        includeAssistant: Boolean(extraction?.include_assistant)
      },
      relationship: {
        maxDeltaPerTurn: Number(intimacyConstraints.maxDeltaPerTurn || 5),
        stages: RELATIONSHIP_STAGE_THRESHOLDS
      },
      retrieval: retrieval ? {
        eventTopK: Number(retrieval.event_top_k),
        claimTopK: Number(retrieval.claim_top_k),
        edgeTopK: Number(retrieval.edge_top_k),
        catalogMinSimilarity: Number(retrieval.catalog_min_similarity),
        vectorOnlyMinSimilarity: Number(retrieval.vector_only_min_similarity),
        minSimilarity: Number(retrieval.min_similarity),
        plannerEnabled: Boolean(retrieval.planner_enabled),
        plannerMaxCandidates: Number(retrieval.planner_max_candidates),
        correctivePlannerEnabled: Boolean(retrieval.corrective_planner_enabled),
        plannerMaxFollowUpQueries: Number(retrieval.planner_max_follow_up_queries),
        agentMemoryToolsEnabled: Boolean(retrieval.agent_memory_tools_enabled),
        agentMemoryMaxCalls: Number(retrieval.agent_memory_max_calls),
        agentMemoryMaxQueries: Number(retrieval.agent_memory_max_queries),
        graphHops: Number(retrieval.graph_hops),
        granularity: {
          enabled: Boolean(retrieval.granularity_enabled),
          viewTypes: ['turn', 'event', 'claim', 'episode', 'summary', 'entity_keyword'],
          routerMode: retrieval.granularity_router_mode,
          abPercent: Number(retrieval.granularity_ab_percent),
          scoreWeight: Number(retrieval.granularity_score_weight)
        },
        associationGraph: {
          enabled: Boolean(retrieval.association_enabled),
          minimumSimilarity: Number(retrieval.association_min_similarity),
          maximumDegree: Number(retrieval.association_max_degree),
          method: 'gmm_adaptive'
        },
        personalizedPageRank: {
          enabled: Boolean(retrieval.ppr_enabled),
          damping: Number(retrieval.ppr_damping),
          iterations: Number(retrieval.ppr_iterations),
          topK: Number(retrieval.ppr_top_k),
          scoreWeight: Number(retrieval.ppr_score_weight),
          hardBounds: { maxHops: 2, maxNodes: 240 }
        },
        contextFilter: {
          mode: retrieval.context_filter_mode,
          minimumCandidates: Number(retrieval.context_filter_min_candidates),
          minimumKeep: Number(retrieval.context_filter_min_keep),
          authority: 'LLM 只能从已选事件中提议删除；服务端恢复直接证据、关系证据和时间线成员'
        },
        plannerAuthority: 'Planner 可在零候选时改写查询并搜索当前作用域全部 active 事件；主模型只可调用服务端锁定作用域的只读记忆工具'
      } : null
    },
    memoryOwnership: [
      { key: 'role_profile', label: '角色固定属性', scope: 'agent', injection: 'always' },
      { key: 'user_memory', label: '用户记忆', scope: 'user_agent_story_branch', injection: 'pinned_or_retrieved' },
      { key: 'shared_story', label: '我们的故事', scope: 'user_agent_story_branch', injection: 'retrieved_only' }
    ],
    temporal: {
      model: 'bitemporal',
      validTime: 'valid_from / valid_to：事实在故事世界中何时成立',
      transactionTime: 'transaction_from / transaction_to：系统在何时知道并采用该版本',
      operations: {
        enrich: '原事件仍成立，增加不冲突的细节、声明或关系',
        update: '现实或剧情状态从某时刻发生变化，同时闭合旧有效期与旧认知期',
        supersede: '纠正系统旧认知，只闭合旧认知期并保留原有效期用于回放',
        retract: '撤回当前采用版本，保留历史证据与当时认知'
      },
      queryParameters: ['valid_at', 'known_at']
    },
    graphOntology: {
      entityTypes: ENTITY_TYPE_ONTOLOGY,
      relationModel: 'controlled_core_with_open_extension',
      coreRelationFamilies: CORE_RELATION_FAMILIES,
      eventOperations: EVENT_OPERATIONS,
      concretePredicatePreserved: true,
      queryResolution: ['直接实体指代', '当前用户身份锚点', '关系意图', '图边方向解析', '证据事件展开'],
      sourceOfTruth: 'SQLite',
      projection: 'Neo4j'
    },
    headlessMemory: {
      ...getMemoryServiceCapabilities(),
      apiPrefix: '/v1/memory',
      packages: ['memory-core', 'sdk', 'adapters/generic', 'adapters/pi', 'mcp-server'],
      worker: {
        persistence: 'SQLite memory_jobs',
        delivery: 'at_least_once_attempts',
        exactlyOnce: false,
        distributed: false
      },
      compatibility: '原有 /api/chat、X 轮抽取、剧情、Trace 与历史数据路径保持不变'
    },
    runtime: getAgentRuntimeStatus(),
    capabilities: getCapabilityRuntimeStatus(),
    sandbox: getSandboxRuntimeStatus(),
    subagents: getSubagentRuntimeStatus(),
    deepAgent: getDeepAgentRuntimeStatus(),
    artifactUpload: artifactUploadContract(),
    graphStore: getGraphStoreStatus(),
    compression: conversationContext,
    memoryLifecycle: {
      conversationContext,
      maintenance: {
        ...getMemoryMaintenancePolicy(),
        activityGate: 'unprocessed_completed_dialogue',
        execution: 'background_sqlite_leased_worker',
        output: ['source_linked_topics', 'open_items', 'reviewable_repair_candidates'],
        retrieval: 'fresh_derived_material_via_memory_search',
        canonicalWrites: 'human_confirmed_entity_repair',
        businessTriggers: false
      },
      reviews: {
        periods: ['weekly', 'monthly'],
        generationMode: 'on_demand',
        automaticSchedule: false,
        runsInChatTurn: false,
        dateBounds: {
          calendar: 'UTC_date',
          weekStart: 'monday',
          weekEnd: 'sunday',
          month: 'calendar_month',
          inclusive: true,
          customRange: true,
          customRangeRequiresBothBounds: true,
          maxDays: 367,
          eventDatePriority: ['date_formatted_story_time', 'valid_from', 'created_at']
        },
        topicFilter: {
          optional: true,
          maxCharacters: 160,
          fields: ['title', 'summary'],
          matching: 'NFKC_case_insensitive_substring'
        },
        sourceLimits: { maxEvents: 1000, maxSerializedCharacters: 100000 },
        sources: ['active_events', 'current_event_claims', 'scoped_original_messages'],
        independentClaimsIncluded: false,
        leaseMs: 300000,
        reuse: 'same_scope_period_date_bounds_topic_and_unchanged_sources_unless_force',
        freshness: 'source_version_and_content_fingerprint',
        freshnessChecks: ['on_read', 'before_generation', 'after_generation'],
        stalePolicy: '源事件、声明或原文变化后标记 stale，可按需重新生成',
        failurePolicy: '失败保留已有正文并标记 failed；租约超时后可重新生成',
        statuses: ['empty', 'generating', 'ready', 'stale', 'failed'],
        usableWhen: 'ready_and_fresh_and_not_generating',
        output: 'derived_review_with_source_references',
        writesCanonicalMemory: false
      },
      entityRepair: {
        operations: ['merge', 'split'],
        runsInChatTurn: false,
        scope: ['user_id', 'agent_id', 'story_id', 'branch_id'],
        selection: {
          merge: {
            sourceEntityLimit: 20,
            sameEntityTypeRequired: true,
            survivorRequired: true,
            evidence: 'all_current_references_to_source_entities'
          },
          split: {
            fields: ['eventIds', 'edgeIds', 'claimIds'],
            atLeastOneEvidenceRequired: true,
            perFieldLimit: 200,
            eventSelectionIncludes: 'matching_claims_relations_and_links_in_selected_event',
            individualSelection: 'move_selected_claim_or_edge_and_version_its_event_evidence'
          }
        },
        transaction: {
          mode: 'BEGIN_IMMEDIATE_COMMIT_OR_ROLLBACK',
          includes: ['entity_mapping', 'event_claim_edge_versions', 'audit_receipt', 'graph_outbox'],
          derivedIndexRefresh: 'after_commit'
        },
        history: 'bitemporal_versions',
        versionPolicy: '旧事件、声明和关系关闭 transaction_to，新版本递增并保留 valid 时间与原文证据',
        idempotency: { key: 'scope_and_idempotencyKey', payloadConflictHttpStatus: 409 },
        audit: {
          tables: ['entity_repairs', 'entity_repair_redirects'],
          fields: ['request_json', 'before_json', 'result_json', 'projection_status', 'projection_error'],
          mergeRedirects: true
        },
        rebuild: {
          eventEmbeddings: 'reuse_existing_event_vectors',
          claimEmbeddings: 'recompute_current_repaired_claim_vectors',
          memoryViews: 'six_view_texts_with_canonical_reuse_vectors',
          associations: 'rebuild_affected_event_associations',
          graph: 'queue_scope_projection_outbox',
          completionMeaning: 'derived_indexes_refreshed_and_graph_projection_queued'
        },
        projection: 'replayable',
        retryIntervalMs: 30000,
        retryOnServerStart: true,
        retryScopeLimit: 8,
        recoveryExecution: 'single_web_process_serial_replay',
        failurePolicy: '主记录事务保留；衍生索引失败记录 pending 与错误，后台继续重试'
      },
      readiness: {
        stages: ['saved', 'extraction', 'index', 'searchable'],
        stageDetails: [
          { key: 'saved', label: '原文保存', source: 'source', meaning: '当前作用域聊天消息与外部 observation 消息的保存数量' },
          { key: 'extraction', label: '记忆抽取', source: 'extraction', meaning: '持久任务的等待、运行、失败和重试数量，以及聊天抽取水位后的消息数量' },
          { key: 'index', label: '向量与图索引', source: 'index_and_graph', meaning: '当前有效事件的非空向量覆盖、缺失数量、本地降级向量和图投影待办状态' },
          { key: 'searchable', label: '可检索记录', source: 'index.searchable', meaning: '当前有效事件数量，包含可按词法检索的记录；实际命中还需查询验证' }
        ],
        observedScope: 'user_agent_story_branch',
        vectorCoverageUnit: 'active_event',
        connectionVerified: false,
        indexFailureCount: null,
        knownUnknowns: [
          '向量失败次数尚无持久计数，index.failed 返回 null',
          '配置存在仅表示已配置；该状态接口不调用文本或向量模型验证连接',
          '可检索事件数量不证明某个问题会命中，也不覆盖独立声明和六视图向量的完整性'
        ]
      }
    },
    timing: {
      sameTimePoint: false,
      sameBlockingPhase: true,
      triggerPoint: extraction?.trigger_point || 'after_every_x_assistant_messages_persisted',
      conversationBoundaryFlush: 'before_first_message_after_conversation_switch',
      extractionIntervalTurns,
      executionMode: extraction?.execution_mode || 'blocking_after_assistant',
      stepsScope: 'post_assistant_memory_commit',
      turnFlags: {
        summaryAfterLongTermRetrieval: true,
        summaryAfterCapabilityResolution: true,
        summaryBeforePrompt: true,
        summaryWritesLongTermFacts: false,
        longTermExtractionAfterAssistantPersistence: true,
        reviewsAndEntityRepairsUseSeparateRequests: true
      },
      turnSteps: [
        { order: 1, key: 'previous_conversation_memory_flush', phase: 'before_current_turn', label: '切换会话时先提交上一会话待抽取尾批次', conditional: true },
        { order: 2, key: 'user_message_persist', phase: 'before_model', label: '保存当前用户原文' },
        { order: 3, key: 'control_memory_fast_path', phase: 'before_model', label: '显式称呼、风格和禁止项快速写入' },
        { order: 4, key: 'trigger_evaluation_pre_response', phase: 'before_model', label: '执行回复前条件触发器' },
        { order: 5, key: 'pinned_memory_load', phase: 'before_model', label: '加载当前作用域常驻结构化记忆' },
        { order: 6, key: 'hybrid_memory_retrieval', phase: 'before_model', label: '多粒度召回、纠正式规划与证据保护过滤' },
        { order: 7, key: 'memory_answerability_gate', phase: 'before_model', label: '检查问题前提和长期记忆证据充分性' },
        { order: 8, key: 'capability_resolution', phase: 'before_model', label: '确定记忆工具、已解锁能力、沙箱与编排工具资格' },
        { order: 9, key: 'conversation_context', phase: 'before_model', label: '按预算整理历史摘要与近期完整轮次；确定性记忆回答和无短期回放跳过', conditional: true },
        { order: 10, key: 'prompt_compilation', phase: 'before_model', label: '编译角色固定属性、有效记忆与辅助对话上下文' },
        { order: 11, key: 'model_response', phase: 'generation', label: 'Pi 模型与工具循环，或服务端直接返回确定性统计结果' },
        { order: 12, key: 'assistant_message_persist', phase: 'after_model', label: '保存助手回复，完成当前语义轮次' },
        { order: 13, key: 'post_turn_memory_commit', phase: 'after_model', label: `累计达到 ${extractionIntervalTurns} 个完整轮次后抽取并写入长期记忆`, conditional: true },
        { order: 14, key: 'trigger_evaluation_post_commit', phase: 'after_model', label: '执行轮后条件触发器' },
        { order: 15, key: 'response_complete', phase: 'complete', label: '结束请求并释放用户与角色的对话串行锁' }
      ],
      steps: [
        { order: 1, key: 'extract', label: `累计 ${extractionIntervalTurns} 个完整轮次，或跨对话发送前，记忆抽取模型返回结构化操作` },
        { order: 2, key: 'structured', label: '写入 structured_updates 和 relationship_deltas' },
        { order: 3, key: 'derived', label: '亲密度写入时同步重算 relationship.stage' },
        { order: 4, key: 'events', label: '以双时态版本写入事件、声明和事实图边，并生成六类检索视图与语义关联边' },
        { order: 5, key: 'projection', label: 'SQLite 提交后通过 outbox 投影 Neo4j 事实图与语义图；失败可重放并回退 SQLite' },
        { order: 6, key: 'triggers', label: '达到阈值的轮次完成记忆写入后执行条件触发器' }
      ]
    },
    index: getArchitectureIndexStatus()
  };
}

function updateMemoryProfile(sceneId, body) {
  const scene = db.prepare('SELECT * FROM scenes WHERE id = ?').get(sceneId);
  if (!scene) throw new Error('场景不存在');
  const current = db.prepare('SELECT * FROM memory_profiles WHERE scene_id = ?').get(sceneId);
  if (!current) throw new Error('该场景尚未绑定记忆设置');
  const name = safeText(body.name ?? current.name, 100).trim();
  if (!name) throw new Error('记忆设置名称不能为空');
  db.prepare(`UPDATE memory_profiles SET name = ?, description = ?, updated_at = ? WHERE scene_id = ?`)
    .run(name, safeText(body.description ?? current.description, 500), nowIso(), sceneId);
  return listScenes().find((item) => item.id === sceneId);
}

function booleanSetting(value, fallback) {
  if (value === undefined) return Number(Boolean(fallback));
  return Number(value === true || value === 1 || value === '1' || value === 'true');
}

function numericSetting(body, key, fallback, minimum, maximum, integer = false) {
  const value = Number(body[key] ?? fallback);
  if (!Number.isFinite(value) || value < minimum || value > maximum) {
    throw new Error(`${key} 必须在 ${minimum} - ${maximum} 之间`);
  }
  return integer ? Math.round(value) : value;
}

function enumSetting(value, fallback, allowed, label) {
  const normalized = safeText(value ?? fallback, 40).trim().toLowerCase();
  if (!allowed.includes(normalized)) throw new Error(`${label}不在允许范围内`);
  return normalized;
}

function stringListSetting(value, label, { maximumItems = 20, maximumLength = 80 } = {}) {
  if (!Array.isArray(value)) throw new Error(`${label} 必须是数组`);
  const items = [...new Set(value.map((item) => safeText(item, maximumLength).trim()).filter(Boolean))];
  if (!items.length || items.length > maximumItems) throw new Error(`${label} 需要 1 - ${maximumItems} 项`);
  return items;
}

function updateEventExtractionProfile(sceneId, body) {
  const scene = db.prepare('SELECT * FROM scenes WHERE id = ?').get(sceneId);
  if (!scene) throw new Error('场景不存在');
  const current = getEventExtractionProfile(sceneId);
  if (!current) throw new Error('该场景尚未绑定事件抽取配置');
  const eventTypes = stringListSetting(
    body.allowed_event_types ?? current.allowed_event_types,
    '允许的事件类型', { maximumItems: 12, maximumLength: 40 }
  );
  if (eventTypes.some((item) => !/^[a-z][a-z0-9_]*$/.test(item))) {
    throw new Error('事件类型只能使用小写字母、数字和下划线');
  }
  const updateSignals = stringListSetting(
    body.update_signals ?? current.update_signals,
    '事件更新信号', { maximumItems: 20, maximumLength: 30 }
  );
  const name = safeText(body.name ?? current.name, 100).trim();
  if (!name) throw new Error('事件抽取配置名称不能为空');
  db.prepare(`UPDATE event_extraction_profiles SET
    name = ?, enabled = ?, extraction_interval_turns = ?, context_turns = ?,
    include_assistant = ?, max_events_per_turn = ?,
    min_importance = ?, allowed_event_types_json = ?, update_signals_json = ?,
    event_instruction = ?, entity_instruction = ?, relation_instruction = ?, custom_rules = ?, updated_at = ?
    WHERE scene_id = ?`).run(
    name,
    booleanSetting(body.enabled, current.enabled),
    numericSetting(
      body,
      'extraction_interval_turns',
      current.extraction_interval_turns,
      1,
      EXTRACTION_INTERVAL_MAX_TURNS,
      true
    ),
    numericSetting(body, 'context_turns', current.context_turns, 1, EXTRACTION_CONTEXT_MAX_TURNS, true),
    booleanSetting(body.include_assistant, current.include_assistant),
    numericSetting(body, 'max_events_per_turn', current.max_events_per_turn, 1, 10, true),
    numericSetting(body, 'min_importance', current.min_importance, 0, 1),
    json(eventTypes), json(updateSignals),
    safeText(body.event_instruction ?? current.event_instruction, 4000),
    safeText(body.entity_instruction ?? current.entity_instruction, 4000),
    safeText(body.relation_instruction ?? current.relation_instruction, 4000),
    safeText(body.custom_rules ?? current.custom_rules, 4000),
    nowIso(), sceneId
  );
  return getEventExtractionProfile(sceneId);
}

function updateRetrievalProfile(sceneId, body) {
  const scene = db.prepare('SELECT * FROM scenes WHERE id = ?').get(sceneId);
  if (!scene) throw new Error('场景不存在');
  const current = getRetrievalProfile(sceneId);
  if (!current) throw new Error('该场景尚未绑定召回策略');
  const values = {
    name: safeText(body.name ?? current.name, 100).trim(),
    vectorEnabled: booleanSetting(body.vector_enabled, current.vector_enabled),
    keywordEnabled: booleanSetting(body.keyword_enabled, current.keyword_enabled),
    graphEnabled: booleanSetting(body.graph_enabled, current.graph_enabled),
    intentFilterEnabled: booleanSetting(body.intent_filter_enabled, current.intent_filter_enabled),
    minSimilarity: numericSetting(body, 'min_similarity', current.min_similarity, 0, 1),
    catalogMinSimilarity: numericSetting(body, 'catalog_min_similarity', current.catalog_min_similarity, 0, 1),
    vectorOnlyMinSimilarity: numericSetting(body, 'vector_only_min_similarity', current.vector_only_min_similarity, 0, 1),
    plannerEnabled: booleanSetting(body.planner_enabled, current.planner_enabled),
    plannerMaxCandidates: numericSetting(body, 'planner_max_candidates', current.planner_max_candidates, 1, 30, true),
    correctivePlannerEnabled: booleanSetting(
      body.corrective_planner_enabled, current.corrective_planner_enabled
    ),
    plannerMaxFollowUpQueries: numericSetting(
      body, 'planner_max_follow_up_queries', current.planner_max_follow_up_queries, 0, 5, true
    ),
    agentMemoryToolsEnabled: booleanSetting(
      body.agent_memory_tools_enabled, current.agent_memory_tools_enabled
    ),
    agentMemoryMaxCalls: numericSetting(
      body, 'agent_memory_max_calls', current.agent_memory_max_calls, 1, 4, true
    ),
    agentMemoryMaxQueries: numericSetting(
      body, 'agent_memory_max_queries', current.agent_memory_max_queries, 1, 5, true
    ),
    graphHops: numericSetting(body, 'graph_hops', current.graph_hops, 0, 2, true),
    granularityEnabled: booleanSetting(body.granularity_enabled, current.granularity_enabled),
    granularityRouterMode: enumSetting(
      body.granularity_router_mode,
      current.granularity_router_mode,
      ['fixed', 'shadow', 'dynamic', 'ab'],
      '多粒度路由模式'
    ),
    granularityAbPercent: numericSetting(
      body, 'granularity_ab_percent', current.granularity_ab_percent, 0, 100, true
    ),
    granularityScoreWeight: numericSetting(
      body, 'granularity_score_weight', current.granularity_score_weight, 0, 1
    ),
    associationEnabled: booleanSetting(body.association_enabled, current.association_enabled),
    associationMinSimilarity: numericSetting(
      body, 'association_min_similarity', current.association_min_similarity, 0, 1
    ),
    associationMaxDegree: numericSetting(
      body, 'association_max_degree', current.association_max_degree, 1, 20, true
    ),
    pprEnabled: booleanSetting(body.ppr_enabled, current.ppr_enabled),
    pprDamping: numericSetting(body, 'ppr_damping', current.ppr_damping, 0.5, 0.99),
    pprIterations: numericSetting(body, 'ppr_iterations', current.ppr_iterations, 1, 50, true),
    pprTopK: numericSetting(body, 'ppr_top_k', current.ppr_top_k, 1, 30, true),
    pprScoreWeight: numericSetting(body, 'ppr_score_weight', current.ppr_score_weight, 0, 1),
    contextFilterMode: enumSetting(
      body.context_filter_mode,
      current.context_filter_mode,
      ['off', 'shadow', 'active'],
      '长期记忆上下文过滤模式'
    ),
    contextFilterMinCandidates: numericSetting(
      body, 'context_filter_min_candidates', current.context_filter_min_candidates, 2, 20, true
    ),
    contextFilterMinKeep: numericSetting(
      body, 'context_filter_min_keep', current.context_filter_min_keep, 1, 20, true
    ),
    minKeywordScore: numericSetting(body, 'min_keyword_score', current.min_keyword_score, 0, 1),
    eventTopK: numericSetting(body, 'event_top_k', current.event_top_k, 1, 50, true),
    claimTopK: numericSetting(body, 'claim_top_k', current.claim_top_k, 1, 100, true),
    edgeTopK: numericSetting(body, 'edge_top_k', current.edge_top_k, 1, 100, true),
    vectorWeight: numericSetting(body, 'vector_weight', current.vector_weight, 0, 2),
    keywordWeight: numericSetting(body, 'keyword_weight', current.keyword_weight, 0, 2),
    importanceWeight: numericSetting(body, 'importance_weight', current.importance_weight, 0, 2),
    recencyWeight: numericSetting(body, 'recency_weight', current.recency_weight, 0, 2),
    recencyHalfLifeDays: numericSetting(body, 'recency_half_life_days', current.recency_half_life_days, 1, 3650, true)
  };
  if (!values.name) throw new Error('召回策略名称不能为空');
  if (!values.vectorEnabled && !values.keywordEnabled && !values.graphEnabled) {
    throw new Error('至少启用一种召回通道');
  }
  if (values.catalogMinSimilarity > values.vectorOnlyMinSimilarity) {
    throw new Error('轻量候选目录阈值不能高于纯向量详情阈值');
  }
  if (values.contextFilterMinKeep > values.eventTopK) {
    throw new Error('上下文过滤最少保留数不能大于事件 TopK');
  }
  db.prepare(`UPDATE retrieval_profiles SET name = ?, vector_enabled = ?, keyword_enabled = ?,
    graph_enabled = ?, intent_filter_enabled = ?, min_similarity = ?, min_keyword_score = ?,
    event_top_k = ?, claim_top_k = ?, edge_top_k = ?, vector_weight = ?, keyword_weight = ?,
    importance_weight = ?, recency_weight = ?, recency_half_life_days = ?,
    catalog_min_similarity = ?, vector_only_min_similarity = ?, planner_enabled = ?,
    planner_max_candidates = ?, corrective_planner_enabled = ?, planner_max_follow_up_queries = ?,
    agent_memory_tools_enabled = ?, agent_memory_max_calls = ?, agent_memory_max_queries = ?,
    graph_hops = ?, granularity_enabled = ?, granularity_router_mode = ?,
    granularity_ab_percent = ?, granularity_score_weight = ?, association_enabled = ?,
    association_min_similarity = ?, association_max_degree = ?, ppr_enabled = ?,
    ppr_damping = ?, ppr_iterations = ?, ppr_top_k = ?, ppr_score_weight = ?,
    context_filter_mode = ?, context_filter_min_candidates = ?, context_filter_min_keep = ?,
    updated_at = ?
    WHERE scene_id = ?`).run(
    values.name, values.vectorEnabled, values.keywordEnabled, values.graphEnabled,
    values.intentFilterEnabled, values.minSimilarity, values.minKeywordScore, values.eventTopK,
    values.claimTopK, values.edgeTopK, values.vectorWeight, values.keywordWeight,
    values.importanceWeight, values.recencyWeight, values.recencyHalfLifeDays,
    values.catalogMinSimilarity, values.vectorOnlyMinSimilarity, values.plannerEnabled,
    values.plannerMaxCandidates, values.correctivePlannerEnabled, values.plannerMaxFollowUpQueries,
    values.agentMemoryToolsEnabled, values.agentMemoryMaxCalls, values.agentMemoryMaxQueries,
    values.graphHops, values.granularityEnabled, values.granularityRouterMode,
    values.granularityAbPercent, values.granularityScoreWeight, values.associationEnabled,
    values.associationMinSimilarity, values.associationMaxDegree, values.pprEnabled,
    values.pprDamping, values.pprIterations, values.pprTopK, values.pprScoreWeight,
    values.contextFilterMode, values.contextFilterMinCandidates, values.contextFilterMinKeep,
    nowIso(), sceneId
  );
  return getRetrievalProfile(sceneId);
}

function saveSchema(body, id = null) {
  const current = id ? db.prepare('SELECT * FROM memory_schemas WHERE id = ?').get(id) : null;
  const key = safeText(body.key ?? current?.key, 100);
  if (!/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(key)) throw new Error('字段 Key 必须是如 relationship.intimacy 的小写分段格式');
  const values = {
    id: id || uid('schema'),
    key,
    label: safeText(body.label ?? current?.label, 80),
    category: safeText(body.category ?? current?.category ?? '自定义', 80),
    scenarioType: body.scenario_type ?? current?.scenario_type ?? 'all',
    valueType: body.value_type ?? current?.value_type ?? 'string',
    scope: body.scope ?? current?.scope ?? 'user_agent',
    description: safeText(body.description ?? current?.description ?? '', 1000),
    extractionInstruction: safeText(
      body.extraction_instruction ?? current?.extraction_instruction ?? body.description ?? current?.description ?? '',
      2000
    ),
    defaultJson: json(body.default_value ?? parseJson(current?.default_json)),
    constraintsJson: json(body.constraints ?? parseJson(current?.constraints_json, {})),
    promptTemplate: safeText(body.prompt_template ?? current?.prompt_template ?? '', 1000),
    pinned: Number(Boolean(body.pinned ?? current?.pinned)),
    required: Number(Boolean(body.required ?? current?.required)),
    extractionMode: body.extraction_mode ?? current?.extraction_mode ?? 'explicit_only',
    sensitivity: body.sensitivity ?? current?.sensitivity ?? 'normal',
    enabled: Number(Boolean(body.enabled ?? current?.enabled ?? true)),
    sortOrder: Number(body.sort_order ?? current?.sort_order ?? 1000)
  };
  if (!values.label) throw new Error('字段名称不能为空');
  const timestamp = nowIso();
  if (current) {
    db.prepare(`UPDATE memory_schemas SET key = ?, label = ?, category = ?, scenario_type = ?,
      value_type = ?, scope = ?, description = ?, extraction_instruction = ?, default_json = ?,
      constraints_json = ?, prompt_template = ?, pinned = ?, required = ?, extraction_mode = ?,
      sensitivity = ?, enabled = ?, sort_order = ?, updated_at = ? WHERE id = ?`)
      .run(values.key, values.label, values.category, values.scenarioType, values.valueType, values.scope,
        values.description, values.extractionInstruction, values.defaultJson, values.constraintsJson,
        values.promptTemplate, values.pinned, values.required, values.extractionMode, values.sensitivity,
        values.enabled, values.sortOrder, timestamp, id);
  } else {
    db.prepare(`INSERT INTO memory_schemas
      (id, key, label, category, scenario_type, value_type, scope, description,
       extraction_instruction, default_json, constraints_json, prompt_template, pinned, required,
       extraction_mode, sensitivity, enabled, sort_order, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(values.id, values.key, values.label, values.category, values.scenarioType, values.valueType,
        values.scope, values.description, values.extractionInstruction, values.defaultJson,
        values.constraintsJson, values.promptTemplate, values.pinned, values.required,
        values.extractionMode, values.sensitivity, values.enabled,
        values.sortOrder, timestamp, timestamp);
  }
  return db.prepare('SELECT * FROM memory_schemas WHERE id = ?').get(values.id);
}

function savePlot(body, id = null) {
  const current = id ? db.prepare('SELECT * FROM plots WHERE id = ?').get(id) : null;
  const rawAudienceGenders = body.audience_genders ?? parseJson(current?.audience_genders_json, []);
  const row = {
    id: id || uid('plot'),
    agentId: body.agent_id ?? current?.agent_id,
    parentPlotId: safeText(body.parent_plot_id ?? current?.parent_plot_id ?? '', 100),
    branchLabel: safeText(body.branch_label ?? current?.branch_label ?? '主线', 60) || '主线',
    nodeType: safeText(body.node_type ?? current?.node_type ?? 'chapter', 30),
    name: safeText(body.name ?? current?.name, 100),
    premise: safeText(body.premise ?? current?.premise ?? '', 1000),
    instructions: safeText(body.instructions ?? current?.instructions, 10000),
    audienceGenders: [...new Set((Array.isArray(rawAudienceGenders) ? rawAudienceGenders : [])
      .map((value) => safeText(value, 20)))].filter((value) => ['男', '女', '非二元', '不透露'].includes(value)),
    priority: Number(body.priority ?? current?.priority ?? 50),
    enabled: Number(Boolean(body.enabled ?? current?.enabled ?? true))
  };
  if (!row.agentId || !row.name || !row.instructions) throw new Error('角色、剧情名和剧情指令不能为空');
  if (row.parentPlotId === row.id) throw new Error('剧情节点不能以自己作为前置节点');
  if (!['chapter', 'branch', 'ending'].includes(row.nodeType)) throw new Error('剧情节点类型无效');
  if (row.parentPlotId) {
    const parent = db.prepare('SELECT id FROM plots WHERE id = ? AND agent_id = ?').get(row.parentPlotId, row.agentId);
    if (!parent) throw new Error('前置剧情节点不存在或不属于当前角色');
    const visited = new Set([row.id]);
    let cursor = row.parentPlotId;
    while (cursor) {
      if (visited.has(cursor)) throw new Error('前置剧情不能形成循环分支');
      visited.add(cursor);
      cursor = db.prepare('SELECT parent_plot_id FROM plots WHERE id = ?').get(cursor)?.parent_plot_id || '';
    }
  }
  const timestamp = nowIso();
  if (current) {
    db.prepare(`UPDATE plots SET agent_id = ?, parent_plot_id = ?, branch_label = ?, node_type = ?,
      name = ?, premise = ?, instructions = ?, audience_genders_json = ?, priority = ?, enabled = ?, updated_at = ? WHERE id = ?`)
      .run(row.agentId, row.parentPlotId, row.branchLabel, row.nodeType, row.name, row.premise,
        row.instructions, json(row.audienceGenders), row.priority, row.enabled, timestamp, id);
  } else {
    db.prepare(`INSERT INTO plots
      (id, agent_id, parent_plot_id, branch_label, node_type, name, premise, instructions, audience_genders_json, priority,
       enabled, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(row.id, row.agentId, row.parentPlotId, row.branchLabel, row.nodeType, row.name,
        row.premise, row.instructions, json(row.audienceGenders), row.priority, row.enabled, timestamp, timestamp);
  }
  const saved = db.prepare('SELECT * FROM plots WHERE id = ?').get(row.id);
  return { ...saved, audience_genders: parseJson(saved.audience_genders_json, []) };
}

function validateTriggerCondition(node, agentId, depth = 0) {
  if (!node || typeof node !== 'object' || Array.isArray(node) || depth > 3) {
    throw new Error('触发条件结构无效或嵌套过深');
  }
  for (const group of ['all', 'any']) {
    if (node[group] !== undefined) {
      if (!Array.isArray(node[group]) || !node[group].length || node[group].length > 12) {
        throw new Error('每组条件需包含 1-12 条规则');
      }
      return { [group]: node[group].map((child) => validateTriggerCondition(child, agentId, depth + 1)) };
    }
  }
  const operator = ['==', '=', '!=', '>=', '>', '<=', '<', 'contains', 'in', 'exists'].includes(node.operator)
    ? node.operator : '==';
  if (node.memory_key) {
    const schema = db.prepare('SELECT key FROM memory_schemas WHERE key = ? AND enabled = 1').get(node.memory_key);
    if (!schema) throw new Error(`触发条件引用了不存在的记忆字段：${node.memory_key}`);
    return { memory_key: schema.key, operator, ...(operator === 'exists' ? {} : { value: node.value }) };
  }
  if (node.plot_id) {
    const plot = db.prepare('SELECT id FROM plots WHERE id = ? AND agent_id = ?').get(node.plot_id, agentId);
    if (!plot) throw new Error(`触发条件引用了不属于当前角色的剧情：${node.plot_id}`);
    return { plot_id: plot.id, operator, ...(operator === 'exists' ? {} : { value: node.value }) };
  }
  if (node.prop_id) {
    const prop = db.prepare('SELECT id FROM capability_props WHERE id = ? AND agent_id = ?').get(node.prop_id, agentId);
    if (!prop) throw new Error(`触发条件引用了不属于当前角色的道具：${node.prop_id}`);
    return { prop_id: prop.id, operator, ...(operator === 'exists' ? {} : { value: node.value }) };
  }
  throw new Error('条件必须选择结构化记忆、剧情状态或道具状态');
}

function validateTriggerActions(actions, agentId) {
  if (!Array.isArray(actions) || !actions.length || actions.length > 10) {
    throw new Error('触发器需包含 1-10 个动作');
  }
  return actions.map((action) => {
    if (action.type === 'unlock_plot') {
      const plot = db.prepare('SELECT id FROM plots WHERE id = ? AND agent_id = ?').get(action.plot_id, agentId);
      if (!plot) throw new Error(`解锁动作引用了不属于当前角色的剧情：${action.plot_id}`);
      return { type: 'unlock_plot', plot_id: plot.id };
    }
    if (action.type === 'unlock_prop') {
      const prop = db.prepare('SELECT id FROM capability_props WHERE id = ? AND agent_id = ?').get(action.prop_id, agentId);
      if (!prop) throw new Error(`解锁动作引用了不属于当前角色的道具：${action.prop_id}`);
      return { type: 'unlock_prop', prop_id: prop.id };
    }
    if (action.type === 'memory_update') {
      const schema = db.prepare('SELECT key FROM memory_schemas WHERE key = ? AND enabled = 1').get(action.key);
      if (!schema) throw new Error(`记忆更新动作引用了不存在的字段：${action.key}`);
      return { type: 'memory_update', key: schema.key, value: action.value };
    }
    if (action.type === 'tool_call') {
      const tool = db.prepare('SELECT key FROM tools WHERE key = ? AND enabled = 1').get(action.tool_key);
      if (!tool) throw new Error(`工具调用动作引用了不可用工具：${action.tool_key}`);
      const args = action.arguments && typeof action.arguments === 'object' && !Array.isArray(action.arguments)
        ? action.arguments : {};
      return { type: 'tool_call', tool_key: tool.key, arguments: args };
    }
    throw new Error(`不支持的触发动作：${action.type || 'unknown'}`);
  });
}

function saveTrigger(body, id = null) {
  const current = id ? db.prepare('SELECT * FROM triggers WHERE id = ?').get(id) : null;
  const agentId = body.agent_id ?? current?.agent_id;
  if (!db.prepare('SELECT 1 FROM agents WHERE id = ?').get(agentId)) throw new Error('触发器必须绑定有效角色');
  const condition = validateTriggerCondition(body.condition ?? parseJson(current?.condition_json, {}), agentId);
  const actions = validateTriggerActions(body.actions ?? parseJson(current?.actions_json, []), agentId);
  const row = {
    id: id || uid('trigger'),
    agentId,
    name: safeText(body.name ?? current?.name, 100),
    description: safeText(body.description ?? current?.description ?? '', 1000),
    conditionJson: json(condition),
    actionsJson: json(actions),
    oncePerUser: Number(Boolean(body.once_per_user ?? current?.once_per_user ?? true)),
    cooldownSeconds: Number(body.cooldown_seconds ?? current?.cooldown_seconds ?? 0),
    priority: Number(body.priority ?? current?.priority ?? 50),
    enabled: Number(Boolean(body.enabled ?? current?.enabled ?? true))
  };
  if (!row.agentId || !row.name) throw new Error('触发器的角色和名称不能为空');
  const timestamp = nowIso();
  if (current) {
    db.prepare(`UPDATE triggers SET agent_id = ?, name = ?, description = ?, condition_json = ?,
      actions_json = ?, once_per_user = ?, cooldown_seconds = ?, priority = ?, enabled = ?,
      updated_at = ? WHERE id = ?`)
      .run(row.agentId, row.name, row.description, row.conditionJson, row.actionsJson, row.oncePerUser,
        row.cooldownSeconds, row.priority, row.enabled, timestamp, id);
  } else {
    db.prepare(`INSERT INTO triggers
      (id, agent_id, name, description, condition_json, actions_json, once_per_user,
       cooldown_seconds, priority, enabled, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(row.id, row.agentId, row.name, row.description, row.conditionJson, row.actionsJson,
        row.oncePerUser, row.cooldownSeconds, row.priority, row.enabled, timestamp, timestamp);
  }
  return db.prepare('SELECT * FROM triggers WHERE id = ?').get(row.id);
}

function createFeedback(principal, body) {
  const messageId = safeText(body.message_id, 100).trim();
  const suggestion = safeText(body.suggestion, 2000).trim();
  if (!messageId) throw new HttpError(400, '缺少反馈所属消息', 'MESSAGE_REQUIRED');
  if (!suggestion) throw new HttpError(400, '请填写不满或改进建议', 'SUGGESTION_REQUIRED');
  const target = db.prepare(`SELECT m.*, c.agent_id, c.story_id, c.branch_id, c.title AS conversation_title
    FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE m.id = ?`).get(messageId);
  if (!target) throw new HttpError(404, '反馈所属消息不存在', 'MESSAGE_NOT_FOUND');
  assertUserAccess(principal, target.user_id);
  const messages = db.prepare(`SELECT rowid AS ordinal, id, role, content, metadata_json, created_at
    FROM messages WHERE conversation_id = ? ORDER BY rowid`).all(target.conversation_id);
  const targetIndex = messages.findIndex((item) => item.id === target.id);
  let start = targetIndex;
  while (start > 0 && messages[start].role !== 'user') start -= 1;
  let end = Math.max(start, targetIndex);
  while (end + 1 < messages.length && messages[end + 1].role !== 'user') end += 1;
  const turnMessages = messages.slice(start, end + 1);
  const assistantWithTrace = [...turnMessages].reverse().find((item) => {
    const metadata = parseJson(item.metadata_json, {});
    return item.role === 'assistant' && metadata.traceId;
  });
  let traceId = parseJson(assistantWithTrace?.metadata_json, {})?.traceId || '';
  if (!traceId) {
    traceId = db.prepare(`SELECT id FROM traces WHERE conversation_id = ? AND user_id = ?
      AND started_at >= ? ORDER BY started_at LIMIT 1`)
      .get(target.conversation_id, target.user_id, turnMessages[0]?.created_at || target.created_at)?.id || '';
  }
  const timestamp = nowIso();
  const id = uid('feedback');
  const snapshot = {
    conversation: {
      id: target.conversation_id,
      title: target.conversation_title,
      agentId: target.agent_id,
      storyId: target.story_id,
      branchId: target.branch_id
    },
    targetMessageId: target.id,
    messages: turnMessages.map((item) => ({
      id: item.id,
      role: item.role,
      content: item.content,
      createdAt: item.created_at
    }))
  };
  db.prepare(`INSERT INTO feedback
    (id, user_id, agent_id, conversation_id, target_message_id, target_role, trace_id,
     suggestion, turn_json, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`).run(
    id, target.user_id, target.agent_id, target.conversation_id, target.id, target.role,
    traceId, suggestion, json(snapshot), timestamp, timestamp
  );
  return { id, traceId, capturedMessages: turnMessages.length, status: 'open', createdAt: timestamp };
}

function listAdminUsers() {
  return db.prepare(`SELECT u.id, u.name, u.display_name, u.avatar_color, u.status, u.created_at, u.updated_at,
    ua.username, CASE WHEN ua.user_id IS NULL THEN 0 ELSE 1 END AS can_login,
    (SELECT COUNT(*) FROM conversations c WHERE c.user_id = u.id) AS conversation_count,
    (SELECT COUNT(*) FROM messages m WHERE m.user_id = u.id) AS message_count,
    (SELECT COUNT(*) FROM memory_values mv WHERE mv.user_id = u.id) AS memory_count,
    (SELECT COUNT(*) FROM feedback f WHERE f.user_id = u.id) AS feedback_count
    FROM users u LEFT JOIN user_accounts ua ON ua.user_id = u.id
    ORDER BY u.created_at DESC`).all();
}

function listAdminFeedback() {
  return decodeRows(db.prepare(`SELECT f.*, u.display_name AS user_name, u.avatar_color,
    a.name AS agent_name, c.title AS conversation_title,
    substr(m.content, 1, 240) AS target_content
    FROM feedback f
    JOIN users u ON u.id = f.user_id
    JOIN agents a ON a.id = f.agent_id
    JOIN conversations c ON c.id = f.conversation_id
    JOIN messages m ON m.id = f.target_message_id
    ORDER BY f.created_at DESC LIMIT 500`).all(), ['turn_json']);
}

async function handleApi(request, response, url) {
  const method = request.method || 'GET';
  const pathname = url.pathname;
  if (platformEnabled() && ['/api/auth/register','/api/auth/login','/api/admin/login'].includes(pathname)) {
    sendJson(response, 409, { error: '请从应用广场使用统一登录', code: 'PLATFORM_LOGIN_REQUIRED', login_url: platformLoginUrl() });
    return;
  }
  if (platformEnabled() && ['/api/auth/logout','/api/admin/logout'].includes(pathname)) {
    sendJson(response, 200, { ok: true, platform_logout_url: '/auth/logout' });
    return;
  }
  if (getMemoryServicePrincipal(request) && !pathname.startsWith('/v1/memory')) {
    sendJson(response, 403, { error: 'Memory Service Key 仅可访问 v1 记忆契约', code: 'MEMORY_SERVICE_SCOPE_ONLY' });
    return;
  }

  if (pathname === '/api/auth/register' && method === 'POST') {
    const body = await readBody(request);
    const userCount = Number(db.prepare('SELECT COUNT(*) AS count FROM users').get().count);
    if (userCount >= REGISTRATION_USER_LIMIT) {
      throw new HttpError(
        409,
        '当前体验用户已满，请联系韩康获得体验账户。',
        'REGISTRATION_USER_LIMIT_REACHED',
        { limit: REGISTRATION_USER_LIMIT }
      );
    }
    const username = normalizeUsername(body.username);
    const password = validatePassword(body.password);
    const displayName = safeText(body.display_name, 60).trim();
    if (!displayName) throw new HttpError(400, '显示名称不能为空', 'INVALID_DISPLAY_NAME');
    if (db.prepare('SELECT 1 FROM user_accounts WHERE username = ?').get(username)) {
      throw new HttpError(409, '该登录名已被使用', 'USERNAME_EXISTS');
    }
    const userId = uid('user');
    const timestamp = nowIso();
    const salt = crypto.randomBytes(16).toString('hex');
    const digest = passwordDigest(password, salt);
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`INSERT INTO users (id, name, display_name, avatar_color, created_at, updated_at)
        VALUES (?, ?, ?, '#2563eb', ?, ?)`).run(userId, displayName, displayName, timestamp, timestamp);
      db.prepare(`INSERT INTO user_accounts
        (user_id, username, password_hash, password_salt, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)`).run(userId, username, digest, salt, timestamp, timestamp);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      if (String(error.message).includes('UNIQUE constraint failed')) {
        throw new HttpError(409, '该登录名已被使用', 'USERNAME_EXISTS');
      }
      throw error;
    }
    const session = createUserSession(userId);
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    sendJson(response, 201, { ok: true, role: 'user', user: publicUser(user), expiresAt: session.expiresAt }, {
      'Set-Cookie': [
        cookieHeader(USER_SESSION_COOKIE, session.token, USER_SESSION_SECONDS),
        cookieHeader(ADMIN_SESSION_COOKIE, '', 0)
      ]
    });
    return;
  }

  if (pathname === '/api/auth/login' && method === 'POST') {
    const body = await readBody(request);
    const username = normalizeUsername(body.username);
    const account = db.prepare(`SELECT ua.*, u.id, u.name, u.display_name, u.avatar_color, u.status
      FROM user_accounts ua JOIN users u ON u.id = ua.user_id
      WHERE ua.username = ? AND u.status = 'active'`).get(username);
    if (!account || !verifyPassword(String(body.password || ''), account)) {
      sendJson(response, 401, { error: '登录名或密码错误', code: 'INVALID_CREDENTIALS' });
      return;
    }
    const session = createUserSession(account.user_id);
    sendJson(response, 200, { ok: true, role: 'user', user: publicUser(account), expiresAt: session.expiresAt }, {
      'Set-Cookie': [
        cookieHeader(USER_SESSION_COOKIE, session.token, USER_SESSION_SECONDS),
        cookieHeader(ADMIN_SESSION_COOKIE, '', 0)
      ]
    });
    return;
  }

  if (pathname === '/api/admin/login' && method === 'POST') {
    const body = await readBody(request);
    const supplied = Buffer.from(hash(body.password || ''));
    const expected = Buffer.from(hash(config.adminPassword));
    if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
      sendJson(response, 401, { error: '管理员密码错误' });
      return;
    }
    const token = crypto.randomBytes(32).toString('base64url');
    const timestamp = nowIso();
    const expiresAt = sessionExpiry(ADMIN_SESSION_SECONDS);
    db.prepare('DELETE FROM admin_sessions WHERE expires_at <= ?').run(timestamp);
    db.prepare('INSERT INTO admin_sessions (token_hash, expires_at, created_at) VALUES (?, ?, ?)')
      .run(hash(token), expiresAt, timestamp);
    sendJson(response, 200, { ok: true, expiresAt }, {
      'Set-Cookie': [
        cookieHeader(ADMIN_SESSION_COOKIE, token, ADMIN_SESSION_SECONDS),
        cookieHeader(USER_SESSION_COOKIE, '', 0)
      ]
    });
    return;
  }

  if (['/api/auth/logout', '/api/admin/logout'].includes(pathname) && method === 'POST') {
    const cookies = parseCookies(request);
    if (cookies[ADMIN_SESSION_COOKIE]) {
      db.prepare('DELETE FROM admin_sessions WHERE token_hash = ?').run(hash(cookies[ADMIN_SESSION_COOKIE]));
    }
    if (cookies[USER_SESSION_COOKIE]) {
      db.prepare('DELETE FROM user_sessions WHERE token_hash = ?').run(hash(cookies[USER_SESSION_COOKIE]));
    }
    sendJson(response, 200, { ok: true }, {
      'Set-Cookie': clearAuthCookies()
    });
    return;
  }

  if (pathname === '/api/auth/session' && method === 'GET') {
    const principal = getPrincipal(request);
    sendJson(response, 200, principal ? {
      authenticated: true,
      platformManaged: platformEnabled(),
      platformUserId:principal.platformUserId || null,
      identity:{type:principal.identityType || 'local',display_name:principal.displayName || principal.user?.display_name || '管理员',
        legacy_subject_id:principal.legacySubjectId || null,history_notice:principal.historyNotice || ''},
      role: principal.role,
      username: principal.username || null,
      user: principal.user || null
    } : { authenticated: false, role: null, user: null });
    return;
  }

  if (pathname === '/api/admin/session' && method === 'GET') {
    sendJson(response, 200, { authenticated: getPrincipal(request)?.role === 'admin' });
    return;
  }

  if (pathname === '/api/health' && method === 'GET') {
    sendJson(response, 200, {
      ok: true,
      version: SYSTEM_VERSION,
      memoryMaintenance: getMemoryMaintenancePolicy(),
      database: { sourceOfTruth: 'sqlite', temporalModel: 'bitemporal' },
      graphStore: getGraphStoreStatus(),
      runtime: getAgentRuntimeStatus(),
      capabilities: getCapabilityRuntimeStatus(),
      sandbox: getSandboxRuntimeStatus(),
      subagents: getSubagentRuntimeStatus(),
      deepAgent: getDeepAgentRuntimeStatus(),
      ...configuredModels()
    });
    return;
  }

  if (pathname === '/api/releases' && method === 'GET') {
    sendJson(response, 200, getReleaseNotes(SYSTEM_VERSION));
    return;
  }
  if (pathname === '/api/architecture/diagram' && method === 'GET') {
    const diagram = platformWorkspaceShell(fs.readFileSync(path.join(projectDir, 'docs/memory-lifecycle-v0.9.architecture.html'), 'utf8'));
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    response.end(diagram);
    return;
  }

  const principal = requirePrincipal(request, response);
  if (!principal) return;
  if (pathname === '/api/platform/resources' && method === 'GET' && platformEnabled()) {
    if (url.searchParams.has('user_id') && url.searchParams.get('user_id') !== principal.userId) {
      throw new HttpError(403, '个人资源仅属于当前飞书用户', 'USER_SCOPE_FORBIDDEN');
    }
    const conversations = db.prepare(`SELECT c.id,c.agent_id,c.title,c.updated_at FROM conversations c
      JOIN agents a ON a.id=c.agent_id AND a.enabled=1
      WHERE c.user_id=? ORDER BY c.updated_at DESC LIMIT 100`).all(principal.userId);
    const events = db.prepare(`SELECT e.id,e.agent_id,e.title,e.updated_at,e.status FROM events e
      JOIN agents a ON a.id=e.agent_id AND a.enabled=1
      WHERE e.user_id=? AND e.status='active' AND e.story_id='main_story' AND e.branch_id='main'
      ORDER BY e.updated_at DESC LIMIT 100`).all(principal.userId);
    const resources = [
      ...conversations.map(row => ({id:row.id,type:'conversation',title:row.title,updated_at:row.updated_at,status:'active',
        path:'/#' + new URLSearchParams({conversation:row.id,agent:row.agent_id})})),
      ...events.map(row => ({id:row.id,type:'memory_event',title:row.title,updated_at:row.updated_at,status:row.status,
        path:'/#' + new URLSearchParams({'memory-event':row.id,agent:row.agent_id})}))
    ].sort((a,b) => b.updated_at.localeCompare(a.updated_at)).slice(0,100);
    sendJson(response, 200, {resources});
    return;
  }
  if (pathname === '/api/users' && method === 'POST' && platformEnabled()) {
    throw new HttpError(409, '成员档案由飞书身份自动建立', 'PLATFORM_USER_MANAGED');
  }
  if (principal.role === 'user' && !userMayAccessRoute(pathname, method)) {
    requireAdminPrincipal(principal, response);
    return;
  }

  if (pathname === '/api/deep-agent/runs' && method === 'GET') {
    const requestedUserId = url.searchParams.get('user_id') || (platformEnabled() || principal.role === 'user' ? principal.userId : '');
    const userId = requestedUserId ? assertUserAccess(principal, requestedUserId) : '';
    const conversationId = url.searchParams.get('conversation_id') || '';
    if (conversationId) {
      const conversation = db.prepare('SELECT user_id FROM conversations WHERE id = ?').get(conversationId);
      if (!conversation) throw new HttpError(404, '会话不存在', 'CONVERSATION_NOT_FOUND');
      assertUserAccess(principal, conversation.user_id);
    }
    sendJson(response, 200, listDeepAgentRuns({
      userId,
      conversationId,
      traceId: url.searchParams.get('trace_id') || '',
      limit: url.searchParams.get('limit') || 50
    }));
    return;
  }
  if (pathname === '/api/deep-agent/runs' && method === 'POST') {
    const body = await readBody(request);
    const userId = assertUserAccess(principal, body.user_id || principal.userId);
    const conversation = db.prepare('SELECT * FROM conversations WHERE id = ?').get(body.conversation_id);
    if (!conversation) throw new HttpError(404, '会话不存在', 'CONVERSATION_NOT_FOUND');
    if (conversation.user_id !== userId) throw new HttpError(403, '会话不属于当前用户', 'FORBIDDEN');
    const run = createDeepAgentRun({
      scope: {
        userId,
        agentId: body.agent_id || conversation.agent_id,
        storyId: conversation.story_id,
        branchId: conversation.branch_id
      },
      conversationId: conversation.id,
      traceId: body.trace_id || '',
      objective: body.objective,
      nodes: body.nodes,
      budget: body.budget || {},
      metadata: { ...(body.metadata || {}), source: 'api', requestedBy: principal.role }
    });
    sendJson(response, 201, run);
    return;
  }
  const deepRunMatch = pathname.match(/^\/api\/deep-agent\/runs\/([^/]+)$/);
  if (deepRunMatch && method === 'GET') {
    const run = getDeepAgentRun(deepRunMatch[1]);
    if (!run) throw new HttpError(404, 'Deep Agent 任务不存在', 'DEEP_AGENT_RUN_NOT_FOUND');
    assertUserAccess(principal, run.userId);
    sendJson(response, 200, run);
    return;
  }
  const deepCancelMatch = pathname.match(/^\/api\/deep-agent\/runs\/([^/]+)\/cancel$/);
  if (deepCancelMatch && method === 'POST') {
    const run = getDeepAgentRun(deepCancelMatch[1]);
    if (!run) throw new HttpError(404, 'Deep Agent 任务不存在', 'DEEP_AGENT_RUN_NOT_FOUND');
    assertUserAccess(principal, run.userId);
    sendJson(response, 200, cancelDeepAgentRun(run.id, principal.role));
    return;
  }
  const deepApprovalMatch = pathname.match(/^\/api\/deep-agent\/approvals\/([^/]+)\/decision$/);
  if (deepApprovalMatch && method === 'POST') {
    const approval = db.prepare(`SELECT a.*, r.user_id FROM deep_agent_approvals a
      JOIN deep_agent_runs r ON r.id = a.run_id WHERE a.id = ?`).get(deepApprovalMatch[1]);
    if (!approval) throw new HttpError(404, '审批记录不存在', 'DEEP_AGENT_APPROVAL_NOT_FOUND');
    assertUserAccess(principal, approval.user_id);
    const body = await readBody(request);
    sendJson(response, 200, decideDeepAgentApproval({
      approvalId: approval.id,
      decision: body.decision,
      decidedBy: principal.role === 'admin' ? 'admin' : principal.userId,
      note: body.note || ''
    }));
    return;
  }
  const deepReconcileMatch = pathname.match(/^\/api\/deep-agent\/runs\/([^/]+)\/nodes\/([^/]+)\/reconcile$/);
  if (deepReconcileMatch && method === 'POST') {
    requireAdminPrincipal(principal, response);
    if (principal.role !== 'admin') return;
    const body = await readBody(request);
    sendJson(response, 200, resolveDeepAgentReconciliation({
      runId: deepReconcileMatch[1],
      nodeId: deepReconcileMatch[2],
      decision: body.decision,
      receipt: body.receipt || {},
      actor: 'admin'
    }));
    return;
  }

  if (pathname === '/v1/memory/capabilities' && method === 'GET') {
    sendJson(response, 200, getMemoryServiceCapabilities());
    return;
  }
  if (pathname === '/v1/memory/bind' && method === 'POST') {
    const body = await readBody(request);
    const scope = memoryScopeWithAccess(principal, body.scope);
    sendJson(response, 200, isCompanionMemoryDelegation(principal) ? bindCompanionMemory(principal, scope) : bindEducationMemory(principal, scope));
    return;
  }
  if (pathname === '/v1/memory/library' && method === 'POST') {
    const body = await readBody(request);
    const scope = memoryScopeWithAccess(principal, body.scope);
    sendJson(response, 200, companionMemoryLibrary(principal, scope));
    return;
  }
  if (pathname === '/v1/memory/observe' && method === 'POST') {
    const body = await readBody(request);
    body.scope = memoryScopeWithAccess(principal, body.scope);
    const result = await observeMemory(body, {
      traceId: request.headers['x-trace-id'] || request.headers.traceparent || ''
    });
    sendJson(response, result.status === 'queued' ? 202 : 200, result);
    return;
  }
  if (pathname === '/v1/memory/recall' && method === 'POST') {
    const body = await readBody(request);
    body.scope = memoryScopeWithAccess(principal, body.scope);
    const pack = await recallMemory(body);
    sendJson(response, 200, isCompanionMemoryDelegation(principal) ? companionRecall(principal, body, pack) : pack);
    return;
  }
  if (pathname === '/v1/memory/expand' && method === 'POST') {
    const body = await readBody(request);
    body.scope = memoryScopeWithAccess(principal, body.scope);
    sendJson(response, 200, await expandMemory(body));
    return;
  }
  if (pathname === '/v1/memory/mutate' && method === 'POST') {
    if (!requireMemoryWriterPrincipal(principal, response)) return;
    const body = await readBody(request);
    body.scope = memoryScopeWithAccess(principal, body.scope);
    sendJson(response, 200, await mutateMemory(body, { actorType: principal.role }));
    return;
  }
  if (pathname === '/v1/memory' && method === 'DELETE') {
    if (!requireMemoryWriterPrincipal(principal, response)) return;
    const body = await readBody(request);
    body.scope = memoryScopeWithAccess(principal, body.scope);
    sendJson(response, 200, await forgetMemory(body));
    return;
  }
  const memoryJobMatch = pathname.match(/^\/v1\/memory\/jobs\/([^/]+)$/);
  if (memoryJobMatch && method === 'GET') {
    sendJson(response, 200, getMemoryJob(memoryJobMatch[1], memoryScopeFromQuery(principal, url.searchParams)));
    return;
  }

  if (['/api/admin/health/models', '/api/admin/health/ark'].includes(pathname) && method === 'POST') {
    sendJson(response, 200, await checkModelHealth());
    return;
  }
  if (pathname === '/api/admin/graph/replay' && method === 'POST') {
    sendJson(response, 200, await flushGraphProjectionOutbox({ limit: config.neo4j.projectionBatchSize }));
    return;
  }
  if (pathname === '/api/admin/memory-index/rebuild' && method === 'POST') {
    if (!requireAdminPrincipal(principal, response)) return;
    const body = await readBody(request);
    const scope = {
      userId: assertUserAccess(principal, body.user_id),
      agentId: safeText(body.agent_id, 100).trim(),
      storyId: safeText(body.story_id || 'main_story', 100),
      branchId: safeText(body.branch_id || 'main', 100)
    };
    if (!scope.agentId) throw new HttpError(400, '缺少角色作用域', 'AGENT_SCOPE_REQUIRED');
    const rebuilt = await rebuildMemoryViews(scope, {
      nativeEmbeddings: body.native_embeddings !== false
    });
    const graphProjection = await projectGraphScope(scope);
    sendJson(response, 200, { status: 'success', scope, ...rebuilt, graphProjection });
    return;
  }

  if (pathname === '/api/bootstrap' && method === 'GET') {
    if (principal.role === 'user') {
      sendJson(response, 200, {
        role: 'user',
        systemVersion: SYSTEM_VERSION,
        users: [principal.user],
        agents: db.prepare('SELECT * FROM agents WHERE enabled = 1 ORDER BY created_at').all(),
        scenes: listScenes(),
        database: {
          sourceOfTruth: 'SQLite', graphProjection: getGraphStoreStatus(),
          temporalModel: '双时态', deferred: ['Python SDK', 'PostgreSQL + pgvector', '分布式 worker']
        },
        memoryService: getMemoryServiceCapabilities(),
        runtime: getAgentRuntimeStatus(),
        capabilities: getCapabilityRuntimeStatus(),
        sandbox: getSandboxRuntimeStatus(),
        subagents: getSubagentRuntimeStatus(),
        deepAgent: getDeepAgentRuntimeStatus(),
        artifactUpload: artifactUploadContract(),
        models: configuredModels()
      });
      return;
    }
    sendJson(response, 200, {
      role: 'admin',
      systemVersion: SYSTEM_VERSION,
      users: platformEnabled() ? [principal.user] : db.prepare("SELECT * FROM users WHERE status = 'active' ORDER BY created_at").all(),
      agents: db.prepare('SELECT * FROM agents WHERE enabled = 1 ORDER BY created_at').all(),
      scenes: listScenes(),
      database: {
        sourceOfTruth: 'SQLite', graphProjection: getGraphStoreStatus(),
        temporalModel: '双时态', deferred: ['Python SDK', 'PostgreSQL + pgvector', '分布式 worker']
      },
      memoryService: getMemoryServiceCapabilities(),
      runtime: getAgentRuntimeStatus(),
      capabilities: getCapabilityRuntimeStatus(),
      sandbox: getSandboxRuntimeStatus(),
      subagents: getSubagentRuntimeStatus(),
      deepAgent: getDeepAgentRuntimeStatus(),
      artifactUpload: artifactUploadContract(),
      models: configuredModels()
    });
    return;
  }

  if (pathname === '/api/users' && method === 'GET') {
    sendJson(response, 200, db.prepare('SELECT * FROM users ORDER BY created_at').all());
    return;
  }
  if (pathname === '/api/admin/users' && method === 'GET') {
    sendJson(response, 200, listAdminUsers());
    return;
  }
  if (pathname === '/api/admin/feedback' && method === 'GET') {
    sendJson(response, 200, listAdminFeedback());
    return;
  }
  if (pathname === '/api/users' && method === 'POST') {
    const body = await readBody(request);
    const id = uid('user');
    const timestamp = nowIso();
    const name = safeText(body.name, 60).trim();
    if (!name) throw new Error('用户名不能为空');
    db.prepare(`INSERT INTO users (id, name, display_name, avatar_color, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)`)
      .run(id, name, safeText(body.display_name || name, 60), body.avatar_color || '#2563eb', timestamp, timestamp);
    sendJson(response, 201, db.prepare('SELECT * FROM users WHERE id = ?').get(id));
    return;
  }

  if (pathname === '/api/agents' && method === 'GET') {
    sendJson(response, 200, principal.role === 'admin'
      ? db.prepare('SELECT * FROM agents ORDER BY created_at').all()
      : db.prepare('SELECT * FROM agents WHERE enabled = 1 ORDER BY created_at').all());
    return;
  }
  if (pathname === '/api/agents' && method === 'POST') {
    sendJson(response, 201, createAgent(await readBody(request)));
    return;
  }

  if (pathname === '/api/scenes' && method === 'GET') {
    sendJson(response, 200, listScenes());
    return;
  }
  if (pathname === '/api/scenes' && method === 'POST') {
    sendJson(response, 201, createScene(await readBody(request)));
    return;
  }
  const memoryProfileMatch = pathname.match(/^\/api\/scenes\/([^/]+)\/memory-profile$/);
  if (memoryProfileMatch && method === 'PUT') {
    sendJson(response, 200, updateMemoryProfile(memoryProfileMatch[1], await readBody(request)));
    return;
  }
  const retrievalProfileMatch = pathname.match(/^\/api\/scenes\/([^/]+)\/retrieval-profile$/);
  if (retrievalProfileMatch && method === 'GET') {
    const profile = getRetrievalProfile(retrievalProfileMatch[1]);
    if (!profile) throw new Error('召回策略不存在');
    sendJson(response, 200, profile);
    return;
  }
  if (retrievalProfileMatch && method === 'PUT') {
    sendJson(response, 200, updateRetrievalProfile(retrievalProfileMatch[1], await readBody(request)));
    return;
  }
  const extractionProfileMatch = pathname.match(/^\/api\/scenes\/([^/]+)\/event-extraction-profile$/);
  if (extractionProfileMatch && method === 'GET') {
    const profile = getEventExtractionProfile(extractionProfileMatch[1]);
    if (!profile) throw new Error('事件抽取配置不存在');
    sendJson(response, 200, profile);
    return;
  }
  if (extractionProfileMatch && method === 'PUT') {
    sendJson(response, 200, updateEventExtractionProfile(extractionProfileMatch[1], await readBody(request)));
    return;
  }
  const extractionContractMatch = pathname.match(/^\/api\/scenes\/([^/]+)\/extraction-contract$/);
  if (extractionContractMatch && method === 'GET') {
    sendJson(response, 200, getExtractionPromptContract(extractionContractMatch[1]));
    return;
  }
  if (pathname === '/api/architecture/overview' && method === 'GET') {
    sendJson(response, 200, architectureOverview(url.searchParams.get('scene_id') || ''));
    return;
  }
  if (pathname === '/api/architecture/ask' && method === 'POST') {
    const body = await readBody(request);
    const startedAt = performance.now();
    const result = await answerArchitectureQuestion(body.question);
    sendJson(response, 200, { ...result, durationMs: Math.round(performance.now() - startedAt) });
    return;
  }
  const agentMatch = pathname.match(/^\/api\/agents\/([^/]+)$/);
  if (agentMatch && method === 'PUT') {
    sendJson(response, 200, updateAgent(agentMatch[1], await readBody(request)));
    return;
  }

  if (pathname === '/api/conversations' && method === 'GET') {
    const userId = assertUserAccess(principal, url.searchParams.get('user_id'));
    sendJson(response, 200, listConversations(userId, url.searchParams.get('agent_id')));
    return;
  }
  if (pathname === '/api/conversations' && method === 'POST') {
    const body = await readBody(request);
    const userId = assertUserAccess(principal, body.user_id);
    sendJson(response, 201, createConversation({
      userId,
      agentId: body.agent_id,
      storyId: body.story_id,
      branchId: body.branch_id,
      title: body.title
    }));
    return;
  }
  if (pathname === '/api/artifacts/contract' && method === 'GET') {
    sendJson(response, 200, artifactUploadContract());
    return;
  }
  if (pathname === '/api/artifacts/upload' && method === 'POST') {
    const contract = artifactUploadContract();
    const body = await readBody(request, Math.ceil(contract.maxBytes * 1.45) + 100_000);
    const userId = assertUserAccess(principal, body.user_id);
    const agentId = safeText(body.agent_id, 100).trim();
    const conversationId = safeText(body.conversation_id, 100).trim();
    if (conversationId) {
      const conversation = db.prepare('SELECT user_id, agent_id FROM conversations WHERE id = ?').get(conversationId);
      if (!conversation) throw new HttpError(404, '会话不存在', 'CONVERSATION_NOT_FOUND');
      if (conversation.user_id !== userId || (agentId && conversation.agent_id !== agentId)) {
        throw new HttpError(403, '附件与当前会话作用域不匹配', 'ARTIFACT_SCOPE_FORBIDDEN');
      }
    }
    const encoded = String(body.data_base64 || '').trim();
    if (!encoded || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
      throw new HttpError(400, '附件不是合法 Base64 数据', 'INVALID_ARTIFACT_DATA');
    }
    const bytes = Buffer.from(encoded, 'base64');
    if (!bytes.length || bytes.length > contract.maxBytes) {
      throw new HttpError(400, `单个附件需小于 ${Math.ceil(contract.maxBytes / 1024 / 1024)}MB`, 'ARTIFACT_TOO_LARGE');
    }
    const extension = path.extname(String(body.file_name || '')).toLowerCase();
    if (!contract.allowedExtensions.includes(extension)) {
      throw new HttpError(400, `不支持上传 ${extension || '无扩展名'} 文件`, 'ARTIFACT_TYPE_NOT_ALLOWED');
    }
    const artifact = saveArtifact({
      userId,
      agentId,
      conversationId,
      sourceType: 'uploaded',
      fileName: body.file_name,
      mimeType: body.mime_type,
      bytes
    });
    sendJson(response, 201, artifact);
    return;
  }
  const artifactDownloadMatch = pathname.match(/^\/api\/artifacts\/([^/]+)\/download$/);
  if (artifactDownloadMatch && method === 'GET') {
    const artifact = getArtifact(artifactDownloadMatch[1]);
    if (!artifact) throw new HttpError(404, '附件或产物不存在', 'ARTIFACT_NOT_FOUND');
    assertUserAccess(principal, artifact.user_id);
    sendBuffer(response, 200, readArtifactBytes(artifact), artifact.mime_type, artifact.file_name);
    return;
  }
  const conversationMatch = pathname.match(/^\/api\/conversations\/([^/]+)$/);
  if (conversationMatch && method === 'GET') {
    const userId = assertUserAccess(principal, url.searchParams.get('user_id'));
    sendJson(response, 200, getConversationMessages(conversationMatch[1], userId));
    return;
  }
  const conversationExtractionMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/memory-extraction$/);
  if (conversationExtractionMatch && method === 'GET') {
    const conversation = db.prepare('SELECT user_id FROM conversations WHERE id = ?')
      .get(conversationExtractionMatch[1]);
    if (!conversation) throw new HttpError(404, '会话不存在', 'CONVERSATION_NOT_FOUND');
    const userId = assertUserAccess(principal, conversation.user_id);
    sendJson(response, 200, getConversationMemoryExtractionStatus(conversationExtractionMatch[1], userId));
    return;
  }
  if (conversationExtractionMatch && method === 'POST') {
    const conversation = db.prepare('SELECT user_id FROM conversations WHERE id = ?')
      .get(conversationExtractionMatch[1]);
    if (!conversation) throw new HttpError(404, '会话不存在', 'CONVERSATION_NOT_FOUND');
    const userId = assertUserAccess(principal, conversation.user_id);
    sendJson(response, 200, await extractConversationMemoryNow({
      conversationId: conversationExtractionMatch[1], userId
    }));
    return;
  }

  if (pathname === '/api/chat' && method === 'POST') {
    const body = await readBody(request);
    const message = String(body.message || '').trim();
    if (!message) throw new HttpError(400, '消息不能为空', 'EMPTY_MESSAGE');
    const messageCharacters = Array.from(message).length;
    if (messageCharacters > CHAT_MESSAGE_MAX_CHARACTERS) {
      throw new HttpError(
        400,
        `单条消息最多 ${CHAT_MESSAGE_MAX_CHARACTERS} 字，当前为 ${messageCharacters} 字。`,
        'CHAT_MESSAGE_TOO_LONG',
        { limit: CHAT_MESSAGE_MAX_CHARACTERS, actual: messageCharacters }
      );
    }
    const userId = assertUserAccess(principal, body.user_id);
    const chatRequest = {
      userId,
      agentId: body.agent_id,
      conversationId: body.conversation_id || '',
      previousConversationId: body.previous_conversation_id || '',
      message,
      attachmentIds: Array.isArray(body.attachment_ids) ? body.attachment_ids : []
    };
    if (!String(request.headers.accept || '').includes('application/x-ndjson')) {
      sendJson(response, 200, await chat(chatRequest));
      return;
    }
    beginNdjson(response);
    writeNdjson(response, { type: 'ready' });
    const heartbeat = setInterval(() => writeNdjson(response, { type: 'heartbeat' }), 15_000);
    heartbeat.unref();
    const stopHeartbeat = () => clearInterval(heartbeat);
    response.once('close', stopHeartbeat);
    try {
      const result = await chat({
        ...chatRequest,
        onStreamEvent: (event) => writeNdjson(response, event)
      });
      writeNdjson(response, { type: 'complete', result });
    } catch (error) {
      writeNdjson(response, {
        type: 'error',
        error: {
          message: error.message || '请求处理失败',
          code: error.code || 'REQUEST_FAILED',
          ...(error.details ? { details: error.details } : {})
        }
      });
    } finally {
      stopHeartbeat();
      response.off('close', stopHeartbeat);
    }
    if (!response.writableEnded) response.end();
    return;
  }

  if (pathname === '/api/feedback' && method === 'POST') {
    sendJson(response, 201, createFeedback(principal, await readBody(request)));
    return;
  }

  if (pathname === '/api/memory/maintenance' && method === 'GET') {
    sendJson(response, 200, getMemoryMaintenanceStatus(memoryScopeFromQuery(principal, url.searchParams)));
    return;
  }
  if (pathname === '/api/memory/maintenance/run' && method === 'POST') {
    const body = await readBody(request);
    const scope = memoryScopeWithAccess(principal, body);
    await discoverMaintenanceActivity({ limit: 200 });
    const queued = await enqueueMemoryMaintenance(scope, { reason: 'manual' });
    const result = queued.run?.id ? await processMemoryMaintenanceRun(queued.run.id) : queued;
    sendJson(response, 200, { ...result, maintenance: getMemoryMaintenanceStatus(scope) });
    return;
  }
  const maintenanceDecision = pathname.match(/^\/api\/memory\/maintenance\/proposals\/([^/]+)\/decision$/);
  if (maintenanceDecision && method === 'POST') {
    const body = await readBody(request);
    const scope = memoryScopeWithAccess(principal, body);
    const candidateId = decodeURIComponent(maintenanceDecision[1]);
    const options = { actorId: principal.userId || 'admin', idempotencyKey: `maintenance:${candidateId}` };
    let result;
    if (body.decision === 'apply') {
      result = await applyMemoryMaintenanceCandidate(scope, candidateId, options);
    } else if (body.decision === 'dismiss') {
      result = await rejectMemoryMaintenanceCandidate(scope, candidateId, { ...options, note: body.note || '' });
    } else {
      throw new HttpError(400, '请选择应用或保留原记录', 'MAINTENANCE_DECISION_INVALID');
    }
    sendJson(response, 200, { ...result, maintenance: getMemoryMaintenanceStatus(scope) });
    return;
  }
  if (pathname === '/api/memory/readiness' && method === 'GET') {
    const scope = queryScope(url);
    scope.userId = assertUserAccess(principal, scope.userId);
    sendJson(response, 200, await getMemoryReadiness(scope));
    return;
  }
  if (pathname === '/api/memory/reviews' && method === 'GET') {
    const scope = queryScope(url);
    scope.userId = assertUserAccess(principal, scope.userId);
    sendJson(response, 200, await listMemoryReviews(scope, { limit: 30 }));
    return;
  }
  if (pathname === '/api/memory/reviews' && method === 'POST') {
    const body = await readBody(request);
    const scope = {
      userId: assertUserAccess(principal, body.user_id), agentId: body.agent_id || '',
      storyId: body.story_id || 'main_story', branchId: body.branch_id || 'main'
    };
    sendJson(response, 200, await generateMemoryReview(scope, {
      period: body.period || 'weekly', date: body.date, startDate: body.start_date,
      endDate: body.end_date, topic: body.topic, force: body.force === true
    }));
    return;
  }
  const reviewMatch = pathname.match(/^\/api\/memory\/reviews\/([^/]+)$/);
  if (reviewMatch && method === 'GET') {
    const scope = queryScope(url);
    scope.userId = assertUserAccess(principal, scope.userId);
    const review = await getMemoryReview(decodeURIComponent(reviewMatch[1]), scope);
    if (!review) throw new HttpError(404, '回顾记录不存在', 'REVIEW_NOT_FOUND');
    sendJson(response, 200, review);
    return;
  }
  const entityRepairMatch = pathname.match(/^\/api\/memory\/entities\/([^/]+)\/repair$/);
  if (entityRepairMatch && method === 'GET') {
    const scope = queryScope(url);
    scope.userId = assertUserAccess(principal, scope.userId);
    sendJson(response, 200, await getEntityRepairDetails(scope, decodeURIComponent(entityRepairMatch[1])));
    return;
  }
  if (['/api/memory/entities/merge', '/api/memory/entities/split'].includes(pathname) && method === 'POST') {
    const body = await readBody(request);
    const scope = {
      userId: assertUserAccess(principal, body.user_id), agentId: body.agent_id || '',
      storyId: body.story_id || 'main_story', branchId: body.branch_id || 'main'
    };
    const operation = pathname.endsWith('/merge') ? mergeEntities : splitEntity;
    sendJson(response, 200, await operation(scope, body));
    return;
  }
  const contextMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/context$/);
  if (contextMatch && method === 'GET') {
    const userId = assertUserAccess(principal, url.searchParams.get('user_id'));
    const conversation = db.prepare('SELECT * FROM conversations WHERE id = ? AND user_id = ?')
      .get(decodeURIComponent(contextMatch[1]), userId);
    if (!conversation) throw new HttpError(404, '会话不存在', 'CONVERSATION_NOT_FOUND');
    sendJson(response, 200, getConversationContextStatus(conversation));
    return;
  }
  if (pathname === '/api/memory/schemas' && method === 'GET') {
    sendJson(response, 200, decodeRows(listMemorySchemas(), ['default_json', 'constraints_json']));
    return;
  }
  if (pathname === '/api/memory/schemas' && method === 'POST') {
    sendJson(response, 201, saveSchema(await readBody(request)));
    return;
  }
  const schemaMatch = pathname.match(/^\/api\/memory\/schemas\/([^/]+)$/);
  if (schemaMatch && method === 'PUT') {
    sendJson(response, 200, saveSchema(await readBody(request), schemaMatch[1]));
    return;
  }

  if (pathname === '/api/memory/values' && method === 'GET') {
    const scope = queryScope(url);
    scope.userId = assertUserAccess(principal, scope.userId);
    const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(scope.agentId);
    if (!scope.userId || !agent) throw new Error('查询记忆需要有效的 user_id 和 agent_id');
    sendJson(response, 200, listMemoryForAdmin(scope, agent.scenario_type));
    return;
  }
  const memoryValueMatch = pathname.match(/^\/api\/memory\/values\/(.+)$/);
  if (memoryValueMatch && method === 'PUT') {
    const body = await readBody(request);
    sendJson(response, 200, setMemoryValue(decodeURIComponent(memoryValueMatch[1]), body.value, {
      userId: body.user_id,
      agentId: body.agent_id,
      storyId: body.story_id || 'main_story',
      branchId: body.branch_id || 'main'
    }, { sourceType: 'admin_manual', reason: body.reason || '管理员手动修改' }));
    return;
  }
  if (pathname === '/api/memory/history' && method === 'GET') {
    const userId = assertUserAccess(principal, url.searchParams.get('user_id'));
    const agentId = url.searchParams.get('agent_id') || '';
    const key = url.searchParams.get('key');
    const rows = db.prepare(`SELECT mh.*, ms.key, ms.label, mv.agent_id, mv.story_id, mv.branch_id
      FROM memory_history mh
      JOIN memory_schemas ms ON ms.id = mh.schema_id
      JOIN memory_values mv ON mv.id = mh.memory_value_id
      WHERE mh.user_id = ? AND (mv.agent_id = '' OR mv.agent_id = ?)
        AND (? = '' OR ms.key = ?) ORDER BY mh.created_at DESC LIMIT 200`)
      .all(userId, agentId, key || '', key || '');
    sendJson(response, 200, decodeRows(rows, ['old_value_json', 'new_value_json']));
    return;
  }
  if (pathname === '/api/memory/graph' && method === 'GET') {
    const scope = queryScope(url);
    scope.userId = assertUserAccess(principal, scope.userId);
    sendJson(response, 200, listGraph(scope, {
      includeHistory: url.searchParams.get('include_history') === 'true',
      validAt: url.searchParams.get('valid_at') || '',
      knownAt: url.searchParams.get('known_at') || ''
    }));
    return;
  }
  if (pathname === '/api/memory/events' && method === 'GET') {
    const scope = queryScope(url);
    scope.userId = assertUserAccess(principal, scope.userId);
    sendJson(response, 200, listEvents(scope, {
      includeHistory: url.searchParams.get('include_history') === 'true',
      order: url.searchParams.get('order') === 'created' ? 'created' : 'story',
      validAt: url.searchParams.get('valid_at') || '',
      knownAt: url.searchParams.get('known_at') || ''
    }));
    return;
  }
  if (pathname === '/api/memory/retrieval-test' && method === 'POST') {
    const body = await readBody(request);
    const query = safeText(body.query, 12000).trim();
    const scope = {
      userId: assertUserAccess(principal, body.user_id),
      agentId: body.agent_id || '',
      storyId: body.story_id || 'main_story',
      branchId: body.branch_id || 'main'
    };
    const user = db.prepare("SELECT * FROM users WHERE id = ? AND status = 'active'").get(scope.userId);
    const agent = db.prepare('SELECT * FROM agents WHERE id = ? AND enabled = 1').get(scope.agentId);
    if (!query) throw new Error('请输入召回测试 Query');
    if (!user || !agent) throw new Error('召回测试需要有效的用户和角色');
    let contextMessages = [];
    if (body.conversation_id) {
      const conversation = db.prepare(`SELECT * FROM conversations
        WHERE id = ? AND user_id = ? AND agent_id = ?`).get(body.conversation_id, scope.userId, scope.agentId);
      if (conversation) {
        contextMessages = db.prepare(`SELECT role, content, created_at FROM (
          SELECT role, content, created_at FROM messages WHERE conversation_id = ?
          ORDER BY created_at DESC LIMIT 6) ORDER BY created_at`).all(conversation.id);
      }
    }
    const startedAt = performance.now();
    const retrieval = await retrieveMemory(query, scope, { contextMessages });
    retrieval.answerability = await assessMemoryAnswerability(query, retrieval);
    const scene = db.prepare('SELECT id, name FROM scenes WHERE id = ?').get(agent.scene_id);
    sendJson(response, 200, {
      query,
      scope,
      scene,
      durationMs: Math.round(performance.now() - startedAt),
      retrieval,
      injectionPreview: formatRetrievedMemory(retrieval)
    });
    return;
  }

  if (pathname === '/api/plots' && method === 'GET') {
    let scope = null;
    if (url.searchParams.get('user_id')) {
      scope = queryScope(url);
      scope.userId = assertUserAccess(principal, scope.userId);
    } else if (platformEnabled() || principal.role === 'user') {
      scope = {
        userId: principal.userId,
        agentId: url.searchParams.get('agent_id') || '',
        storyId: 'main_story',
        branchId: 'main'
      };
    }
    sendJson(response, 200, listPlots(url.searchParams.get('agent_id'), scope));
    return;
  }
  if (pathname === '/api/plots' && method === 'POST') {
    sendJson(response, 201, savePlot(await readBody(request)));
    return;
  }
  const plotMatch = pathname.match(/^\/api\/plots\/([^/]+)$/);
  if (plotMatch && method === 'PUT') {
    sendJson(response, 200, savePlot(await readBody(request), plotMatch[1]));
    return;
  }

  if (pathname === '/api/triggers' && method === 'GET') {
    sendJson(response, 200, decodeRows(listTriggers(url.searchParams.get('agent_id')), ['condition_json', 'actions_json']));
    return;
  }
  if (pathname === '/api/triggers' && method === 'POST') {
    sendJson(response, 201, saveTrigger(await readBody(request)));
    return;
  }
  const triggerMatch = pathname.match(/^\/api\/triggers\/([^/]+)$/);
  if (triggerMatch && method === 'PUT') {
    sendJson(response, 200, saveTrigger(await readBody(request), triggerMatch[1]));
    return;
  }

  if (pathname === '/api/tools' && method === 'GET') {
    sendJson(response, 200, decodeRows(listTools(), ['input_schema_json', 'config_json']));
    return;
  }

  if (pathname === '/api/props/templates/skill.zip' && method === 'GET') {
    sendBuffer(response, 200, skillTemplateZip(), 'application/zip', 'memory-agent-skill-template.zip');
    return;
  }
  if (pathname === '/api/props/templates/mcp.json' && method === 'GET') {
    sendBuffer(response, 200, mcpTemplateBuffer(), 'application/json; charset=utf-8', 'memory-agent-mcp-template.json');
    return;
  }
  if (pathname === '/api/props' && method === 'GET') {
    const agentId = url.searchParams.get('agent_id') || '';
    let scope = null;
    if (url.searchParams.get('user_id') || platformEnabled() || principal.role === 'user') {
      const userId = assertUserAccess(principal, url.searchParams.get('user_id') || principal.userId);
      scope = {
        userId,
        agentId,
        storyId: url.searchParams.get('story_id') || 'main_story',
        branchId: url.searchParams.get('branch_id') || 'main'
      };
    }
    sendJson(response, 200, listProps(agentId, scope, { includeDrafts: principal.role === 'admin' }));
    return;
  }
  if (pathname === '/api/props' && method === 'POST') {
    sendJson(response, 201, saveProp(await readBody(request, 8_000_000)));
    return;
  }
  const propMatch = pathname.match(/^\/api\/props\/([^/]+)$/);
  if (propMatch && method === 'PUT') {
    sendJson(response, 200, saveProp(await readBody(request), propMatch[1]));
    return;
  }

  if (pathname === '/api/traces' && method === 'GET') {
    const conversationId = url.searchParams.get('conversation_id');
    const conversation = db.prepare('SELECT user_id FROM conversations WHERE id = ?').get(conversationId);
    if (!conversation) throw new HttpError(404, '会话不存在', 'CONVERSATION_NOT_FOUND');
    assertUserAccess(principal, conversation.user_id);
    sendJson(response, 200, listTraces(conversationId, url.searchParams.get('limit') || 50));
    return;
  }
  const traceReplayMatch = pathname.match(/^\/api\/traces\/([^/]+)\/replay-no-short-term$/);
  if (traceReplayMatch && method === 'POST') {
    const sourceTrace = getTrace(traceReplayMatch[1]);
    if (!sourceTrace) throw new HttpError(404, 'Trace 不存在', 'TRACE_NOT_FOUND');
    assertUserAccess(principal, sourceTrace.user_id);
    sendJson(response, 201, await replayTraceWithoutShortTermMemory({
      sourceTraceId: sourceTrace.id
    }));
    return;
  }
  const traceMatch = pathname.match(/^\/api\/traces\/([^/]+)$/);
  if (traceMatch && method === 'GET') {
    const trace = getTrace(traceMatch[1]);
    if (!trace) {
      sendJson(response, 404, { error: 'Trace 不存在' });
      return;
    }
    assertUserAccess(principal, trace.user_id);
    sendJson(response, 200, trace);
    return;
  }

  sendJson(response, 404, { error: '接口不存在' });
}

function serveStatic(response, pathname) {
  const requested = pathname === '/' ? '/index.html' : pathname;
  const vendorFile = vendorFiles.get(requested);
  const filePath = vendorFile || path.resolve(publicDir, `.${requested}`);
  const isPublicFile = filePath === publicDir || filePath.startsWith(`${publicDir}${path.sep}`);
  if ((!vendorFile && !isPublicFile) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    sendJson(response, 404, { error: '页面不存在' });
    return;
  }
  const assetOrigin = platformEnabled() && process.env.PLATFORM_PUBLIC_ORIGIN ? new URL(process.env.PLATFORM_PUBLIC_ORIGIN).origin : '';
  const platformSource = /^https?:\/\//.test(assetOrigin) ? ' ' + assetOrigin : '';
  response.writeHead(200, {
    'Content-Type': mimeTypes[path.extname(filePath)] || 'application/octet-stream',
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'Content-Security-Policy': `default-src 'self'; script-src 'self' https://unpkg.com${platformSource}; style-src 'self' 'unsafe-inline'${platformSource}; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'`
  });
  if (filePath === path.join(publicDir, 'index.html')) {
    let markup = fs.readFileSync(filePath, 'utf8').replaceAll('__APP_BASE_PATH__', config.basePath);
    if (platformEnabled()) {
      const loginUrl = platformLoginUrl().replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
      markup = markup.replace('<body>', `<body data-platform="true" data-platform-login-url="${loginUrl}">`)
        .replace(/  <div id="loginOverlay"[\s\S]*?(?=  <div id="app")/, '')
        .replace('class="workspace-loading hidden"', 'class="workspace-loading"');
    }
    response.end(platformWorkspaceShell(markup));
    return;
  }
  if (path.extname(filePath) === '.html') {
    response.end(platformWorkspaceShell(fs.readFileSync(filePath, 'utf8')));
    return;
  }
  fs.createReadStream(filePath).pipe(response);
}

async function handleRequest(request, response) {
  const url = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);
  try {
    if (config.basePath && url.pathname === config.basePath) {
      response.writeHead(308, { Location: `${config.basePath}/` });
      response.end();
      return;
    }
    const routedUrl = new URL(url);
    if (config.basePath && url.pathname.startsWith(`${config.basePath}/`)) {
      routedUrl.pathname = url.pathname.slice(config.basePath.length) || '/';
    }
    if (routedUrl.pathname.startsWith('/api/') || routedUrl.pathname.startsWith('/v1/')) {
      await handleApi(request, response, routedUrl);
    }
    else serveStatic(response, routedUrl.pathname);
  } catch (error) {
    if (response.headersSent) {
      if (!response.writableEnded) response.end();
      return;
    }
    sendJson(response, error.status || 400, {
      error: error.message || '请求处理失败',
      code: error.code || 'REQUEST_FAILED',
      ...(error.details ? { details: error.details } : {})
    });
  }
}

export const server = http.createServer(async (request, response) => {
  const healthPath = (request.url || '').split('?')[0];
  if (platformEnabled() && [config.basePath + '/api/health', '/api/health'].includes(healthPath)) {
    sendJson(response, 200, { ok: true, service: 'memory', platform_managed: true });
    return;
  }
  try {
    await protectPlatformRequest(request, response, async () => {
      if (await platformWorkspaceRequest(request, response)) return;
      await handleRequest(request, response);
    });
  } catch {
    if (!response.headersSent) sendJson(response, 503, {error:'平台连接暂时不可用，请稍后重试',code:'PLATFORM_UNAVAILABLE'});
    else if (!response.writableEnded) response.end();
  }
});

let entityRepairRecoveryTimer = null;
let entityRepairRecovery = null;

function recoverEntityRepairIndexes() {
  if (entityRepairRecovery) return entityRepairRecovery;
  entityRepairRecovery = (async () => {
    const scopes = db.prepare(`SELECT DISTINCT user_id, agent_id, story_id, branch_id FROM entity_repairs
      WHERE projection_status = 'pending' ORDER BY created_at LIMIT 8`).all();
    for (const scope of scopes) {
      await replayEntityRepairProjections({
        userId: scope.user_id, agentId: scope.agent_id, storyId: scope.story_id, branchId: scope.branch_id
      });
    }
  })().catch(() => {
    // Failed projections remain pending in the audit ledger for the next pass.
  }).finally(() => { entityRepairRecovery = null; });
  return entityRepairRecovery;
}

server.on('listening', () => {
  startMemoryMaintenanceWorker();
  startMemoryJobWorker();
  startDeepAgentWorker();
  void recoverEntityRepairIndexes();
  entityRepairRecoveryTimer = setInterval(() => { void recoverEntityRepairIndexes(); }, 30_000);
  entityRepairRecoveryTimer.unref?.();
});
server.on('close', () => {
  stopMemoryMaintenanceWorker();
  clearInterval(entityRepairRecoveryTimer);
  stopMemoryJobWorker();
  void stopDeepAgentWorker();
  void closeSandboxRuntime();
});

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  server.listen(config.port, config.host, () => {
    console.log(`Memory Agent Studio: http://${config.host}:${config.port}${config.basePath || '/'}`);
  });
}
