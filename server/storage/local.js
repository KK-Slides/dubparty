import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { mimeFor } from './mime.js';

/** Storage backed by a directory. Keys look like "rooms/ABCD/video.mp4". */
export function createLocalStorage(rootDir) {
  const root = path.resolve(rootDir);
  const resolve = (key) => {
    const p = path.resolve(root, key);
    if (p !== root && !p.startsWith(root + path.sep)) throw new Error('Bad storage key');
    return p;
  };

  async function walk(dir, out) {
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) await walk(full, out);
      else if (!e.name.endsWith('.tmp')) out.push(path.relative(root, full).split(path.sep).join('/'));
    }
  }

  return {
    kind: 'local',
    async put(key, body, { contentType } = {}) {
      const p = resolve(key);
      await fsp.mkdir(path.dirname(p), { recursive: true });
      const tmp = `${p}.${Math.random().toString(36).slice(2)}.tmp`;
      try {
        if (Buffer.isBuffer(body) || typeof body === 'string') await fsp.writeFile(tmp, body);
        else await pipeline(body, fs.createWriteStream(tmp));
        await fsp.rename(tmp, p);
      } catch (e) {
        await fsp.rm(tmp, { force: true });
        throw e;
      }
      return { size: (await fsp.stat(p)).size };
    },
    async head(key) {
      try { const st = await fsp.stat(resolve(key)); return { size: st.size, contentType: mimeFor(key) }; } catch { return null; }
    },
    async get(key, range) {
      const p = resolve(key);
      let st;
      try { st = await fsp.stat(p); } catch { return null; }
      return { stream: fs.createReadStream(p, range ? { start: range.start, end: range.end } : {}), size: st.size, contentType: mimeFor(key) };
    },
    async read(key) {
      try { return await fsp.readFile(resolve(key)); } catch { return null; }
    },
    async del(key) { await fsp.rm(resolve(key), { force: true }); },
    async delPrefix(prefix) { await fsp.rm(resolve(prefix), { recursive: true, force: true }); },
    async list(prefix) {
      const out = [];
      await walk(resolve(prefix), out);
      return out;
    },
  };
}
