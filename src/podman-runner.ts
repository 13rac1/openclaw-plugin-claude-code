import { spawn } from "node:child_process";

/** Extra `-v` mount. Paths must exist on the host where the container
 * runtime daemon runs (not necessarily where this process runs — see
 * `hostPathTranslations` below). */
export interface ExtraMount {
  /** Absolute path on the container runtime host. */
  hostPath: string;
  /** Absolute path inside the sandbox container. */
  containerPath: string;
  /** `ro` or `rw`. Defaults to `rw`. */
  mode?: "ro" | "rw";
}

export interface PodmanConfig {
  runtime: string;
  image: string;
  startupTimeout: number; // Seconds to wait for first output
  idleTimeout: number; // Seconds with no output = hung
  memory: string;
  cpus: string;
  network: string;
  apparmorProfile?: string; // AppArmor profile name (empty = disabled)
  maxOutputSize: number; // Maximum output size in bytes (0 = unlimited)
  /**
   * Extra host env vars to pass through to the sandbox via `-e`.
   * Merged with the hard-coded defaults (`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`,
   * `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`). For each key, the plugin
   * first reads `process.env[key]`; if unset, it checks the optional
   * `envFallback` map. Useful for passing things like `CLAUDE_CODE_OAUTH_TOKEN`,
   * `GH_TOKEN`, `GITHUB_TOKEN`, or any other secret the sandboxed session needs.
   */
  extraEnvPassthrough?: readonly string[];
  /**
   * Fallback values for env passthrough keys when `process.env` is empty.
   * Typically populated from the host application's own config store
   * (e.g. OpenClaw's `env.vars`) at plugin init time.
   */
  envFallback?: Record<string, string>;
  /**
   * Extra `-v` mounts appended to the container. Resolved after
   * `hostPathTranslations` is applied to their `hostPath`. Typical uses:
   * SSH keys, GPG keyring, npm token store, credentials bind mounts.
   */
  extraMounts?: readonly ExtraMount[];
  /**
   * Prefix rewrites applied to every `-v` source path before it's handed
   * to the container runtime. Required when the plugin runs inside a
   * container with a mounted docker/podman socket ("docker-out-of-docker"):
   * the paths the plugin sees (`/home/claude/.claude`, `/workspace/...`)
   * are NOT visible to the host runtime daemon, so they must be rewritten
   * to the real host paths the daemon can bind-mount.
   *
   * The longest-matching key wins. Example:
   *   { "/root/.claude": "/var/lib/myapp/bot-01/claude-home",
   *     "/root/.openclaw": "/var/lib/myapp/bot-01" }
   */
  hostPathTranslations?: Record<string, string>;
}

export type ErrorType =
  | "startup_timeout"
  | "idle_timeout"
  | "oom"
  | "crash"
  | "spawn_failed"
  | "rate_limit"
  | "auth_expired";

export interface ResourceMetrics {
  memoryUsageMB?: number;
  memoryLimitMB?: number;
  memoryPercent?: number;
  cpuPercent?: number;
}

// Type for podman stats JSON output
interface PodmanStatsOutput {
  MemUsage?: string;
  mem_usage?: string;
  MemLimit?: string;
  mem_limit?: string;
  MemPerc?: string | number;
  CPUPerc?: string | number;
}

// Type for podman inspect JSON output
interface PodmanInspectState {
  Status?: string;
  Running?: boolean;
  ExitCode?: number;
  StartedAt?: string;
  FinishedAt?: string;
}

interface PodmanInspectOutput {
  State?: PodmanInspectState;
  Created?: string;
  Name?: string;
}

// Type for podman ps JSON output
interface PodmanPsOutput {
  Names?: string | string[];
  State?: string;
  Status?: string;
  Created?: string;
  CreatedAt?: string;
}

/** Container status returned by getContainerStatus */
export interface ContainerStatus {
  running: boolean;
  exitCode: number | null;
  startedAt: string | null;
  finishedAt: string | null;
}

/** Container info returned by listContainersByPrefix */
export interface ContainerInfo {
  name: string;
  running: boolean;
  createdAt: string;
}

