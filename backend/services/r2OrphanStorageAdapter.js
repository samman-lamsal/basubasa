'use strict';
// G3: dedicated object-storage adapter for the R2 orphan cleanup worker (REVIEW ONLY).
// Separate from services/r2Storage.js on purpose: its own credentials (BASUBASA_ORPHAN_R2_*), never the web
// runtime's, and only the three operations runOrphanCleanup needs: HEAD, conditional GET (If-Match) and
// conditional DELETE (If-Match). It is never used by any HTTP route.
// Endpoint rule (same as r2Storage): https://<account>.r2.cloudflarestorage.com/ only. A loopback S3 double is
// accepted ONLY in a disposable lab (NODE_ENV=test and BASUBASA_ORPHAN_STORAGE_LAB_DOUBLE=1, http://127.0.0.1).
const {S3Client, HeadObjectCommand, GetObjectCommand, DeleteObjectCommand} = require('@aws-sdk/client-s3');

class OrphanStorageConfigError extends Error {
  constructor(code) { super('Orphan storage configuration refused'); this.name = 'OrphanStorageConfigError'; this.code = code; }
}

function loadOrphanStorageConfig(env) {
  const c = {
    endpoint: env.BASUBASA_ORPHAN_R2_ENDPOINT,
    accessKeyId: env.BASUBASA_ORPHAN_R2_ACCESS_KEY_ID,
    secretAccessKey: env.BASUBASA_ORPHAN_R2_SECRET_ACCESS_KEY,
    buckets: {images: env.BASUBASA_ORPHAN_R2_IMAGES_BUCKET, reels: env.BASUBASA_ORPHAN_R2_REELS_BUCKET},
  };
  if (!c.endpoint || !c.accessKeyId || !c.secretAccessKey || !c.buckets.images || !c.buckets.reels)
    throw new OrphanStorageConfigError('ORPHAN_STORAGE_INCOMPLETE');
  for (const b of Object.values(c.buckets)) if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(b)) throw new OrphanStorageConfigError('ORPHAN_STORAGE_BUCKET_INVALID');
  let url;
  try { url = new URL(c.endpoint); } catch { throw new OrphanStorageConfigError('ORPHAN_STORAGE_ENDPOINT_INVALID'); }
  const real = url.protocol === 'https:' && /^[a-z0-9-]+\.r2\.cloudflarestorage\.com$/i.test(url.hostname);
  const labDouble = env.NODE_ENV === 'test' && env.BASUBASA_ORPHAN_STORAGE_LAB_DOUBLE === '1' &&
    url.protocol === 'http:' && url.hostname === '127.0.0.1';
  if (!(real || labDouble) || url.pathname !== '/' || url.search || url.hash || url.username || url.password)
    throw new OrphanStorageConfigError('ORPHAN_STORAGE_ENDPOINT_INVALID');
  return {...c, labDouble};
}

function createOrphanStorage(env) {
  const c = loadOrphanStorageConfig(env);
  const client = new S3Client({region: 'auto', endpoint: c.endpoint, forcePathStyle: c.labDouble,
    credentials: {accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey}, maxAttempts: 2});
  const bucket = kind => {
    if (!Object.prototype.hasOwnProperty.call(c.buckets, kind)) throw new OrphanStorageConfigError('ORPHAN_STORAGE_KIND_INVALID');
    return c.buckets[kind];
  };
  return {
    labDouble: c.labDouble,
    async headObject({kind, key}) {
      const r = await client.send(new HeadObjectCommand({Bucket: bucket(kind), Key: key}));
      return {ContentLength: r.ContentLength, ETag: r.ETag};
    },
    async getObject({kind, key, ifMatch}) {
      if (typeof ifMatch !== 'string' || !ifMatch) throw new OrphanStorageConfigError('ORPHAN_STORAGE_IF_MATCH_REQUIRED');
      const r = await client.send(new GetObjectCommand({Bucket: bucket(kind), Key: key, IfMatch: ifMatch}));
      return {ContentLength: r.ContentLength, ETag: r.ETag, Body: r.Body};
    },
    async deleteObject({kind, key, ifMatch}) {
      if (typeof ifMatch !== 'string' || !ifMatch) throw new OrphanStorageConfigError('ORPHAN_STORAGE_IF_MATCH_REQUIRED');
      await client.send(new DeleteObjectCommand({Bucket: bucket(kind), Key: key, IfMatch: ifMatch}));
    },
    destroy() { client.destroy(); },
  };
}

module.exports = {createOrphanStorage, loadOrphanStorageConfig, OrphanStorageConfigError};
