// @vitest-environment node

/**
 * P1-DOCK-002 — Container runtime detection: Docker vs Podman
 *
 * Tests that detectRuntime() correctly identifies the available container
 * runtime, handles partial availability (binary found but daemon not running),
 * and returns actionable guidance when no runtime is found.
 *
 * 3 primary detection scenarios + edge cases for compose/socket/override.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ─── Hoisted Mocks ─────────────────────────────────────────────────────────

const { mockExecFile, mockConnect, mockExistsSync } = vi.hoisted(() => ({
  mockExecFile: vi.fn(),
  mockConnect: vi.fn(),
  mockExistsSync: vi.fn(),
}));

vi.mock('child_process', () => ({
  execFile: mockExecFile,
}));

vi.mock('net', () => ({
  default: { connect: (...args: unknown[]) => mockConnect(...args) },
  connect: (...args: unknown[]) => mockConnect(...args),
}));

// Partial fs mock — only override existsSync for socket probing.
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    default: { ...actual, existsSync: mockExistsSync },
    existsSync: mockExistsSync,
  };
});

// ─── Import after mocks ────────────────────────────────────────────────────

import {
  detectRuntime,
  resetDetection,
  getRuntimePathAdditions,
  getDetectionResult,
  buildSentinelStopScript,
} from '../containerRuntime.js';

// ─── Helpers ────────────────────────────────────────────────────────────────

const originalPlatform = process.platform;
const originalEnv = { ...process.env };

function setPlatform(platform: string): void {
  Object.defineProperty(process, 'platform', { value: platform, writable: true });
}

/**
 * Configure mockExecFile to succeed or fail for specific command+args combos.
 * Keys are `"bin arg1"` strings (prefix-matched); values are stdout or Error.
 */
function setExecResponses(responses: Record<string, string | Error>): void {
  mockExecFile.mockImplementation(
    (cmd: string, args: string[], _opts: unknown, callback?: Function) => {
      const key = `${cmd} ${args.join(' ')}`;
      const matched = Object.entries(responses).find(([k]) => key.startsWith(k));

      if (matched && !(matched[1] instanceof Error)) {
        if (callback) callback(null, { stdout: matched[1] });
        return;
      }

      const err = matched?.[1] instanceof Error ? matched[1] : new Error(`ENOENT: ${key}`);
      if (callback) callback(err, { stdout: '' });
    },
  );
}

/** Make mockConnect simulate a successful or failed socket connection. */
function setSocketResult(succeeds: boolean): void {
  mockConnect.mockImplementation(() => {
    const handlers: Record<string, Function> = {};
    const sock = {
      on: (event: string, cb: Function) => {
        handlers[event] = cb;
        return sock;
      },
      destroy: vi.fn(),
    };
    setTimeout(() => {
      if (succeeds && handlers['connect']) handlers['connect']();
      else if (!succeeds && handlers['error']) handlers['error'](new Error('refused'));
    }, 0);
    return sock;
  });
}

beforeEach(() => {
  resetDetection();
  vi.clearAllMocks();
  // Default: socket files exist and connections succeed
  mockExistsSync.mockReturnValue(true);
  setSocketResult(true);
  delete process.env.CONTAINER_RUNTIME;
  delete process.env.DOCKER_HOST;
  delete process.env.CONTAINER_HOST;
});

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: originalPlatform, writable: true });
  process.env = { ...originalEnv };
});

// ─── P1-DOCK-002: Container Runtime Detection ──────────────────────────────

