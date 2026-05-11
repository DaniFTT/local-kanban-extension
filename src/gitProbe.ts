import { spawn } from 'child_process';

export interface GitProbeResult {
  isGitRepo: boolean;
  hasRemote: boolean;
  hasGhCli: boolean;
  defaultBranch: string | null;
  remoteUrl: string | null;
  reason?: string;
}

function run(cmd: string, args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const proc = spawn(cmd, args, { cwd, shell: false, windowsHide: true });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d) => (stdout += d.toString()));
    proc.stderr.on('data', (d) => (stderr += d.toString()));
    proc.on('error', () => resolve({ code: -1, stdout, stderr }));
    proc.on('exit', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

export async function probeGit(workspaceRoot: string): Promise<GitProbeResult> {
  const result: GitProbeResult = {
    isGitRepo: false,
    hasRemote: false,
    hasGhCli: false,
    defaultBranch: null,
    remoteUrl: null,
  };

  const insideTree = await run('git', ['rev-parse', '--is-inside-work-tree'], workspaceRoot);
  if (insideTree.code !== 0 || insideTree.stdout.trim() !== 'true') {
    result.reason = 'workspace is not a git repository';
    return result;
  }
  result.isGitRepo = true;

  const remote = await run('git', ['remote', 'get-url', 'origin'], workspaceRoot);
  if (remote.code === 0 && remote.stdout.trim()) {
    result.hasRemote = true;
    result.remoteUrl = remote.stdout.trim();
  }

  // Default branch: try `git symbolic-ref refs/remotes/origin/HEAD`, fall back to `main`/`master`
  const sym = await run('git', ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], workspaceRoot);
  if (sym.code === 0 && sym.stdout.trim()) {
    result.defaultBranch = sym.stdout.trim().replace(/^origin\//, '');
  } else {
    const branch = await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], workspaceRoot);
    if (branch.code === 0 && branch.stdout.trim()) {
      result.defaultBranch = branch.stdout.trim();
    }
  }

  const gh = await run('gh', ['--version'], workspaceRoot);
  result.hasGhCli = gh.code === 0;

  if (!result.hasRemote) {
    result.reason = 'no `origin` remote configured';
  } else if (!result.hasGhCli) {
    result.reason = 'GitHub CLI (`gh`) not installed or not on PATH';
  }

  return result;
}
