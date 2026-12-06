'use strict';
// REVIEW ONLY (AI-first moderation, 20261115). Specialised CSAM hash-matching interface.
// No provider is bundled: PhotoDNA / Google CSAI Match / Thorn Safer each require an agreement and credentials,
// and a general AI moderation model is NOT a substitute. With no provider configured, check() throws
// CSAM_PROVIDER_UNAVAILABLE; the SQL policy then records 'csam_hash_check_missing' and the media stays private
// (human review). Provider results other than an explicit 'no_match' / 'match' are recorded as 'error' (fail closed).
const NAME = /^[a-z0-9][a-z0-9_.-]{1,39}$/;
const TIMEOUT_MS = 8000;
const providers = new Map();
// M-4: the only bundled provider (Project Arachnid Shield, free for ESPs). Selected by BASUBASA_CSAM_HASH_PROVIDER.
providers.set('arachnid', require('./arachnidShieldProvider'));

function register(name, impl) {
  if (!NAME.test(name) || name.startsWith('lab') || !impl || typeof impl.check !== 'function')
    throw new TypeError('Invalid CSAM hash provider registration');
  providers.set(name, impl);
}

function unavailable() { return Object.assign(new Error('CSAM hash provider not configured'), { code: 'CSAM_PROVIDER_UNAVAILABLE' }); }

async function check({ bytes, filePath, mediaType, contentSha256 }, { env = process.env, timeoutMs = TIMEOUT_MS, registry = providers } = {}) {
  const name = env.BASUBASA_CSAM_HASH_PROVIDER;
  if (!name || !registry.has(name)) throw unavailable();
  if (typeof contentSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(contentSha256)) throw new TypeError('Content digest required');
  let timer;
  try {
    const result = await Promise.race([
      registry.get(name).check({ bytes, filePath, mediaType, contentSha256 }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('CSAM hash check timed out'), { code: 'CSAM_PROVIDER_TIMEOUT' })), timeoutMs); }),
    ]);
    const outcome = result?.outcome === 'match' ? 'match' : result?.outcome === 'no_match' ? 'no_match' : 'error';
    return { provider: name, outcome };
  } catch (e) {
    if (e?.code === 'CSAM_PROVIDER_UNAVAILABLE') throw e;
    return { provider: name, outcome: 'error' };
  } finally { clearTimeout(timer); }
}

module.exports = { register, check, TIMEOUT_MS };