describe('[P1] detectRuntime', () => {
  // ── Scenario 1: Docker available ──────────────────────────────────────

  it('detects Docker when daemon is running', async () => {
    setExecResponses({
      'docker version': '24.0.7',
      'docker compose version': 'Docker Compose v2.24.0',
    });

    const result = await detectRuntime();

    expect(result.runtime).not.toBeNull();
    expect(result.runtime!.kind).toBe('docker');
    expect(result.runtime!.bin).toBe('docker');
    expect(result.runtime!.displayName).toBe('Docker');
    expect(result.binaryFoundButNotRunning).toBe(false);
    expect(result.composeAvailable).toBe(true);
  });

  it('Docker running but compose missing: runtime set, guidance provided', async () => {
    setExecResponses({
      'docker version': '24.0.7',
    });

    const result = await detectRuntime();

    expect(result.runtime).not.toBeNull();
    expect(result.runtime!.kind).toBe('docker');
    expect(result.composeAvailable).toBe(false);
    expect(result.guidance).toContain('Compose');
  });

  // ── Scenario 2: Podman available ──────────────────────────────────────

  it('detects Podman when running with live socket', async () => {
    setPlatform('linux');
    setExecResponses({
      'podman version': '4.9.3',
      'podman compose version': 'podman-compose 1.0.6',
    });

    const result = await detectRuntime();

    expect(result.runtime).not.toBeNull();
    expect(result.runtime!.kind).toBe('podman');
    expect(result.runtime!.bin).toBe('podman');
    expect(result.runtime!.displayName).toBe('Podman');
    expect(result.composeAvailable).toBe(true);
  });

  // ── Scenario 3: Neither available ─────────────────────────────────────

  it('returns null runtime when nothing is installed', async () => {
    setExecResponses({});

    const result = await detectRuntime();

    expect(result.runtime).toBeNull();
    expect(result.binaryFoundButNotRunning).toBe(false);
    expect(result.binaryFound).toBeNull();
  });

  // ── Edge cases ────────────────────────────────────────────────────────

  it('binary found but daemon not running: sets binaryFoundButNotRunning', async () => {
    setExecResponses({
      'docker --version': 'Docker version 24.0.7, build afdd53b',
    });

    const result = await detectRuntime();

    expect(result.runtime).toBeNull();
    expect(result.binaryFoundButNotRunning).toBe(true);
    expect(result.binaryFound).toBe('docker');
  });

  it('CONTAINER_RUNTIME env override forces detection', async () => {
    process.env.CONTAINER_RUNTIME = 'docker';
    setExecResponses({
      'docker version': '24.0.7',
      'docker compose version': 'v2',
    });

    const result = await detectRuntime();

    expect(result.runtime).not.toBeNull();
    expect(result.runtime!.kind).toBe('docker');
  });

  it('Podman socket dead on Linux: returns guidance, no runtime', async () => {
    setPlatform('linux');
    // Socket file exists but connection fails
    mockExistsSync.mockReturnValue(true);
    setSocketResult(false);
    setExecResponses({
      'podman version': '4.9.3',
    });

    const result = await detectRuntime();

    expect(result.runtime).toBeNull();
    expect(result.socketDead).toBe(true);
    expect(result.guidance).toContain('socket');
  });

  it('resetDetection() clears cache so next call re-probes', async () => {
    setExecResponses({
      'docker version': '24.0.7',
      'docker compose version': 'v2',
    });

    const first = await detectRuntime();
    expect(first.runtime).not.toBeNull();
    expect(first.runtime!.kind).toBe('docker');

    // Reset cache then wipe mock → re-detection finds nothing
    resetDetection();
    setExecResponses({});
    const second = await detectRuntime();
    expect(second.runtime).toBeNull();
  });
});

// ─── GH #158: Windows compose-provider PATH augmentation ────────────────────
//
// On Windows, `podman compose` is a thin wrapper that shells out to an external
// provider binary (docker-compose.exe), located by searching PATH. If the
// provider's directory is not on the PATH we hand to `podman`, `podman compose`
// fails with exit 125 even though `podman` itself works. A GUI Electron process
// does not always inherit the post-install user PATH, so getRuntimePathAdditions
// must defensively include the well-known provider locations.

describe('[GH158] getRuntimePathAdditions', () => {
  const WIN_ENV = {
    LOCALAPPDATA: 'C:\\Users\\bob\\AppData\\Local',
    USERPROFILE: 'C:\\Users\\bob',
    ProgramFiles: 'C:\\Program Files',
  };

  it('Windows: includes the WindowsApps app-alias provider directory', () => {
    const dirs = getRuntimePathAdditions('win32', WIN_ENV);
    expect(dirs).toContain('C:\\Users\\bob\\AppData\\Local\\Microsoft\\WindowsApps');
  });

  it('Windows: includes both per-user and machine-wide Podman install dirs', () => {
    const dirs = getRuntimePathAdditions('win32', WIN_ENV);
    expect(dirs).toContain('C:\\Users\\bob\\AppData\\Local\\Programs\\Podman'); // Podman Desktop
    expect(dirs).toContain('C:\\Program Files\\RedHat\\Podman'); // machine-wide
  });

  it('Windows: still includes the Docker Desktop bin dir (compose plugin)', () => {
    const dirs = getRuntimePathAdditions('win32', WIN_ENV);
    expect(dirs).toContain('C:\\Program Files\\Docker\\Docker\\resources\\bin');
  });

  it('Windows: includes the pip --user bin dir for podman-compose', () => {
    const dirs = getRuntimePathAdditions('win32', WIN_ENV);
    expect(dirs).toContain('C:\\Users\\bob\\.local\\bin');
  });

  it('Windows: derives LOCALAPPDATA from USERPROFILE when unset (no crash)', () => {
    const dirs = getRuntimePathAdditions('win32', { USERPROFILE: 'C:\\Users\\bob' });
    expect(dirs).toContain('C:\\Users\\bob\\AppData\\Local\\Microsoft\\WindowsApps');
  });

  it('Windows: tolerates a completely empty environment', () => {
    expect(() => getRuntimePathAdditions('win32', {})).not.toThrow();
    // The static ProgramFiles fallbacks are still present.
    const dirs = getRuntimePathAdditions('win32', {});
    expect(dirs.some((d) => d.includes('RedHat\\Podman'))).toBe(true);
  });

  it('Linux: returns the standard unix bin dirs and no Windows paths', () => {
    const dirs = getRuntimePathAdditions('linux', {});
    expect(dirs).toEqual(['/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']);
    expect(dirs.some((d) => /windowsapps|podman/i.test(d))).toBe(false);
  });

  it('macOS: returns the standard unix bin dirs (no Windows provider dirs)', () => {
    const dirs = getRuntimePathAdditions('darwin', {});
    expect(dirs).toContain('/usr/local/bin');
    expect(dirs.some((d) => /windowsapps/i.test(d))).toBe(false);
  });
});

