import { createLocalStorage } from './local.js';
import { createS3Storage } from './s3.js';

export async function createStorage(config) {
  if (config.storage === 's3') return createS3Storage(config.s3);
  return createLocalStorage(config.dataDir);
}
