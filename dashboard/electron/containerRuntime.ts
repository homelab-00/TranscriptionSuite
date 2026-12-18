/**
 * Container runtime detection — Docker vs Podman.
 *
 * Detects which container runtime is available on the system, caches
 * the result, and exports the resolved binary name and runtime-specific
 * configuration.  Podman's CLI is a Docker drop-in, so most commands
 * work identically with just a binary-name swap.
 *
 * Detection order:
 *   1. CONTAINER_RUNTIME env override ('docker' | 'podman')
 *   2. `docker version` — validates daemon connectivity
 *   3. `podman version` — validates Podman availability
 *   4. Falls back to binary presence checks for better error messaging
 */

import { execFile } from 'child_process';
import net from 'net';
import { promisify } from 'util';
import { existsSync, accessSync, constants as fsConstants } from 'fs';
import path from 'path';

const execFileAsync = promisify(execFile);

// ─── Types ───────────────────────────────────────────────────────────────────

export type ContainerRuntimeKind = 'docker' | 'podman';

export interface ContainerRuntime {
  /** Which runtime was detected */
  kind: ContainerRuntimeKind;
  /** Binary name to use for CLI commands ('docker' or 'podman') */
  bin: ContainerRuntimeKind;
  /** Display name for UI labels */
  displayName: string;
}

export interface DetectionResult {
  runtime: ContainerRuntime | null;
  /** True if binary was found but daemon/service is not running */
  binaryFoundButNotRunning: boolean;
  /** Which binary was found (for error messaging) */
  binaryFound: string | null;
  /** True when Podman CLI works but the API socket is not listening */
  socketDead?: boolean;
  /** Actionable guidance for the user when detection fails */
  guidance?: string;
  /** Whether `<runtime> compose` is available as a subcommand */
  composeAvailable?: boolean;
}

// ─── Socket Paths ────────────────────────────────────────────────────────────

export interface SocketPaths {
  system: string;
  user: (uid: number) => string;
  envVar: string;
}

export const DOCKER_SOCKET_PATHS: SocketPaths = {
  system: '/var/run/docker.sock',
  user: (uid: number) => `/run/user/${uid}/docker.sock`,
  envVar: 'DOCKER_HOST',
};

export const PODMAN_SOCKET_PATHS: SocketPaths = {
  system: '/var/run/podman/podman.sock',
  user: (uid: number) => `/run/user/${uid}/podman/podman.sock`,
  envVar: 'CONTAINER_HOST',
};

export function getSocketPaths(kind: ContainerRuntimeKind): SocketPaths {
  return kind === 'podman' ? PODMAN_SOCKET_PATHS : DOCKER_SOCKET_PATHS;
}

// ─── Detection ───────────────────────────────────────────────────────────────

let cachedResult: DetectionResult | null = null;

/**
 * Directories appended to PATH when resolving container-runtime commands.
 *
 * On Windows, Podman's `compose` subcommand is only a thin wrapper that shells
 * out to an EXTERNAL provider binary (docker-compose.exe / podman-compose.exe),
 * which podman locates by searching PATH. The provider's directory must
 * therefore be present in the environment we hand to `podman` — otherwise
 * `podman compose` fails with exit 125 even though `podman` itself works fine
 * (GH #158). A GUI Electron process launched from a pre-existing Explorer
 * session does not always inherit the post-install user PATH a fresh terminal
 * sees, so we add the well-known provider locations defensively. Every entry is
 * additive and de-duplicated by the caller; non-existent dirs are harmless.
 *
 * Exported (and parameterised on platform/env) so it can be unit-tested without
 * mutating global process state.
 */