/** Result of starting a detached container */
export interface DetachedStartResult {
  containerName: string;
  containerId: string;
}

function isPodmanStatsOutput(value: unknown): value is PodmanStatsOutput {
  if (typeof value !== "object" || value === null) return false;
  const obj = value as Record<string, unknown>;
  return "MemUsage" in obj || "mem_usage" in obj || "MemPerc" in obj || "CPUPerc" in obj;
}

function isPodmanInspectOutput(value: unknown): value is PodmanInspectOutput {
  if (typeof value !== "object" || value === null) return false;
  const obj = value as Record<string, unknown>;
  return "State" in obj || "Created" in obj || "Name" in obj;
}

function isPodmanPsOutput(value: unknown): value is PodmanPsOutput {
  if (typeof value !== "object" || value === null) return false;
  const obj = value as Record<string, unknown>;
  return "Names" in obj || "State" in obj || "Status" in obj;
}

/**
 * Apply `hostPathTranslations` prefix rewrites to a path. Longest matching
 * prefix wins. If no prefix matches the path is returned unchanged.
 *
 * Exported for unit testing.
 */
export function translateHostPath(
  p: string,
  translations: Record<string, string> | undefined
): string {
  if (!translations) return p;
  const prefixes = Object.keys(translations).sort((a, b) => b.length - a.length);
  for (const prefix of prefixes) {
    if (p === prefix || p.startsWith(prefix + "/")) {
      return translations[prefix] + p.slice(prefix.length);
    }
  }
  return p;
}

export class PodmanRunner {
  private config: PodmanConfig;

  constructor(config: PodmanConfig) {
    this.config = config;
  }

  async checkImage(): Promise<boolean> {
    return new Promise((resolve) => {
      const proc = spawn(this.config.runtime, ["image", "exists", this.config.image], {
        stdio: "ignore",
      });

      proc.on("error", () => resolve(false));
      proc.on("close", (code) => resolve(code === 0));
    });
  }

  async killContainer(sessionKey: string): Promise<void> {
    const containerName = `claude-${sessionKey.replace(/[^a-zA-Z0-9-]/g, "-")}`;

    // First try to kill, then remove (in case it's stopped but not removed)
    await new Promise<void>((resolve) => {
      const proc = spawn(this.config.runtime, ["kill", containerName], {
        stdio: "ignore",
      });
      proc.on("error", () => resolve());
      proc.on("close", () => resolve());
    });

    await new Promise<void>((resolve) => {
      const proc = spawn(this.config.runtime, ["rm", "-f", containerName], {
        stdio: "ignore",
      });
      proc.on("error", () => resolve());
      proc.on("close", () => resolve());
    });
  }

  /**
   * Wait for a container to exit. Returns the exit code.
   * This blocks until the container stops.
   */
  async waitForContainer(containerName: string): Promise<number> {
    return new Promise((resolve) => {
      const proc = spawn(this.config.runtime, ["wait", containerName], {
        stdio: ["ignore", "pipe", "ignore"],
      });

      let output = "";
      proc.stdout.on("data", (data: Buffer) => {
        output += data.toString();
      });

      proc.on("close", (code) => {
        if (code === 0) {
          const exitCode = parseInt(output.trim(), 10);
          resolve(isNaN(exitCode) ? 1 : exitCode);
        } else {
          // Container doesn't exist or error - treat as exit code 1
          resolve(1);
        }
      });

      proc.on("error", () => resolve(1));
    });
  }

  async verifyContainerRunning(containerName: string, retries = 3): Promise<boolean> {
    for (let i = 0; i < retries; i++) {
      await new Promise((r) => setTimeout(r, 500));
      const exists = await new Promise<boolean>((resolve) => {
        const proc = spawn(this.config.runtime, ["container", "exists", containerName], {
          stdio: "ignore",
        });
        proc.on("close", (code) => resolve(code === 0));
        proc.on("error", () => resolve(false));
      });
      if (exists) return true;
    }
    return false;
  }

