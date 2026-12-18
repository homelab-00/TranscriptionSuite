// @vitest-environment node

/**
 * Podman-exit fix — crash-resilient container sentinel stop script.
 *
 * The sentinel in main.ts used to hardcode the `docker` binary in its
 * `sh -c` one-liner, so on Podman-only hosts (no docker binary) the stop
 * command silently failed and the container kept running after the app
 * exited. `buildSentinelStopScript()` (containerRuntime.ts) now uses the
 * detected runtime as primary and the other runtime as fallback.
 *
 * These tests execute the generated script with a real POSIX shell against
 * fake `docker`/`podman` binaries and verify which one actually gets invoked.
 * Skipped on Windows (the sentinel is Linux-only and sh is not available).
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { buildSentinelStopScript } from '../containerRuntime.js';

const isPosix = process.platform !== 'win32';

// ─── Helpers ────────────────────────────────────────────────────────────────

/** Find a PID that does not exist, so the script's `kill -0` watch loop exits immediately. */
function findDeadPid(): number {
  for (let pid = 40000; pid < 42000; pid++) {
    try {
      process.kill(pid, 0);
      // Process exists — keep looking.
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ESRCH') return pid;
      // EPERM etc. — process exists but isn't ours; keep looking.
    }
  }
  throw new Error('could not find a dead PID for the sentinel test');
}

/** Write an executable fake runtime binary that appends its args to a log file. */
function makeFakeBin(dir: string, name: string, logFile: string, exitCode = 0): void {
  const p = path.join(dir, name);
  fs.writeFileSync(p, `#!/bin/sh\necho "$@" >> "${logFile}"\nexit ${exitCode}\n`);
  fs.chmodSync(p, 0o755);
}

function readLog(logFile: string): string[] {
  if (!fs.existsSync(logFile)) return [];
  return fs
    .readFileSync(logFile, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

describe.skipIf(!isPosix)('[Podman-exit-fix] sentinel script execution', () => {
  let tmpDir: string;
  let deadPid: number;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-test-'));
    deadPid = findDeadPid();
  });

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function runScript(script: string, binDir: string): { status: number | null } {
    const res = spawnSync('/bin/sh', ['-c', script], {
      // Only the fake binaries are on PATH — the script must not depend on
      // whatever real runtime happens to be installed on the test host.
      env: { PATH: binDir },
      timeout: 15_000,
    });
    return { status: res.status };
  }

  it('Podman-only host (no docker binary): container is stopped via podman', () => {
    const binDir = path.join(tmpDir, 'podman-only');
    fs.mkdirSync(binDir);
    const log = path.join(binDir, 'calls.log');
    makeFakeBin(binDir, 'podman', log);
    // No `docker` binary — exactly the host configuration from the bug report.

    const script = buildSentinelStopScript(deadPid, 'transcriptionsuite-container', 'podman');
    const { status } = runScript(script, binDir);

    expect(status).toBe(0);
    expect(readLog(log)).toEqual(['stop --time 10 transcriptionsuite-container']);
  });

  it('Docker host: docker is used and the podman fallback is not needed', () => {
    const binDir = path.join(tmpDir, 'docker-host');
    fs.mkdirSync(binDir);
    const dockerLog = path.join(binDir, 'docker.log');
    const podmanLog = path.join(binDir, 'podman.log');
    makeFakeBin(binDir, 'docker', dockerLog);
    makeFakeBin(binDir, 'podman', podmanLog);

    const script = buildSentinelStopScript(deadPid, 'transcriptionsuite-container', 'docker');
    const { status } = runScript(script, binDir);

    expect(status).toBe(0);
    expect(readLog(dockerLog)).toEqual(['stop --time 10 transcriptionsuite-container']);
    expect(readLog(podmanLog)).toEqual([]);
  });

  it('stale detection: falls back to the other runtime when the primary fails', () => {
    const binDir = path.join(tmpDir, 'fallback');
    fs.mkdirSync(binDir);
    const dockerLog = path.join(binDir, 'docker.log');
    const podmanLog = path.join(binDir, 'podman.log');
    makeFakeBin(binDir, 'docker', dockerLog, 1); // docker daemon dead → non-zero exit
    makeFakeBin(binDir, 'podman', podmanLog);

    const script = buildSentinelStopScript(deadPid, 'transcriptionsuite-container', 'docker');
    const { status } = runScript(script, binDir);

    expect(status).toBe(0);
    expect(readLog(dockerLog)).toEqual(['stop --time 10 transcriptionsuite-container']);
    expect(readLog(podmanLog)).toEqual(['stop --time 10 transcriptionsuite-container']);
  });

  it('no runtime available: script exits 0 instead of hanging or crashing', () => {
    const binDir = path.join(tmpDir, 'empty');
    fs.mkdirSync(binDir);

    const script = buildSentinelStopScript(deadPid, 'transcriptionsuite-container', 'podman');
    const { status } = runScript(script, binDir);

    expect(status).toBe(0);
  });

  it('regression: the old hardcoded-docker command leaves Podman hosts running', () => {
    const binDir = path.join(tmpDir, 'podman-only-2');
    fs.mkdirSync(binDir);
    const log = path.join(binDir, 'calls.log');
    makeFakeBin(binDir, 'podman', log);

    // The pre-fix command construction: `docker` hardcoded, no fallback.
    const oldScript =
      `while kill -0 ${deadPid} 2>/dev/null; do sleep 2; done; ` +
      `docker stop --time 10 transcriptionsuite-container 2>/dev/null`;
    const { status } = runScript(oldScript, binDir);

    // Nothing was ever stopped — this is the bug the fix addresses.
    expect(readLog(log)).toEqual([]);
    expect(status).not.toBe(0);
  });
});
