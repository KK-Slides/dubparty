import { mimeFor } from './mime.js';

/**
 * S3-compatible storage (AWS S3, Cloudflare R2, MinIO, Backblaze...).
 * The AWS SDK is an optional dependency, loaded only when STORAGE=s3.
 */
export async function createS3Storage(cfg) {
  if (!cfg.bucket) throw new Error('STORAGE=s3 needs S3_BUCKET');
  let sdk, lib;
  try {
    sdk = await import('@aws-sdk/client-s3');
    lib = await import('@aws-sdk/lib-storage');
  } catch {
    throw new Error('STORAGE=s3 needs @aws-sdk/client-s3 and @aws-sdk/lib-storage (npm install)');
  }
  const { S3Client, GetObjectCommand, HeadObjectCommand, DeleteObjectCommand, DeleteObjectsCommand, ListObjectsV2Command } = sdk;
  const client = new S3Client({ region: cfg.region, endpoint: cfg.endpoint, forcePathStyle: cfg.forcePathStyle });
  const base = cfg.prefix ? cfg.prefix.replace(/\/?$/, '/') : '';
  const K = (key) => base + key;
  const isMissing = (e) => e?.name === 'NoSuchKey' || e?.name === 'NotFound' || e?.$metadata?.httpStatusCode === 404;

  async function listAll(prefix) {
    const keys = [];
    let token;
    do {
      const res = await client.send(new ListObjectsV2Command({ Bucket: cfg.bucket, Prefix: K(prefix), ContinuationToken: token }));
      for (const o of res.Contents || []) keys.push(o.Key.slice(base.length));
      token = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (token);
    return keys;
  }

  return {
    kind: 's3',
    async put(key, body, { contentType } = {}) {
      const up = new lib.Upload({ client, params: { Bucket: cfg.bucket, Key: K(key), Body: body, ContentType: contentType || mimeFor(key) } });
      await up.done();
      const h = await this.head(key);
      return { size: h?.size ?? 0 };
    },
    async head(key) {
      try {
        const r = await client.send(new HeadObjectCommand({ Bucket: cfg.bucket, Key: K(key) }));
        return { size: r.ContentLength, contentType: r.ContentType || mimeFor(key) };
      } catch (e) { if (isMissing(e)) return null; throw e; }
    },
    async get(key, range) {
      try {
        const r = await client.send(new GetObjectCommand({ Bucket: cfg.bucket, Key: K(key), Range: range ? `bytes=${range.start}-${range.end}` : undefined }));
        const total = range && r.ContentRange ? Number(r.ContentRange.split('/')[1]) : r.ContentLength;
        return { stream: r.Body, size: total, contentType: r.ContentType || mimeFor(key) };
      } catch (e) { if (isMissing(e)) return null; throw e; }
    },
    async read(key) {
      const r = await this.get(key);
      if (!r) return null;
      const chunks = [];
      for await (const c of r.stream) chunks.push(c);
      return Buffer.concat(chunks);
    },
    async del(key) { await client.send(new DeleteObjectCommand({ Bucket: cfg.bucket, Key: K(key) })); },
    async delPrefix(prefix) {
      const keys = await listAll(prefix);
      for (let i = 0; i < keys.length; i += 1000) {
        await client.send(new DeleteObjectsCommand({ Bucket: cfg.bucket, Delete: { Objects: keys.slice(i, i + 1000).map((k) => ({ Key: K(k) })) } }));
      }
    },
    list: listAll,
  };
}
