import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-view-sources-'));
process.env.DATABASE_PATH = path.join(dir, 'fixture.db');
process.env.TEXT_PROVIDER = 'mock';
process.env.EMBEDDING_PROVIDER = 'mock';
process.env.GRAPH_STORE = 'sqlite';
process.env.MEMORY_TENANT_ID = 'fixture';
const { db, initializeDatabase } = await import('../lib/db.js');
const { observeMemory, forgetMemory, recallMemory } = await import('../lib/memory-service.js');
const { storeEvent, retrieveMemory, setMemoryValue } = await import('../lib/memory.js');
const { hash, localEmbedding } = await import('../lib/utils.js');
const {
  getEventSourceMessage, isMessageSourceSuppressed, ensureMemoryViewsForScope,
  buildEventMemoryViews, evaluateGranularityRouter, syncMemoryViewsForEvent
} = await import('../lib/memory-views.js');
initializeDatabase();
test.after(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

let seq = 0;
const unique = () => 'view_fixture_' + ++seq;
const scopeFor = () => ({ userId: 'user_xiaoyu', agentId: 'agent_linwan', storyId: unique(), branchId: 'main' });
const apiScope = (s) => ({
  tenantId: 'fixture', subjectId: s.userId, agentId: s.agentId, spaceId: s.storyId, branchId: s.branchId
});
const observe = (s, lines, threadId = 'one') => observeMemory({
  scope: apiScope(s), threadId, extractionMode: 'none', idempotencyKey: unique(),
  messages: lines.map((content, i) => ({ content, role: i % 2 ? 'assistant' : 'user' }))
}, { deferFastControls: true });
const event = (s, messageId, extra = {}) => storeEvent({
  event_key: unique(), event_type: 'episode', title: unique(), summary: '独立事件摘要', ...extra
}, s, messageId, { projectGraph: false });
const forget = (s, recordType, recordId, mode) => forgetMemory({
  scope: apiScope(s), idempotencyKey: unique(), recordType, recordId, mode
});
const view = (id, type = 'turn') => db.prepare(`SELECT * FROM memory_views
  WHERE canonical_id = ? AND view_type = ? AND status = 'active'`).get(id, type);

function studio(s, id, text, role = 'user') {
  const time = '2026-01-01T00:00:00.000Z';
  db.prepare(`INSERT OR IGNORE INTO conversations
    (id,user_id,agent_id,story_id,branch_id,title,created_at,updated_at)
    VALUES (?,?,?,?,?,'测试',?,?)`).run(s.storyId, s.userId, s.agentId, s.storyId, s.branchId, time, time);
  db.prepare('INSERT INTO messages(id,conversation_id,user_id,role,content,created_at) VALUES (?,?,?,?,?,?)')
    .run(id, s.storyId, s.userId, role, text, time);
}

test('observe 原话只返回单条证据，检索前文只取同线程已授权的两条且不重复', async () => {
  const s = scopeFor();
  const a = await observe(s, ['不用带出的早期原话', '助手问候', '不关联事件的消息']);
  const b = await observe(s, ['其他会话'], 'two');
  const c = await observe(s, ['我想换工作', '想换到哪里', '上海']);
  await event(s, a.evidenceIds[0]);
  const first = await event(s, a.evidenceIds[1]);
  await event(s, b.evidenceIds[0]);
  await event(s, c.evidenceIds[0]);
  await event(s, c.evidenceIds[0]);
  const question = await event(s, c.evidenceIds[1]);
  const answer = await event(s, c.evidenceIds[2]);
  const original = getEventSourceMessage(question.id, s);
  assert.deepEqual(original, {
    id: c.evidenceIds[1], role: 'assistant', content: '想换到哪里', createdAt: original.createdAt
  });
  assert.ok(Date.parse(original.createdAt));
  const text = view(question.id).source_text;
  assert.match(text, /前文（assistant）：助手问候\n前文（user）：我想换工作\n原话（assistant，.*）：想换到哪里/);
  assert.doesNotMatch(text, /上海|其他会话|早期原话|不关联事件/);
  assert.doesNotMatch(view(first.id).source_text, /换工作|上海/);
  assert.match(view(answer.id).source_text, /前文（assistant）：想换到哪里/);
  assert.doesNotMatch(view(answer.id, 'episode').source_text, /想换到哪里/);
});

test('Studio、observe 核验事件和父记录归属，拒绝跨域、混淆、缺失和未完成证据', async () => {
  const s = scopeFor();
  const a = await observe(s, ['原话']);
  const id = a.evidenceIds[0];
  const row = await event(s, id);
  for (const key of ['userId', 'agentId', 'storyId', 'branchId', 'tenantId']) {
    assert.equal(getEventSourceMessage(row.id, { ...s, [key]: 'other' }), null);
  }
  const other = scopeFor();
  const forged = await event(other, id);
  assert.equal(getEventSourceMessage(forged.id, other), null);
  assert.doesNotMatch(view(forged.id).source_text, /原话/);
  const fromStudio = unique();
  studio(s, fromStudio, '工作台原文');
  const good = await event(s, fromStudio);
  assert.equal(getEventSourceMessage(good.id, s).content, '工作台原文');
  assert.equal(getEventSourceMessage((await event(other, fromStudio)).id, other), null);
  studio(s, id, '同名另一条');
  assert.equal(getEventSourceMessage(row.id, s), null);
  db.prepare('DELETE FROM messages WHERE id = ?').run(id);
  const status = db.prepare('UPDATE memory_observations SET status = ? WHERE id = ?');
  status.run('queued', a.id);
  assert.equal(getEventSourceMessage(row.id, s), null);
  assert.match(buildEventMemoryViews(row.id)[0].text, /原话/);
  status.run('failed', a.id);
  assert.equal(getEventSourceMessage(row.id, s), null);
  const repair = await ensureMemoryViewsForScope(s);
  assert.equal(repair.backfilledEvents, 1);
  assert.doesNotMatch(view(row.id, 'episode').source_text, /原话/);
  status.run('completed', a.id);
  assert.equal(getEventSourceMessage(row.id, s).content, '原话');
  const pending = syncMemoryViewsForEvent(row.id);
  db.prepare('DELETE FROM memory_observation_messages WHERE id = ?').run(id);
  assert.equal((await pending).status, 'stale_source');
  assert.equal(getEventSourceMessage(row.id, s), null);
});

test('旧索引回填原子、幂等，仅变更受影响视图，不混用同维度异模型向量', async () => {
  const s = scopeFor();
  const a = await observe(s, ['想去南极看企鹅']);
  const row = await event(s, a.evidenceIds[0]);
  const retained = view(row.id, 'summary');
  db.prepare(`UPDATE memory_views SET source_text = ?, content_hash = ?
    WHERE canonical_id = ? AND view_type IN ('turn','episode')`).run('旧摘要', hash('旧摘要'), row.id);
  db.exec(`CREATE TEMP TRIGGER fail_partial BEFORE UPDATE ON memory_views WHEN NEW.view_type = 'episode'
    BEGIN SELECT RAISE(ABORT, 'fixture rollback'); END;`);
  await assert.rejects(ensureMemoryViewsForScope(s), /fixture rollback/);
  db.exec('DROP TRIGGER fail_partial');
  assert.equal(view(row.id).source_text, '旧摘要');
  assert.equal((await ensureMemoryViewsForScope({ ...s, tenantId: 'other' })).backfilledEvents, 0);
  assert.equal((await ensureMemoryViewsForScope(s)).backfilledEvents, 1);
  assert.equal((await ensureMemoryViewsForScope(s)).backfilledEvents, 0);
  assert.deepEqual(view(row.id, 'summary'), retained);
  assert.match(view(row.id, 'episode').source_text, /想去南极看企鹅/);
  const turn = view(row.id);
  assert.equal(turn.embedding_source, 'local_backfill');
  assert.equal(turn.embedding_model, 'local-hash-embedding-v1');
  assert.deepEqual(JSON.parse(turn.vector_json), localEmbedding(turn.source_text));
  const stats = (model) => evaluateGranularityRouter({
    query: '企鹅', queryEmbedding: { model, vector: localEmbedding(turn.source_text), fallback: false },
    views: [turn], eventIds: [row.id], scope: s,
    strategy: { vectorEnabled: true, keywordEnabled: true }
  }).stats.find((item) => item.viewType === 'turn');
  assert.equal(stats('different-model').compatibleCount, 0);
  assert.equal(stats(turn.embedding_model).compatibleCount, 1);
  db.prepare("UPDATE embeddings SET model='different-model' WHERE owner_id=?").run(row.id);
  const result = await retrieveMemory('独立事件摘要', s);
  const diagnostic = result.diagnostics.candidates.find((item) => item.id === row.id);
  assert.equal(diagnostic.vectorCompatible, false);
});

test('撤回、彻底删除或更正后不再通过同源事件和相邻轮次提取旧话', async () => {
  for (const recordType of ['event', 'claim']) {
    for (const mode of ['retract', 'erase']) {
      const s = scopeFor();
      const a = await observe(s, ['曾经喜欢滑雪', '后来呢']);
      const first = await event(s, a.evidenceIds[0], {
        claims: [{ subject: { name: '小乐', type: 'person' }, predicate: '爱好', object: '滑雪' }]
      });
      const sibling = await event(s, a.evidenceIds[0]);
      const next = await event(s, a.evidenceIds[1]);
      assert.match(view(next.id).source_text, /曾经喜欢滑雪/);
      const target = recordType === 'event' ? first.id
        : db.prepare('SELECT id FROM claims WHERE event_id = ?').get(first.id).id;
      await forget(s, recordType, target, mode);
      assert.equal(isMessageSourceSuppressed(a.evidenceIds[0], s), true);
      assert.equal(isMessageSourceSuppressed(a.evidenceIds[1], s), false);
      assert.equal(isMessageSourceSuppressed(a.evidenceIds[0], scopeFor()), false);
      assert.equal(getEventSourceMessage(sibling.id, s), null);
      assert.equal(getEventSourceMessage(first.id, s), null);
      await ensureMemoryViewsForScope(s);
      assert.doesNotMatch(view(next.id).source_text, /曾经喜欢滑雪/);
      assert.doesNotMatch(view(sibling.id, 'episode').source_text, /曾经喜欢滑雪/);
    }
  }
  const s = scopeFor();
  const a = await observe(s, ['喜欢橙子', '喜欢苹果']);
  const first = await event(s, a.evidenceIds[0]);
  await event(s, a.evidenceIds[1], { event_key: first.eventKey, operation: 'supersede' });
  assert.equal(isMessageSourceSuppressed(a.evidenceIds[0], s), true);
  assert.equal(isMessageSourceSuppressed(a.evidenceIds[1], s), false);
});

test('遗忘结构化字段后，该字段先前版本不能通过同域原话重新带出', async () => {
  for (const mode of ['retract', 'erase']) {
    const s = scopeFor();
    const key = 'identity.preferred_address';
    const first = (await observe(s, ['以后叫我小一'])).evidenceIds[0];
    const second = (await observe(s, ['以后叫我小二'])).evidenceIds[0];
    const sibling = await event(s, first);
    setMemoryValue(key, '小一', s, { sourceMessageId: first });
    setMemoryValue(key, '小二', s, { sourceMessageId: second });
    await forgetMemory({ scope: apiScope(s), idempotencyKey: unique(), recordType: 'structured', key, mode });
    assert.equal(isMessageSourceSuppressed(first, s), true);
    assert.equal(isMessageSourceSuppressed(second, s), true);
    assert.equal(getEventSourceMessage(sibling.id, s), null);
  }
});

test('独立声明只引用同线索的已完成观察，助手建议需本人接续，遗忘同步清理关联', async () => {
  const { storeSemanticClaim } = await import('../lib/memory.js');
  const s = scopeFor();
  const offer = await observe(s, ['去哪散步？', '可以去河滨公园。']);
  const suggestion = { subject: { name: '散步', type: 'concept' }, predicate: '角色建议地点',
    object: '河滨公园', memory_kind: 'assistant_reference', cardinality: 'set' };
  const store = (id, level) => storeSemanticClaim({ ...suggestion, evidence_level: level, evidence_message_ids: [id] },
    s, id, { validationMode: 'strict', projectGraph: false });
  const assistantId = offer.evidenceIds[1];
  await assert.rejects(store(assistantId, 'explicit'), /requires_user_evidence/);
  const provisional = await store(assistantId, 'assistant_utterance');
  assert.equal(provisional.evidenceCount, 1);
  await assert.rejects(storeSemanticClaim({ subject: { name: '用户', type: 'person' }, predicate: '喜欢',
    object: '河滨公园', memory_kind: 'preference', evidence_message_ids: offer.evidenceIds },
    s, assistantId, { validationMode: 'strict', projectGraph: false }), /not_grounded/);
  await assert.rejects(storeSemanticClaim({ subject: { name: '散步', type: 'concept' }, predicate: '偏好',
    object: '河滨公园', memory_kind: 'preference', evidence_message_ids: offer.evidenceIds },
    s, assistantId, { validationMode: 'strict', projectGraph: false }), /not_grounded/);
  for (const response of ['我不喜欢这个，别提了。','我不去河滨公园。','跳过这个话题吧。','No, I do not want that.']) {
    const refusal = await observe(s, [response]);
    await assert.rejects(store(refusal.evidenceIds[0], 'accepted'), /not_accepted/);
  }
  assert.equal(db.prepare('SELECT canonicality FROM claims WHERE id=?').get(provisional.id).canonicality, 'provisional');
  const unrelated = await observe(s, ['我就去河滨公园。'], 'two');
  await assert.rejects(store(unrelated.evidenceIds[0], 'accepted'), /requires_later_user_evidence/);
  const reply = await observe(s, ['我就去河滨公园。']);
  const accepted = await store(reply.evidenceIds[0], 'accepted');
  assert.equal(accepted.id, provisional.id);
  assert.equal(accepted.evidenceCount, 2);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM claim_evidence WHERE claim_id=?').get(accepted.id).n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM all_claim_evidence WHERE claim_id=?').get(accepted.id).n, 2);
  await forget(s, 'claim', accepted.id, 'erase');
  assert.ok(isMessageSourceSuppressed(assistantId, s));
  assert.ok(isMessageSourceSuppressed(reply.evidenceIds[0], s));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM all_claim_evidence WHERE claim_id=?').get(accepted.id).n, 0);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('删除声明之后，关联的事件摘要和图关系不再通过模型上下文返回', async () => {
  const s = scopeFor();
  const a = await observe(s, ['公司代号是松果计划。']);
  const stored = await event(s, a.evidenceIds[0], {
    title: '公司代号是松果计划', summary: '用户的公司代号是松果计划。',
    claims: [{ subject: { name: '公司', type: 'organization' }, predicate: '代号', object: '松果计划' }],
    relations: [{ source: { name: '公司', type: 'organization' }, predicate: '代号', target: { name: '松果计划', type: 'concept' } }]
  });
  const recall = () => recallMemory({ scope: apiScope(s), query: '公司代号是什么？' });
  assert.match(JSON.stringify((await recall()).blocks), /松果计划/);
  const claim = db.prepare('SELECT id FROM claims WHERE event_id=?').get(stored.id);
  await forget(s, 'claim', claim.id, 'erase');
  const { events, blocks, facts, relations } = await recall();
  assert.doesNotMatch(JSON.stringify({ events, blocks, facts, relations }), /松果计划/);
});
