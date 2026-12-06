"use strict";
// REVIEW ONLY: opt-in *denial* of the historic R2-first file-stream transport.
// The denial flag can never activate a new writer, grant an R2 capability,
// allow public delivery, or authorize deletion. The reviewed journal-backed
// byte uploader remains separately source-closed until deployment acceptance.
// All uploadFile callers currently use the unjournaled path. If new callers
// are introduced, this policy must be reviewed before cutover.
const STRICT_RELEASE_APPROVED_IN_SOURCE = false;
const REFUSE_ENV = "BASUBASA_REFUSE_UNJOURNALED_R2_FILE_WRITES";

function isLegacyRefusalActive() {
    // An operator can turn legacy writes OFF, never turn journal writers ON.
    return STRICT_RELEASE_APPROVED_IN_SOURCE || process.env[REFUSE_ENV] === "1";
}
function refuseLegacyR2Write(source) {
    if (!isLegacyRefusalActive()) return;
    const err = new Error("Unjournaled R2 file upload disabled; deployment cutover not accepted");
    err.code = "R2_LEGACY_WRITER_DISABLED";
    err.source = source;
    throw err;
}
module.exports = {isLegacyRefusalActive,refuseLegacyR2Write};
