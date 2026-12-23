import { and, auditLog, desc, eq, gte, lte, sql, user } from '@kenresoft-cms/database';
import type { Database } from '@kenresoft-cms/database';

export interface AuditLogEntryWithActor {
  id: string;
  actorUserId: string | null;
  actorLabel: string | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: Date;
  actorName: string | null;
  actorEmail: string | null;
}

export interface ListAuditLogFilters {
  actorUserId?: string | undefined;
  action?: string | undefined;
  from?: Date | undefined;
  to?: Date | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
  // Set for every viewer who isn't the Owner: the Owner must not be discoverable by anyone else,
  // so rows where the Owner is the actor, the target of a user-directed action, or named by the
  // email a sign-in attempt was made with, are left out.
  hideOwner?: boolean | undefined;
}

// Left-joined with user (not inner) — actorUserId is nullable for system/pre-account actions
// (owner-recovery, password-reset-by-token), matching how listEntriesWithContentType already
// left-joins its own nullable createdBy for the same reason.
export function listAuditLog(db: Database, filters: ListAuditLogFilters = {}): Promise<AuditLogEntryWithActor[]> {
  const conditions = [
    filters.actorUserId ? eq(auditLog.actorUserId, filters.actorUserId) : undefined,
    filters.action ? eq(auditLog.action, filters.action) : undefined,
    filters.from ? gte(auditLog.createdAt, filters.from) : undefined,
    filters.to ? lte(auditLog.createdAt, filters.to) : undefined,
    filters.hideOwner
      ? sql`(${auditLog.actorUserId} is null or ${auditLog.actorUserId} not in (select id from user where role = 'owner'))
          and not (coalesce(${auditLog.targetType}, '') = 'user' and coalesce(${auditLog.targetId}, '') in (select id from user where role = 'owner'))
          and coalesce(lower(${auditLog.actorLabel}), '') not in (select lower(email) from user where role = 'owner')`
      : undefined,
  ].filter((condition) => condition !== undefined);

  return db
    .select({
      id: auditLog.id,
      actorUserId: auditLog.actorUserId,
      actorLabel: auditLog.actorLabel,
      action: auditLog.action,
      targetType: auditLog.targetType,
      targetId: auditLog.targetId,
      metadata: auditLog.metadata,
      createdAt: auditLog.createdAt,
      actorName: user.name,
      actorEmail: user.email,
    })
    .from(auditLog)
    .leftJoin(user, eq(auditLog.actorUserId, user.id))
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(auditLog.createdAt))
    .limit(filters.limit ?? 100)
    .offset(filters.offset ?? 0);
}

// Deliberately unconditional and irreversible — the caller (routes/admin/audit-log.ts) records
// the clear itself as a new audit-log row immediately after, so the table is never left with no
// trace that a wipe happened, by whom, and when.
export async function clearAuditLog(db: Database): Promise<void> {
  await db.delete(auditLog);
}
