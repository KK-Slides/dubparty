import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bool = (v) => ['1', 'true', 'yes'].includes(String(v || '').toLowerCase());

export const config = {
  root,
  port: Number(process.env.PORT || 3000),
  publicUrl: (process.env.PUBLIC_URL || '').replace(/\/$/, ''),
  roomTtlHours: Math.max(1, Number(process.env.ROOM_TTL_HOURS || 72)),
  maxVideoMb: Number(process.env.MAX_VIDEO_MB || 200),
  storage: (process.env.STORAGE || 'local').toLowerCase(),
  dataDir: path.resolve(process.env.DATA_DIR || path.join(root, 'data')),
  s3: {
    bucket: process.env.S3_BUCKET || '',
    region: process.env.S3_REGION || 'us-east-1',
    endpoint: process.env.S3_ENDPOINT || undefined,
    forcePathStyle: bool(process.env.S3_FORCE_PATH_STYLE),
    prefix: process.env.S3_PREFIX || 'dubparty/',
  },
  https: { key: process.env.HTTPS_KEY || '', cert: process.env.HTTPS_CERT || '' },
};
