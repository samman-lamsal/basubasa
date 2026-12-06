"use strict";

const { assessReadiness } = require("../services/identityReadinessVerifier");

async function main() {
    console.log("=== BASUBASA IDENTITY READINESS VERIFICATION ===");
    const report = await assessReadiness();
    console.log("Runtime Fence States:");
    console.log(`  IDENTITY_SCHEMA_READY  : ${report.identitySchemaReadyFlag}`);
    console.log(`  IDENTITY_WRITERS_READY : ${report.identityWritersReadyFlag}`);
    console.log("Static Signals (advisory text matches, NOT proof of a complete writer inventory):");
    for (const [name, value] of Object.entries(report.staticSignals)) {
        console.log(`  ${name.padEnd(32)}: ${value ? "SIGNAL_PRESENT" : "SIGNAL_ABSENT"}`);
    }
    console.log(`  Database Target Verified   : ${report.databaseVerified ? "PASS" : "PENDING_DATABASE_EXECUTION"}`);
    console.log(`  Ready For Cutover Review   : ${report.readyForCutoverReview ? "YES" : "NO"}`);
    console.log(`\nRemaining Blockers (${report.remainingBlockers.length}):`);
    for (const b of report.remainingBlockers) {
        console.log(`  - [PENDING] ${b}`);
    }
    console.log(`\nActivation Gate:\n  ${report.activationGate}\n`);
}

if (require.main === module) {
    main().catch(err => {
        console.error("Verification failed:", err);
        process.exit(1);
    });
}

module.exports = { main };

