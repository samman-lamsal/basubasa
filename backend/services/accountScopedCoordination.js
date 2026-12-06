"use strict";

// Shared account key contract with the accepted session SQL and proposed Comment
// V2 SQL. JS activation remains fenced by commentV2AccountScopedGate; identity
// gates must stay false until all participating writers are independently accepted.
// Acquiring a lock is NOT authorization; the caller must recheck durable state
// under row locks in the same transaction, and ensure all competing writers
// participate in an identical ordering protocol.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACCOUNT_LOCK_SQL =
  "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(" +
  "'basubasa:auth-account:v1:' || $1::text, 715005))";
const MAX_ACCOUNTS = 16;

function normalizeAndOrderAccounts(ids) {
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_ACCOUNTS) {
    throw new TypeError('Account lock set must contain 1..16 UUIDs');
  }
  const normalized = ids.map((id) => {
    if (typeof id !== 'string' || !UUID.test(id)) {
      throw new TypeError('Untrusted or invalid account UUID');
    }
    return id.toLowerCase();
  });
  return [...new Set(normalized)].sort();
}

async function acquireAccountScopedLocks(client, accountIds) {
  // Validate entire input before any database statement.
  const ordered = normalizeAndOrderAccounts(accountIds);
  if (!client || typeof client.query !== 'function') {
    throw new TypeError('Transaction client required');
  }
  // Sequential ordering (never Promise.all): same sorted order on every writer.
  for (const id of ordered) {
    await client.query(ACCOUNT_LOCK_SQL, [id]);
  }
  return ordered;
}

module.exports = {
  ACCOUNT_LOCK_SQL,
  normalizeAndOrderAccounts,
  acquireAccountScopedLocks,
};