// ─── GH #158 (review follow-up): in-flight detection de-duplication ─────────
//
// getComposeAvailable() became async and now routes through getDetectionResult()
// in the same renderer Promise.all as available(). getDetectionResult() must
// memoize the in-flight detection so concurrent cold-start callers share ONE
// probe pass instead of each spawning their own `<runtime> version` /
// `<runtime> compose version` subprocesses.

describe('[GH158] getDetectionResult in-flight de-duplication', () => {
  function countProbe(cmd: string, firstArg: string): number {
    return mockExecFile.mock.calls.filter(
      (call) => call[0] === cmd && Array.isArray(call[1]) && call[1][0] === firstArg,
    ).length;
  }

  it('concurrent cold-cache calls run detectRuntime() only once', async () => {
    setExecResponses({
      'docker version': '24.0.7',
      'docker compose version': 'Docker Compose v2.24.0',
    });

    const [a, b] = await Promise.all([getDetectionResult(), getDetectionResult()]);

    // Same resolved result, and the `docker version` probe ran exactly once.
    expect(a).toBe(b);
    expect(a.runtime!.kind).toBe('docker');
    expect(countProbe('docker', 'version')).toBe(1);
  });

  it('resetDetection() clears the in-flight memo so the next call re-probes', async () => {
    setExecResponses({
      'docker version': '24.0.7',
      'docker compose version': 'Docker Compose v2.24.0',
    });

    await getDetectionResult();
    expect(countProbe('docker', 'version')).toBe(1);

    resetDetection();
    await getDetectionResult();
    expect(countProbe('docker', 'version')).toBe(2);
  });
});

// ─── Podman-exit fix: sentinel stop-script construction ────────────────────
//
// The crash-resilient sentinel (main.ts) used to hardcode the `docker` binary,
// so on Podman-only hosts `docker stop` never ran and the container kept
// running after the app exited. buildSentinelStopScript() must use the
// detected runtime as the primary binary and keep the other runtime as a
// fallback. Real-shell execution of the script is covered in
// sentinelScript.test.ts.

describe('[Podman-exit-fix] buildSentinelStopScript', () => {
  it('waits for the parent PID to die before stopping the container', () => {
    const script = buildSentinelStopScript(4242, 'transcriptionsuite-container', 'podman');
    expect(script).toContain('kill -0 4242');
    expect(script).toContain('transcriptionsuite-container');
  });

  it('podman primary: tries podman first, docker as fallback', () => {
    const script = buildSentinelStopScript(4242, 'c', 'podman');
    expect(script).toContain('podman stop --time 10 c');
    expect(script).toContain('docker stop --time 10 c');
    expect(script.indexOf('podman stop')).toBeLessThan(script.indexOf('docker stop'));
  });

  it('docker primary: tries docker first, podman as fallback', () => {
    const script = buildSentinelStopScript(4242, 'c', 'docker');
    expect(script).toContain('docker stop --time 10 c');
    expect(script).toContain('podman stop --time 10 c');
    expect(script.indexOf('docker stop')).toBeLessThan(script.indexOf('podman stop'));
  });

  it('always exits 0 (fallback chain ends with `|| true`)', () => {
    const script = buildSentinelStopScript(4242, 'c', 'podman');
    expect(script.trimEnd().endsWith('|| true')).toBe(true);
  });
});
