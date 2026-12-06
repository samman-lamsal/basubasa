'use strict';
// Internal data handoff only; not an authorization capability.
function ownValue(input,key) {
    const d=input && Object.getOwnPropertyDescriptor(input,key);
    if (!d) return undefined;
    if (!Object.hasOwn(d,'value')) throw new TypeError('Attachment accessor refused');
    return d.value;
}
function fields(input,names) {
    const result={};
    for(const key of names) {
        const value=ownValue(input,key);
        if(value!==undefined && typeof value!=='string' && typeof value!=='number')
            throw new TypeError('Attachment data must be primitive');
        result[key]=value;
    }
    return Object.freeze(result);
}
function attempt(input) {
    return fields(input,['attemptId','mediaId','ownerAccountId','kind','key',
        'expectedBytes','expectedSha256','contentType','filePath']);
}
function story(input) {
    return fields(input,['width','height','durationMs','codec','bytes','sha256']);
}
function reel(input) {
    return Object.freeze({video:fields(ownValue(input,'video'),['width','height','durationMs','sha256']),
        thumbnail:fields(ownValue(input,'thumbnail'),['width','height','sha256'])});
}
module.exports={attempt,story,reel};