export function getRuntimePathAdditions(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (platform !== 'win32') {
    return ['/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  }

  const programFiles = env.ProgramFiles ?? 'C:\\Program Files';
  const userProfile = env.USERPROFILE ?? null;
  const localAppData = env.LOCALAPPDATA ?? (userProfile ? `${userProfile}\\AppData\\Local` : null);

  const entries: string[] = [
    // Docker Desktop bundles the compose plugin here.
    `${programFiles}\\Docker\\Docker\\resources\\bin`,
    // Machine-wide Podman install.
    `${programFiles}\\RedHat\\Podman`,
  ];
  if (localAppData) {
    // App-execution-alias providers (docker-compose.exe) live under WindowsApps.
    entries.push(`${localAppData}\\Microsoft\\WindowsApps`);
    // Per-user Podman install (Podman Desktop default location).
    entries.push(`${localAppData}\\Programs\\Podman`);
  }
  if (userProfile) {
    // `pip install --user podman-compose` drops the shim here.
    entries.push(`${userProfile}\\.local\\bin`);
  }
  return entries;
}

function buildDetectionEnv(): NodeJS.ProcessEnv {
  const delimiter = path.delimiter;
  const currentPath = process.env.PATH ?? '';
  const mergedPath = Array.from(
    new Set([...currentPath.split(delimiter).filter(Boolean), ...getRuntimePathAdditions()]),
  ).join(delimiter);
  return { ...process.env, PATH: mergedPath };
}

async function tryExec(cmd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(cmd, args, {
    env: buildDetectionEnv(),
    timeout: 10_000,
  });
  return stdout.trim();
}

async function probeRuntime(bin: string): Promise<boolean> {
  try {
    await tryExec(bin, ['version', '--format', '{{.Server.Version}}']);
    return true;
  } catch {
    return false;
  }
}

async function probeBinary(bin: string): Promise<boolean> {
  try {
    await tryExec(bin, ['--version']);
    return true;
  } catch {
    return false;
  }
}

/**
 * Verify that the API socket for a container runtime is actually listening.
 * Podman's CLI can work without a socket (it forks internally), but
 * `docker-compose` (used by `podman compose` as external provider) requires
 * an active socket.  Returns true if a TCP/Unix connection succeeds.
 */
async function probeSocket(kind: ContainerRuntimeKind): Promise<boolean> {
  if (process.platform !== 'linux') return true; // macOS/Windows use Docker Desktop
  if (typeof process.getuid !== 'function') return true;

  // If an explicit host is configured (e.g. tcp://...), the socket file check
  // is irrelevant — the runtime will connect via the configured transport.
  const paths = getSocketPaths(kind);
  if (process.env[paths.envVar] || process.env.DOCKER_HOST) return true;

  const uid = process.getuid();
  // Prefer user socket for rootless, fall back to system socket
  const candidates = [paths.user(uid), paths.system];
  const socketPath = candidates.find((p) => existsSync(p));
  if (!socketPath) {
    console.warn(`[ContainerRuntime] No ${kind} socket file found at: ${candidates.join(', ')}`);
    return false;
  }
  console.log(`[ContainerRuntime] Probing ${kind} socket at ${socketPath}`);

  return new Promise<boolean>((resolve) => {
    const sock = net.connect({ path: socketPath });
    const timer = setTimeout(() => {
      sock.destroy();
      resolve(false);
    }, 3_000);
    sock.on('connect', () => {
      clearTimeout(timer);
      sock.destroy();
      resolve(true);
    });
    sock.on('error', () => {
      clearTimeout(timer);
      sock.destroy();
      resolve(false);
    });
  });
}

/**
 * Check whether `<bin> compose version` succeeds.
 * Docker requires the compose-v2 CLI plugin; Podman bundles compose natively.
 */
async function probeCompose(bin: string): Promise<boolean> {
  try {
    await execFileAsync(bin, ['compose', 'version'], {
      env: buildDetectionEnv(),
      timeout: 5_000,
    });
    return true;
  } catch {
    return false;
  }
}

const DOCKER_COMPOSE_MISSING_GUIDANCE =
  'Docker is running but the Compose plugin is not installed. ' +
  'Fix: run  sudo apt install docker-compose-v2  (Debian/Ubuntu) ' +
  'or install Docker Desktop which bundles Compose — ' +
  'then click "Retry Detection" in the app.';

/**
 * Guidance shown when Podman is running but its external compose provider was
 * not found. Platform-aware (GH #158): on Windows the provider is usually
 * present but unreachable because the app's PATH lacks its directory, so the
 * advice differs from the Linux "install the package" case.
 */
function podmanComposeMissingGuidance(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    return (
      'Podman is running but its Compose provider (docker-compose.exe) was not found. ' +
      'Install Docker Compose — e.g. via Podman Desktop’s Compose setup, or ' +
      '`winget install Docker.DockerCompose` — then RESTART Transcription Suite ' +
      '(launch it from the Start Menu / a fresh terminal so it inherits the updated ' +
      'PATH) and click "Retry Detection".'
    );
  }
  return (
    'Podman is running but the compose plugin was not found. ' +
    'Fix: install podman-compose (pip install podman-compose) or ' +
    'docker-compose-v2 — then click "Retry Detection" in the app.'
  );
}

const PODMAN_SOCKET_GUIDANCE =
  'Podman was detected but its API socket is not active. ' +
  'External compose providers (docker-compose) require the socket to be running. ' +
  'Fix: run  systemctl --user enable --now podman.socket  — ' +
  'then click "Retry Detection" in the app.';

function makeRuntime(kind: ContainerRuntimeKind): ContainerRuntime {
  return {
    kind,
    bin: kind,
    displayName: kind === 'podman' ? 'Podman' : 'Docker',
  };
}

/**
 * Detect the available container runtime.
 *
 * Checks in order:
 *   1. CONTAINER_RUNTIME env override
 *   2. Docker daemon connectivity
 *   3. Podman availability
 *   4. Binary-only presence for error messaging
 */
export async function detectRuntime(): Promise<DetectionResult> {
  // Check for env override
  const override = process.env.CONTAINER_RUNTIME?.toLowerCase();
  if (override === 'docker' || override === 'podman') {
    const runtime = makeRuntime(override);
    const running = await probeRuntime(override);
    console.log(
      `[ContainerRuntime] Override CONTAINER_RUNTIME=${override}, daemon ${running ? 'running' : 'not running'}`,
    );
    if (running && override === 'podman' && !(await probeSocket('podman'))) {
      console.warn(
        '[ContainerRuntime] Override: Podman CLI responds but API socket is not listening.',
      );
      return {
        runtime: null,
        binaryFoundButNotRunning: true,
        binaryFound: override,
        socketDead: true,
        guidance: PODMAN_SOCKET_GUIDANCE,
      };
    }
    const hasCompose = running ? await probeCompose(override) : undefined;
    if (running && !hasCompose) {
      console.warn(`[ContainerRuntime] Override: ${override} compose plugin not found`);
    }
    return {
      runtime: running ? runtime : null,
      binaryFoundButNotRunning: !running,
      binaryFound: override,
      composeAvailable: hasCompose ?? undefined,
      guidance:
        running && !hasCompose
          ? override === 'podman'
            ? podmanComposeMissingGuidance()
            : DOCKER_COMPOSE_MISSING_GUIDANCE
          : undefined,
    };
  }

  // Try Docker first (most common)
  if (await probeRuntime('docker')) {
    const runtime = makeRuntime('docker');
    const hasCompose = await probeCompose('docker');
    console.log(
      `[ContainerRuntime] Docker daemon detected (compose: ${hasCompose ? 'yes' : 'no'})`,
    );
    if (!hasCompose) {
      console.warn('[ContainerRuntime] Docker Compose V2 plugin is not installed');
    }
    return {
      runtime,
      binaryFoundButNotRunning: false,
      binaryFound: 'docker',
      composeAvailable: hasCompose,
      guidance: hasCompose ? undefined : DOCKER_COMPOSE_MISSING_GUIDANCE,
    };
  }

  // Try Podman
  if (await probeRuntime('podman')) {
    // Podman CLI works, but verify the API socket is alive — external compose
    // providers (docker-compose) connect via socket, not the CLI.
    if (!(await probeSocket('podman'))) {
      console.warn(
        '[ContainerRuntime] Podman CLI responds but API socket is not listening. ' +
          'Run: systemctl --user enable --now podman.socket',
      );
      return {
        runtime: null,
        binaryFoundButNotRunning: true,
        binaryFound: 'podman',
        socketDead: true,
        guidance: PODMAN_SOCKET_GUIDANCE,
      };
    }
    const runtime = makeRuntime('podman');
    const hasCompose = await probeCompose('podman');
    console.log(`[ContainerRuntime] Podman detected (compose: ${hasCompose ? 'yes' : 'no'})`);
    return {
      runtime,
      binaryFoundButNotRunning: false,
      binaryFound: 'podman',
      composeAvailable: hasCompose,
      guidance: hasCompose ? undefined : podmanComposeMissingGuidance(),
    };
  }

  // Neither daemon is running — check for binary presence for better errors
  if (await probeBinary('docker')) {
    console.log('[ContainerRuntime] Docker binary found but daemon is not running');
    return { runtime: null, binaryFoundButNotRunning: true, binaryFound: 'docker' };
  }
  if (await probeBinary('podman')) {
    console.log('[ContainerRuntime] Podman binary found but service is not running');
    return { runtime: null, binaryFoundButNotRunning: true, binaryFound: 'podman' };
  }

  console.error('[ContainerRuntime] No container runtime found');
  return { runtime: null, binaryFoundButNotRunning: false, binaryFound: null };
}

/** In-flight detection promise, memoized so concurrent callers share one probe. */
let inflightDetection: Promise<DetectionResult> | null = null;

/**
 * Get the cached detection result, running detection if needed.
 *
 * Memoizes the in-flight detection promise (not just the resolved value) so that
 * concurrent cold-cache callers share a single probe pass. Without this, the
 * renderer's mount-time `Promise.all([available(), …, getComposeAvailable()])`
 * — both of which route here — would each observe `cachedResult === null`
 * (it is only assigned after the first `await` resolves) and spawn their own
 * `<runtime> version` / `<runtime> compose version` subprocesses (GH #158).
 */
export async function getDetectionResult(): Promise<DetectionResult> {
  if (cachedResult) return cachedResult;
  if (!inflightDetection) {
    inflightDetection = (async () => {
      try {
        cachedResult = await detectRuntime();
        return cachedResult;
      } finally {
        inflightDetection = null;
      }
    })();
  }
  return inflightDetection;
}

/**
 * Get the detected container runtime, or null if none available.
 */
export async function getContainerRuntime(): Promise<ContainerRuntime | null> {
  const result = await getDetectionResult();
  return result.runtime;
}

/**
 * Get the runtime binary name. Returns 'docker' as default fallback
 * (commands will fail with a clear error if Docker isn't installed).
 */
export async function getRuntimeBin(): Promise<ContainerRuntimeKind> {
  const runtime = await getContainerRuntime();
  return runtime?.bin ?? 'docker';
}

/**
 * Build the POSIX shell one-liner executed by the crash-resilient container
 * sentinel (spawned via `setsid sh -c` from main.ts). The script waits for the
 * parent Electron PID to exit, then stops the app's container.
 *
 * The primary runtime binary is tried first; if that fails (binary missing, or
 * the daemon stopped between detection and app exit) the *other* runtime binary
 * is tried as a fallback, so the container is still reaped when the detection
 * result is stale. Errors are suppressed and the script always exits 0.
 *
 * Exported (and parameterised) so the command construction can be unit-tested
 * without spawning Electron.
 */
export function buildSentinelStopScript(
  pid: number,
  containerName: string,
  primaryBin: ContainerRuntimeKind,
): string {
  const fallbackBin: ContainerRuntimeKind = primaryBin === 'podman' ? 'docker' : 'podman';
  return [
    `while kill -0 ${pid} 2>/dev/null; do sleep 2; done;`,
    `${primaryBin} stop --time 10 ${containerName} 2>/dev/null ||`,
    `${fallbackBin} stop --time 10 ${containerName} 2>/dev/null || true`,
  ].join(' ');
}

/**
 * Reset cached detection. Call when the user clicks "Retry Detection".
 */
export function resetDetection(): void {
  cachedResult = null;
  inflightDetection = null;
}

/**
 * Resolve the rootless socket path for the detected runtime on Linux.
 * Returns the env var name and socket URI if the rootless socket exists
 * and the system socket is not accessible.
 */
export function resolveRootlessSocket(
  kind: ContainerRuntimeKind,
  uid: number,
): { envVar: string; socketUri: string } | null {
  if (process.platform !== 'linux') return null;

  const paths = getSocketPaths(kind);
  const userSocket = paths.user(uid);

  if (!existsSync(userSocket)) return null;

  // Only use rootless socket if system socket is not accessible.
  // Use the top-level ESM imports — `require()` is not defined when the
  // electron main process is packaged as ESM and silently failed here,
  // forcing every Linux user onto the rootless socket path.
  let systemAccessible = false;
  try {
    accessSync(paths.system, fsConstants.R_OK | fsConstants.W_OK);
    systemAccessible = true;
  } catch {
    systemAccessible = false;
  }

  if (systemAccessible) return null;

  return {
    envVar: paths.envVar,
    socketUri: `unix://${userSocket}`,
  };
}
