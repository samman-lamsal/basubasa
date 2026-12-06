-- BLOCKED REVIEW DRAFT. No historical identity evidence has been supplied.
-- Do not run this file. Existing nullable expansion does not authorize backfill.
DO $blocked$
BEGIN
    RAISE EXCEPTION 'Reviewed historical evidence and classification privileges required';
END;
$blocked$;

/* Classification protocol (not executable SQL):
1. Verify original writer/deployment history, all alternate writers, immutable
   account-type history and independently reviewed creation attestations.
   Original source alone cannot establish how any historical row was created.
2. Aggregate preflight by record kind and evidence class. No row exports.
3. A dedicated reviewed classification principal may change NULL -> evidenced
   mode only; runtime principals must not gain this permission. Exact privilege
   and function definitions await installed roles/triggers/FKs.
4. Apply bounded, resumable transactions keyed to reviewed evidence. Match the
   original id, owner, context, NULL mode and observed alias state on UPDATE.
   Recheck owner/context/format and conflicting evidence under appropriate locks.
   Never use alias IS NULL or current account_type as proof of normal history.
5. Reconcile changed/conflicting/skipped counts and concurrent inserts. Include
   comments and each notification origin; parent post mode is not actor mode.
6. Retain ambiguous records as NULL. Do not add table-wide NOT NULL while these
   records remain. Require explicit mode on new writes through verified guards.
7. Freeze classified identity; permit reviewed deletion/moderation actions. The
   current post enforcement sketch disallows NULL -> mode and must be reconciled
   with the restricted classification phase before installation.
8. Remove classification privileges after accepted reconciliation. Retain audit
   references according to reviewed deletion/report-retention policy.

No evidence table, role, trigger ordering, privileged bypass or backfill cohort
is invented here. SQL cannot be finalized until those dependencies are reviewed.
*/