  /**
   * Get resource metrics for a running container.
   * Returns undefined if container is not running or stats unavailable.
   */
  getContainerStats(containerName: string): Promise<ResourceMetrics | undefined> {
    return new Promise((resolve) => {
      const proc = spawn(
        this.config.runtime,
        ["stats", "--no-stream", "--format", "json", containerName],
        { stdio: ["ignore", "pipe", "ignore"] }
      );

      let stdout = "";
      let timeoutId: ReturnType<typeof setTimeout> | null = null;

      proc.stdout.on("data", (data: Buffer) => {
        stdout += data.toString();
      });

      proc.on("error", () => resolve(undefined));
      proc.on("close", (code) => {
        if (timeoutId) clearTimeout(timeoutId);
        if (code !== 0) {
          resolve(undefined);
          return;
        }

        try {
          const stats: unknown = JSON.parse(stdout);
          // Podman stats JSON format - may be array or single object
          const statArray = Array.isArray(stats) ? stats : [stats];
          const stat: unknown = statArray[0];

          if (!isPodmanStatsOutput(stat)) {
            resolve(undefined);
            return;
          }

          const memUsage = this.parseMemoryString(stat.MemUsage ?? stat.mem_usage);
          const memLimit = this.parseMemoryString(stat.MemLimit ?? stat.mem_limit);

          resolve({
            memoryUsageMB: memUsage,
            memoryLimitMB: memLimit,
            memoryPercent: stat.MemPerc
              ? parseFloat(String(stat.MemPerc).replace("%", ""))
              : undefined,
            cpuPercent: stat.CPUPerc
              ? parseFloat(String(stat.CPUPerc).replace("%", ""))
              : undefined,
          });
        } catch {
          resolve(undefined);
        }
      });

      // Timeout after 5s
      timeoutId = setTimeout(() => {
        proc.kill();
        resolve(undefined);
      }, 5000);
    });
  }

  /**
   * Parse memory string like "123.4MiB" or "1.2GiB" to MB
   */
  parseMemoryString(memStr: string | undefined): number | undefined {
    if (!memStr) return undefined;

    // Handle "used / limit" format (e.g., "256MiB / 512MiB")
    const parts = memStr.split("/");
    const valueStr = parts[0].trim();

    const match = /^([\d.]+)\s*(B|KB|KiB|MB|MiB|GB|GiB)/i.exec(valueStr);
    if (!match) return undefined;

    const value = parseFloat(match[1]);
    const unit = match[2].toLowerCase();

    switch (unit) {
      case "b":
        return value / (1024 * 1024);
      case "kb":
      case "kib":
        return value / 1024;
      case "mb":
      case "mib":
        return value;
      case "gb":
      case "gib":
        return value * 1024;
      default:
        return undefined;
    }
  }

