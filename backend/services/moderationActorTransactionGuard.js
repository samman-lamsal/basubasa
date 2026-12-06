'use strict';

// Authorization belongs inside the same transaction as the moderation write.
// Middleware checks before BEGIN are only an early rejection, not a durable
// permission for an account whose role, status, auth version or session changes.
// Call AFTER account-scoped coordination (when enabled) and BEFORE any mutation.
function refusal(code) {
  const error = new Error('Moderator authorization changed');
  error.code = code;
  return error;
}

async function assertModerationActorInTransaction(client, req, adminOnly = false) {
  const user = req?.user;
  const role = adminOnly ? req?.admin : req?.moderator;
  if (!client || typeof client.query !== 'function' ||
      !user || typeof user.id !== 'string' ||
      typeof user.sessionId !== 'string' ||
      !Number.isSafeInteger(user.authVersion) ||
      !role || role.accountId !== user.id ||
      !(adminOnly ? role.role === 'admin' : ['moderator', 'admin'].includes(role.role))) {
    throw refusal('MODERATION_AUTH_REVOKED');
  }

  // The restricted runtime role must use the separately reviewed SECURITY
  // DEFINER functions installed by 20261023_moderator_restricted_role_fix.sql.
  // A missing function (42883) aborts the active PostgreSQL transaction. Do NOT
  // try a direct-table fallback: the transaction is already aborted, and
  // broad table privileges must never be a substitute for this migration.
  // The transaction owner rolls back and fails closed if either call fails.
  const result = await client.query(
    `SELECT id, role, status, auth_version, deactivated_at, deletion_requested_at
       FROM public.basubasa_lock_account_for_share($1)`, [user.id]);
  if (result.rowCount !== 1 || !result.rows[0]) throw refusal('MODERATION_AUTH_REVOKED');
  const account = result.rows[0];
  if (account.status !== 'active' || account.role !== role.role ||
      account.auth_version !== user.authVersion ||
      account.deactivated_at != null || account.deletion_requested_at != null ||
      !(adminOnly ? account.role === 'admin' : ['moderator', 'admin'].includes(account.role))) {
    throw refusal('MODERATION_ACTOR_FORBIDDEN');
  }

  // A session row share lock prevents concurrent revocation from committing
  // first. The guard intentionally requires the restricted lock function.
  const session = await client.query(
    `SELECT id FROM public.basubasa_lock_session_for_share($1, $2)`,
    [user.sessionId, user.id]);
  if (session.rowCount !== 1) throw refusal('MODERATION_AUTH_REVOKED');
}

function sendModerationAuthFailure(res, error, transactionState) {
  // Never describe a write as cleanly rejected if rollback itself failed.
  if (transactionState.discardError) return false;
  if (error?.code === 'MODERATION_AUTH_REVOKED') {
    res.status(401).json({success:false,error:'Invalid or revoked moderation session'});
    return true;
  }
  // Fail-closed coordination refusal (scope changed, or content removal while the
  // identity gates are open). The transaction was already rolled back by the caller.
  if (error?.code === 'MODERATION_SCOPE_UNAVAILABLE') {
    res.status(409).json({success:false,error:'Moderation scope changed or action unavailable; refresh before retrying'});
    return true;
  }
  if (error?.code === 'MODERATION_ACTOR_FORBIDDEN') {
    res.status(403).json({success:false,error:'Moderator access no longer permitted'});
    return true;
  }
  return false;
}

module.exports = {assertModerationActorInTransaction,sendModerationAuthFailure};
