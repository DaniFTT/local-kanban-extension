import * as fs from 'fs';

const LOCK_SUFFIX = '.lock';
const STALE_TTL_MS = 15_000;
const MAX_WAIT_MS = 8_000;
const RETRY_INTERVAL_MS = 80;

function lockFilePath(filePath: string): string {
  return filePath + LOCK_SUFFIX;
}

/**
 * Acquires a per-file lock (via a .lock sidecar file), runs fn, then releases.
 * Works across processes: any writer — VS Code extension or external agent — that
 * follows the same protocol will serialize correctly.
 *
 * Throws if the lock cannot be acquired within MAX_WAIT_MS.
 */
export async function withFileLock<T>(filePath: string, fn: () => PromiseLike<T>): Promise<T> {
  const lp = lockFilePath(filePath);
  const deadline = Date.now() + MAX_WAIT_MS;

  for (;;) {
    try {
      // 'wx' flag: exclusive create — atomic on local filesystems (NTFS, ext4, APFS).
      // Fails with EEXIST when another process already holds the lock.
      fs.writeFileSync(lp, String(Date.now()), { flag: 'wx', encoding: 'utf8' });
      break; // lock acquired
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;

      // Lock exists — check whether it is stale (holder crashed without releasing).
      try {
        const ts = parseInt(fs.readFileSync(lp, 'utf8'), 10);
        if (!isNaN(ts) && Date.now() - ts > STALE_TTL_MS) {
          try { fs.unlinkSync(lp); } catch { /* another process may have already cleared it */ }
          continue; // retry immediately
        }
      } catch {
        // Lock file vanished between the EEXIST and the read — retry immediately.
        continue;
      }

      if (Date.now() >= deadline) {
        throw new Error(`[local-kanban] Timeout acquiring file lock: ${filePath}`);
      }
      await sleep(RETRY_INTERVAL_MS);
    }
  }

  try {
    return await fn();
  } finally {
    try { fs.unlinkSync(lp); } catch { /* ignore — lock may already be gone */ }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