  /**
   * Start a container in detached mode. Returns immediately with container ID.
   * Mounts hostClaudeDir directly so OAuth token refreshes persist to host.
   */
  async startDetached(params: {
    sessionKey: string;
    prompt: string;
    hostClaudeDir: string;
    workspaceDir: string;
    resumeSessionId?: string;
    apiKey?: string;
    gitEnv?: { name: string; email: string };
  }): Promise<DetachedStartResult> {
    const containerName = `claude-${params.sessionKey.replace(/[^a-zA-Z0-9-]/g, "-")}`;

    // Clean up stale container from previous run
    await this.killContainer(params.sessionKey);

    // Build the claude command
    const resumeFlag = params.resumeSessionId ? `--resume '${params.resumeSessionId}'` : "";
    const escapedPrompt = params.prompt.replace(/'/g, "'\\''");
    const claudeCmd = `claude --dangerously-skip-permissions ${resumeFlag} -p '${escapedPrompt}' --output-format stream-json --verbose --include-partial-messages < /dev/null 2>&1`;

    const args = [
      "run",
      "--detach",
      "--name",
      containerName,
      "--userns=keep-id:uid=1000,gid=1000",
      "--network",
      this.config.network,
      "--cap-drop",
      "ALL",
    ];

    if (this.config.apparmorProfile) {
      args.push("--security-opt", `apparmor=${this.config.apparmorProfile}`);
    }

    const translations = this.config.hostPathTranslations;
    args.push(
      "--memory",
      this.config.memory,
      "--cpus",
      this.config.cpus,
      "--pids-limit",
      "100",
      "--tmpfs",
      "/tmp:rw,nosuid,size=512m",
      "-v",
      `${translateHostPath(params.hostClaudeDir, translations)}:/home/claude/.claude:rw`,
      "-v",
      `${translateHostPath(params.workspaceDir, translations)}:/workspace:rw`
    );

    // Extra user-configured mounts (ssh keys, gpg, credentials, ...).
    for (const m of this.config.extraMounts ?? []) {
      const mode = m.mode ?? "rw";
      args.push("-v", `${translateHostPath(m.hostPath, translations)}:${m.containerPath}:${mode}`);
    }

    if (params.apiKey) {
      args.push("-e", `ANTHROPIC_API_KEY=${params.apiKey}`);
    }

    // Pass through selected host env vars for compatible proxy/auth setups.
    // Built-in keys are always checked; callers may extend the list via
    // `config.extraEnvPassthrough`. Values come from `process.env` first,
    // then `config.envFallback` (useful when the plugin host does not
    // inject its own config.env vars into process.env).
    const BUILTIN_PASSTHROUGH_KEYS = [
      "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
      "ANTHROPIC_BASE_URL",
      "ANTHROPIC_AUTH_TOKEN",
    ] as const;
    const passthroughEnvKeys = Array.from(
      new Set([...BUILTIN_PASSTHROUGH_KEYS, ...(this.config.extraEnvPassthrough ?? [])])
    );
    const envFallback = this.config.envFallback ?? {};
    for (const key of passthroughEnvKeys) {
      const value = process.env[key] ?? envFallback[key];
      if (value && value.length > 0) {
        args.push("-e", `${key}=${value}`);
      }
    }

    if (params.gitEnv) {
      args.push(
        "-e",
        `GIT_AUTHOR_NAME=${params.gitEnv.name}`,
        "-e",
        `GIT_AUTHOR_EMAIL=${params.gitEnv.email}`,
        "-e",
        `GIT_COMMITTER_NAME=${params.gitEnv.name}`,
        "-e",
        `GIT_COMMITTER_EMAIL=${params.gitEnv.email}`
      );
    }

    args.push("-w", "/workspace", "--entrypoint", "/bin/bash", this.config.image, "-c", claudeCmd);

    return new Promise((resolve, reject) => {
      const proc = spawn(this.config.runtime, args, {
        stdio: ["ignore", "pipe", "pipe"],
      });

      let stdout = "";
      let stderr = "";

      proc.stdout.on("data", (data: Buffer) => {
        stdout += data.toString();
      });

      proc.stderr.on("data", (data: Buffer) => {
        stderr += data.toString();
      });

      proc.on("error", (err) => {
        reject(new Error(`Failed to spawn ${this.config.runtime}: ${err.message}`));
      });

      proc.on("close", (code) => {
        if (code !== 0) {
          reject(new Error(`Failed to start container: ${stderr || stdout}`));
          return;
        }
        const containerId = stdout.trim();
        resolve({ containerName, containerId });
      });
    });
  }

  /**
   * Get the status of a container by name.
   */
  async getContainerStatus(containerName: string): Promise<ContainerStatus | null> {
    return new Promise((resolve) => {
      const proc = spawn(this.config.runtime, ["inspect", "--format", "json", containerName], {
        stdio: ["ignore", "pipe", "ignore"],
      });

      let stdout = "";

      proc.stdout.on("data", (data: Buffer) => {
        stdout += data.toString();
      });

      proc.on("error", () => resolve(null));
      proc.on("close", (code) => {
        if (code !== 0) {
          resolve(null);
          return;
        }

        try {
          const parsed: unknown = JSON.parse(stdout);
          const inspectArray = Array.isArray(parsed) ? parsed : [parsed];
          const inspect: unknown = inspectArray[0];

          if (!isPodmanInspectOutput(inspect) || !inspect.State) {
            resolve(null);
            return;
          }

          const state = inspect.State;
          resolve({
            running: state.Running ?? false,
            exitCode: state.ExitCode ?? null,
            startedAt: state.StartedAt ?? null,
            finishedAt: state.FinishedAt ?? null,
          });
        } catch {
          resolve(null);
        }
      });
    });
  }

  /**
   * Get logs from a container.
   */
  async getContainerLogs(
    containerName: string,
    opts?: { since?: string; tail?: number }
  ): Promise<string | null> {
    return new Promise((resolve) => {
      const args = ["logs"];

      if (opts?.since) {
        args.push("--since", opts.since);
      }
      if (opts?.tail !== undefined) {
        args.push("--tail", String(opts.tail));
      }

      args.push(containerName);

      const proc = spawn(this.config.runtime, args, {
        stdio: ["ignore", "pipe", "pipe"],
      });

      let output = "";

      proc.stdout.on("data", (data: Buffer) => {
        output += data.toString();
      });

      proc.stderr.on("data", (data: Buffer) => {
        output += data.toString();
      });

      proc.on("error", () => resolve(null));
      proc.on("close", (code) => {
        if (code !== 0) {
          resolve(null);
          return;
        }
        resolve(output);
      });
    });
  }

  /**
   * List all containers matching a name prefix.
   */
  async listContainersByPrefix(prefix: string): Promise<ContainerInfo[]> {
    return new Promise((resolve) => {
      const proc = spawn(
        this.config.runtime,
        ["ps", "-a", "--filter", `name=^${prefix}`, "--format", "json"],
        { stdio: ["ignore", "pipe", "ignore"] }
      );

      let stdout = "";

      proc.stdout.on("data", (data: Buffer) => {
        stdout += data.toString();
      });

      proc.on("error", () => resolve([]));
      proc.on("close", (code) => {
        if (code !== 0) {
          resolve([]);
          return;
        }

        try {
          // Podman outputs one JSON object per line
          const lines = stdout.trim().split("\n").filter(Boolean);
          const containers: ContainerInfo[] = [];

          for (const line of lines) {
            const parsed: unknown = JSON.parse(line);
            if (!isPodmanPsOutput(parsed)) continue;

            const name = Array.isArray(parsed.Names) ? parsed.Names[0] : parsed.Names;
            if (!name) continue;

            const running =
              parsed.State === "running" ||
              (typeof parsed.Status === "string" && parsed.Status.startsWith("Up"));

            containers.push({
              name,
              running,
              createdAt: parsed.Created ?? parsed.CreatedAt ?? "",
            });
          }

          resolve(containers);
        } catch {
          resolve([]);
        }
      });
    });
  }

  /**
   * Stream logs from a running container in real-time.
   * Calls onData for each chunk of output.
   * Returns when the container exits (via podman wait).
   */
  async streamContainerLogs(
    containerName: string,
    onData: (chunk: string) => void
  ): Promise<number> {
    return new Promise((resolve) => {
      // Use `podman logs -f` to follow logs in real-time
      const proc = spawn(this.config.runtime, ["logs", "-f", containerName], {
        stdio: ["ignore", "pipe", "pipe"],
      });

      proc.stdout.on("data", (data: Buffer) => onData(data.toString()));
      proc.stderr.on("data", (data: Buffer) => onData(data.toString()));

      proc.on("close", (code) => resolve(code ?? 0));
      proc.on("error", () => resolve(1));
    });
  }

  /**
   * Generate container name from session key.
   */
  containerNameFromSessionKey(sessionKey: string): string {
    return `claude-${sessionKey.replace(/[^a-zA-Z0-9-]/g, "-")}`;
  }

  /**
   * Extract session key from container name.
   */
  sessionKeyFromContainerName(containerName: string): string | null {
    if (!containerName.startsWith("claude-")) {
      return null;
    }
    return containerName.slice(7); // Remove "claude-" prefix
  }
}
