'use strict';
const {ownValue}=require('./safeErrorLog');
// Provider-controlled names/codes are data, not safe diagnostics. Only fixed
// categories may enter scan persistence or scheduler logs. Do not read getters,
// message, stack, cause, response bodies or inherited properties.
const CODES=new Set([
 'DailyModerationCapReached','MissingReceipt','ECONNRESET','ECONNREFUSED','ETIMEDOUT',
 'ScannerBytesUnavailable','ScannerDigestMismatch','ScannerDecisionInvalid',
 'ScannerImageEvidenceInvalid','ScannerVideoFrameEvidenceRequired',
 'ScannerReviewFramesInvalid','ScannerFlaggedFramesInvalid','FlaggedFrameMustRequireReview',
 'VideoSamplerDigestMismatch','RestrictedScannerAttemptFailed','ScannerStagingDisabled',
 'ModerationCycleAlreadyRunning','ScannerFailureCommitUncertain','ScannerResultCommitUncertain',
 'R2_SCANNER_CONTENT_NOT_ATTESTED',
 'ScannerDatabaseCONNECTFailed','ScannerDatabaseBEGINFailed','ScannerDatabaseROLEFailed',
 'ScannerDatabaseOPERATIONFailed','ScannerDatabaseCOMMITFailed'
]);
function moderationFailureCode(error,fallback='ScannerReadOrModelFailure'){
 for(const key of ['code','name']){
  const value=ownValue(error,key);
  if(typeof value==='string'&&CODES.has(value))return value;
 }
 return fallback==='ModerationWorkerError'?'ModerationWorkerError':'ScannerReadOrModelFailure';
}
module.exports={moderationFailureCode};
