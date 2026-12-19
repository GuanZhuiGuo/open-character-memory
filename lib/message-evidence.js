import { config } from './config.js';
import { db } from './db.js';

export const evidenceTables = Object.freeze(['claim_evidence', 'memory_observation_claim_evidence']);

// Message ids have separate foreign keys. Resolve the parent on every read,
// and let only the extracting job read its own still-queued observation.
export function scopedMessage(scope, id, extractingObservationId = '') {
  const tenant = config.memoryService?.tenantId || 'default';
  if (!id || (scope.tenantId !== undefined && scope.tenantId !== tenant)) return null;
  const params = [scope.userId, scope.agentId, scope.storyId, scope.branchId];
  if (!params.every(Boolean)) return null;
  const row = db.prepare(`SELECT m.id,m.role,m.content,m.created_at,m.rowid AS message_rowid,
      'studio' AS origin,c.id AS thread
    FROM messages m JOIN conversations c ON c.id=m.conversation_id AND m.user_id=c.user_id
    WHERE m.id=? AND c.user_id=? AND c.agent_id=? AND c.story_id=? AND c.branch_id=?
      AND NOT EXISTS (SELECT 1 FROM memory_observation_messages WHERE id=m.id)
    UNION ALL SELECT m.id,m.role,m.content,m.created_at,m.rowid,'observe',o.thread_id
    FROM memory_observation_messages m JOIN memory_observations o ON o.id=m.observation_id
    WHERE m.id=? AND o.tenant_id=? AND o.user_id=? AND o.agent_id=? AND o.story_id=? AND o.branch_id=?
      AND (o.status='completed' OR (o.status='queued' AND o.id=?))
      AND NOT EXISTS (SELECT 1 FROM messages WHERE id=m.id)`)
    .get(id, ...params, id, tenant, ...params, extractingObservationId);
  return row && ['user','assistant'].includes(row.role) ? row : null;
}
