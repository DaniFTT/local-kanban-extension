import * as fs from 'fs';
import * as path from 'path';

// Embedded source for .kanban/queue-write.js — the strict per-file
// serialization protocol that replaces merge-write.js going forward.
//
// Trade-off vs merge-write.js:
//   - merge-write.js: optimistic (snapshot + edit working copy + 3-way merge).
//     Fast under low contention but can produce <<<<<<< markers on conflicts.
//   - queue-write.js: pessimistic (acquire exclusive lock → read fresh → write
//     → release). Strictly serial per file; never produces conflict markers.
//
// Both scripts are bundled by the extension; merge-write.js is kept around so
// in-flight sessions resumed from before this migration still work.
const QUEUE_WRITE_SCRIPT = `// queue-write v1
// Strict per-file serialization lock for concurrent Claude Code agents.
//
// USAGE (run via the Bash tool inside your agent session):
//
//   PowerShell:
//     $token = (node .kanban/queue-write.js lock src/Foo.tsx)
//     # ... Read src/Foo.tsx fresh, then Edit/Write it ...
//     node .kanban/queue-write.js unlock src/Foo.tsx $token
//
//   bash / sh:
//     token=$(node .kanban/queue-write.js lock src/Foo.tsx)
//     # ... Read src/Foo.tsx fresh, then Edit/Write it ...
//     node .kanban/queue-write.js unlock src/Foo.tsx $token
//
// SEMANTICS: 'lock' blocks (polling every 250ms) until exclusive write access
// is granted, then prints a UUID token to stdout. 'unlock' validates the token
// and releases the lock so the next waiter can proceed. Locks older than
// STALE_TTL are reclaimed by waiters as a self-healing measure for dead agents.
//
// AUTO-MANAGED: this file is written by the Local Kanban extension on
// activation. Manual edits will be overwritten — edit src/queueWriteScript.ts
// in the extension source instead.
'use strict';
const fs   = require('fs');
const path = require('path');
const cry  = require('crypto');

const [,, cmd, targetArg, providedToken] = process.argv;
if (!cmd || !targetArg) {
  process.stderr.write('Usage:\\n  node queue-write.js lock <file>\\n  node queue-write.js unlock <file> <token>\\n');
  process.exit(1);
}

const absTarget = path.resolve(targetArg);
const lockFile  = absTarget + '.qlock';

const STALE_TTL     = 5  * 60 * 1000;  // 5min — lock auto-reclaimable after this
const MAX_WAIT      = 30 * 60 * 1000;  // 30min — caller times out after this
const POLL_INTERVAL = 250;

function readLock() {
  try { return JSON.parse(fs.readFileSync(lockFile, 'utf8')); }
  catch { return null; }
}

function tryAcquire(token) {
  const data = JSON.stringify({ token: token, pid: process.pid, acquired: Date.now() });
  try {
    fs.writeFileSync(lockFile, data, { flag: 'wx', encoding: 'utf8' });
    return true;
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    const existing = readLock();
    if (existing && Date.now() - existing.acquired > STALE_TTL) {
      try { fs.unlinkSync(lockFile); } catch {}
      try {
        fs.writeFileSync(lockFile, data, { flag: 'wx', encoding: 'utf8' });
        process.stderr.write('[queue-write] Reclaimed stale lock for ' + targetArg + '\\n');
        return true;
      } catch { /* race lost, fall through */ }
    }
    return false;
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// lock
if (cmd === 'lock') {
  const token = cry.randomUUID();
  const deadline = Date.now() + MAX_WAIT;
  let waitedOnce = false;
  for (;;) {
    if (tryAcquire(token)) {
      if (waitedOnce) process.stderr.write('[queue-write] Lock acquired for ' + targetArg + '\\n');
      process.stdout.write(token + '\\n');
      process.exit(0);
    }
    if (Date.now() >= deadline) {
      process.stderr.write('[queue-write] Timeout waiting for lock on ' + targetArg + '\\n');
      process.exit(1);
    }
    if (!waitedOnce) {
      const existing = readLock();
      const since = existing && existing.acquired
        ? ' (held since ' + new Date(existing.acquired).toISOString() + ')'
        : '';
      process.stderr.write('[queue-write] Waiting for lock on ' + targetArg + since + '...\\n');
      waitedOnce = true;
    }
    sleepSync(POLL_INTERVAL);
  }
}

// unlock
if (cmd === 'unlock') {
  if (!providedToken) {
    process.stderr.write('[queue-write] unlock requires <token>\\n');
    process.exit(1);
  }
  const existing = readLock();
  if (!existing) {
    process.stderr.write('[queue-write] No lock to release for ' + targetArg + '\\n');
    process.exit(0);
  }
  if (existing.token !== providedToken) {
    process.stderr.write('[queue-write] Token mismatch for ' + targetArg + ' — refusing to release lock held by another agent\\n');
    process.exit(1);
  }
  try { fs.unlinkSync(lockFile); } catch {}
  process.exit(0);
}

process.stderr.write('[queue-write] Unknown command: ' + cmd + '\\n');
process.exit(1);
`;

export async function ensureQueueWriteScript(workspaceRoot: string): Promise<void> {
  const kanbanDir = path.join(workspaceRoot, '.kanban');
  const scriptPath = path.join(kanbanDir, 'queue-write.js');
  try {
    if (!fs.existsSync(kanbanDir)) {
      fs.mkdirSync(kanbanDir, { recursive: true });
    }
    let existing = '';
    try {
      existing = fs.readFileSync(scriptPath, 'utf-8');
    } catch {
      // file missing — will be written below
    }
    if (existing !== QUEUE_WRITE_SCRIPT) {
      fs.writeFileSync(scriptPath, QUEUE_WRITE_SCRIPT, 'utf-8');
    }
  } catch (err) {
    console.warn('Failed to ensure queue-write.js:', err);
  }
}
