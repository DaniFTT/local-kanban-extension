// merge-write v1
// Cooperative merge-write protocol for concurrent Claude Code agents.
//
// USAGE (run via the Bash tool inside your agent session):
//
//   PowerShell:
//     $id = (node .kanban/merge-write.js snapshot src/Foo.tsx)
//     # ... edit src/Foo.tsx.edit-$id using your file tools ...
//     node .kanban/merge-write.js commit src/Foo.tsx $id
//
//   bash / sh:
//     id=$(node .kanban/merge-write.js snapshot src/Foo.tsx)
//     # ... edit src/Foo.tsx.edit-$id using your file tools ...
//     node .kanban/merge-write.js commit src/Foo.tsx $id
//
// WHY: if two agents both edit the same file, the second writer normally
// overwrites the first.  This script prevents that by using a 3-way merge
// (git merge-file) so both sets of changes are preserved.
'use strict';
const fs   = require('fs');
const path = require('path');
const os   = require('os');
const cp   = require('child_process');
const cry  = require('crypto');

const [,, cmd, targetArg, sessionId] = process.argv;
if (!cmd || !targetArg) {
  process.stderr.write('Usage:\n  node merge-write.js snapshot <file>\n  node merge-write.js commit <file> <id>\n');
  process.exit(1);
}

const absTarget = path.resolve(targetArg);
const lockFile  = absTarget + '.lock';
const STALE_TTL = 15_000;
const MAX_WAIT  = 8_000;

function acquireLock() {
  const deadline = Date.now() + MAX_WAIT;
  for (;;) {
    try {
      fs.writeFileSync(lockFile, String(Date.now()), { flag: 'wx', encoding: 'utf8' });
      return;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        const ts = parseInt(fs.readFileSync(lockFile, 'utf8'), 10);
        if (!isNaN(ts) && Date.now() - ts > STALE_TTL) {
          try { fs.unlinkSync(lockFile); } catch {}
          continue;
        }
      } catch { continue; }
      if (Date.now() >= deadline) {
        process.stderr.write('[merge-write] Timeout acquiring lock for ' + targetArg + '\n');
        process.exit(1);
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}
function releaseLock() { try { fs.unlinkSync(lockFile); } catch {} }
function baseFile(id) { return path.join(os.tmpdir(), 'kanban-base-' + id); }
function editFile(id) { return absTarget + '.edit-' + id; }

// ── snapshot ─────────────────────────────────────────────────────────────────
if (cmd === 'snapshot') {
  const id = cry.randomUUID();
  let base = '';
  try { base = fs.readFileSync(absTarget, 'utf8'); } catch {}
  fs.writeFileSync(baseFile(id), base, 'utf8');
  fs.writeFileSync(editFile(id), base, 'utf8');
  process.stderr.write('[merge-write] Working copy: ' + path.relative(process.cwd(), editFile(id)) + '\n');
  process.stdout.write(id + '\n');
  process.exit(0);
}

// ── commit ────────────────────────────────────────────────────────────────────
if (cmd === 'commit') {
  if (!sessionId) { process.stderr.write('[merge-write] commit requires <id>\n'); process.exit(1); }
  const ef = editFile(sessionId);
  const bf = baseFile(sessionId);
  let mine;
  try { mine = fs.readFileSync(ef, 'utf8'); }
  catch { process.stderr.write('[merge-write] Working copy not found: ' + ef + '\n'); process.exit(1); }
  let base = '';
  try { base = fs.readFileSync(bf, 'utf8'); } catch {}
  acquireLock();
  let ok = false;
  try {
    let theirs = '';
    try { theirs = fs.readFileSync(absTarget, 'utf8'); } catch {}
    if (theirs === mine) {
      ok = true;
      process.stderr.write('[merge-write] Already up to date.\n');
    } else if (theirs === base || theirs === '') {
      fs.writeFileSync(absTarget, mine, 'utf8');
      ok = true;
      process.stderr.write('[merge-write] Written (no concurrent changes).\n');
    } else {
      const t  = Date.now();
      const tm = path.join(os.tmpdir(), 'kw-mine-'   + t);
      const tb = path.join(os.tmpdir(), 'kw-base-'   + t);
      const tt = path.join(os.tmpdir(), 'kw-theirs-' + t);
      fs.writeFileSync(tm, mine,   'utf8');
      fs.writeFileSync(tb, base,   'utf8');
      fs.writeFileSync(tt, theirs, 'utf8');
      let conflict = false;
      try {
        cp.execSync('git merge-file -L "mine" -L "base" -L "theirs" "' + tm + '" "' + tb + '" "' + tt + '"', { stdio: 'pipe' });
      } catch { conflict = true; }
      fs.writeFileSync(absTarget, fs.readFileSync(tm, 'utf8'), 'utf8');
      ok = true;
      try { fs.unlinkSync(tm); } catch {}
      try { fs.unlinkSync(tb); } catch {}
      try { fs.unlinkSync(tt); } catch {}
      if (conflict) process.stderr.write('[merge-write] Conflicts in ' + targetArg + ' — resolve markers then continue.\n');
      else          process.stderr.write('[merge-write] Merged concurrent changes into ' + targetArg + '.\n');
    }
  } finally {
    releaseLock();
    if (ok) {
      try { fs.unlinkSync(ef); } catch {}
      try { fs.unlinkSync(bf); } catch {}
    }
  }
  process.exit(0);
}

process.stderr.write('[merge-write] Unknown command: ' + cmd + '\n');
process.exit(1);
