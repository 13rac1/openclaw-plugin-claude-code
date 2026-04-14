import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { PodmanConfig } from "./podman-runner";
import { PodmanRunner, translateHostPath } from "./podman-runner";
import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";

vi.mock("node:child_process", () => ({
  spawn: vi.fn(),
}));

const mockSpawn = vi.mocked(spawn);

function createMockProcess(): ChildProcess & { killed: boolean } {
  const proc = new EventEmitter() as ChildProcess & { killed: boolean };
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();

  // Increase max listeners to avoid warnings in tests
  proc.setMaxListeners(20);
  stdout.setMaxListeners(20);
  stderr.setMaxListeners(20);

  proc.stdout = stdout as NodeJS.ReadableStream;
  proc.stderr = stderr as NodeJS.ReadableStream;
  proc.stdin = {
    write: vi.fn(),
    end: vi.fn(),
  } as unknown as NodeJS.WritableStream;
  proc.killed = false;
  proc.kill = vi.fn(() => {
    proc.killed = true;
    return true;
  });
  return proc;
}

describe("PodmanRunner", () => {
  const config: PodmanConfig = {
    runtime: "podman",
    image: "openclaw-claude-code:latest",
    startupTimeout: 30,
    idleTimeout: 120,
    memory: "2g",
    cpus: "1.0",
    network: "none",
    maxOutputSize: 0, // Unlimited by default for existing tests
  };

  let runner: PodmanRunner;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    runner = new PodmanRunner(config);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("checkImage", () => {
    it("returns true when image exists", async () => {
      const mockProc = createMockProcess();
      mockSpawn.mockReturnValue(mockProc);

      const checkPromise = runner.checkImage();

      // Emit close synchronously
      mockProc.emit("close", 0);

      const result = await checkPromise;
      expect(result).toBe(true);
      expect(mockSpawn).toHaveBeenCalledWith(
        "podman",
        ["image", "exists", "openclaw-claude-code:latest"],
        { stdio: "ignore" }
      );
    });

    it("returns false when image does not exist", async () => {
      const mockProc = createMockProcess();
      mockSpawn.mockReturnValue(mockProc);

      const checkPromise = runner.checkImage();

      mockProc.emit("close", 1);

      const result = await checkPromise;
      expect(result).toBe(false);
    });

    it("returns false on spawn error", async () => {
      const mockProc = createMockProcess();
      mockSpawn.mockReturnValue(mockProc);

      const checkPromise = runner.checkImage();

      mockProc.emit("error", new Error("podman not found"));

      const result = await checkPromise;
      expect(result).toBe(false);
    });
  });

  describe("killContainer", () => {
    it("kills and removes container with sanitized name", async () => {
      const mockProc1 = createMockProcess();
      const mockProc2 = createMockProcess();
      mockSpawn.mockReturnValueOnce(mockProc1).mockReturnValueOnce(mockProc2);

      const killPromise = runner.killContainer("user@123");

      // First process (kill) completes
      mockProc1.emit("close", 0);
      // Allow the promise chain to continue
      await Promise.resolve();
      // Second process (rm -f) completes
      mockProc2.emit("close", 0);

      await killPromise;

      expect(mockSpawn).toHaveBeenCalledWith("podman", ["kill", "claude-user-123"], {
        stdio: "ignore",
      });
      expect(mockSpawn).toHaveBeenCalledWith("podman", ["rm", "-f", "claude-user-123"], {
        stdio: "ignore",
      });
    });

    it("resolves even on error", async () => {
      const mockProc1 = createMockProcess();
      const mockProc2 = createMockProcess();
      mockSpawn.mockReturnValueOnce(mockProc1).mockReturnValueOnce(mockProc2);

      const killPromise = runner.killContainer("test");

      // First process (kill) errors
      mockProc1.emit("error", new Error("container not found"));
      // Allow the promise chain to continue
      await Promise.resolve();
      // Second process (rm -f) completes
      mockProc2.emit("close", 0);

      // Should not throw
      await expect(killPromise).resolves.toBeUndefined();
    });
  });

  describe("verifyContainerRunning", () => {
    it("returns true when container exists", async () => {
      // This test needs real timers due to async promise chains with setTimeout
      vi.useRealTimers();

      const mockProc = createMockProcess();
      // Emit close right after spawn returns
      mockSpawn.mockImplementation(() => {
        setImmediate(() => mockProc.emit("close", 0));
        return mockProc;
      });

      const verifyPromise = runner.verifyContainerRunning("test-container", 1);
      const result = await verifyPromise;

      expect(result).toBe(true);
      expect(mockSpawn).toHaveBeenCalledWith("podman", ["container", "exists", "test-container"], {
        stdio: "ignore",
      });

      vi.useFakeTimers();
    });

    it("retries and returns false after all retries fail", async () => {
      // This test needs real timers due to async promise chains with setTimeout
      vi.useRealTimers();

      const mockProcs = [createMockProcess(), createMockProcess(), createMockProcess()];

      // Use mockImplementation to emit close right after spawn returns
      let spawnCount = 0;
      mockSpawn.mockImplementation(() => {
        const proc = mockProcs[spawnCount];
        spawnCount++;
        // Schedule close to fire after listeners are set up
        setImmediate(() => proc.emit("close", 1));
        return proc;
      });

      const verifyPromise = runner.verifyContainerRunning("test-container", 3);
      const result = await verifyPromise;

      expect(result).toBe(false);
      expect(spawnCount).toBe(3);

      vi.useFakeTimers();
    });
  });

  describe("parseMemoryString", () => {
    it("parses MiB values", () => {
      expect((runner as any).parseMemoryString("256MiB")).toBe(256);
      expect((runner as any).parseMemoryString("512.5MiB")).toBeCloseTo(512.5);
    });

    it("parses MB values", () => {
      expect((runner as any).parseMemoryString("256MB")).toBe(256);
      expect((runner as any).parseMemoryString("100.5MB")).toBeCloseTo(100.5);
    });

    it("parses GiB values", () => {
      expect((runner as any).parseMemoryString("1GiB")).toBe(1024);
      expect((runner as any).parseMemoryString("2.5GiB")).toBe(2560);
    });

    it("parses KiB values", () => {
      expect((runner as any).parseMemoryString("1024KiB")).toBe(1);
      expect((runner as any).parseMemoryString("2048KiB")).toBe(2);
    });

    it("parses B values", () => {
      expect((runner as any).parseMemoryString("1048576B")).toBeCloseTo(1);
    });

    it("handles 'used / limit' format", () => {
      expect((runner as any).parseMemoryString("256MiB / 512MiB")).toBe(256);
    });

    it("returns undefined for invalid input", () => {
      expect((runner as any).parseMemoryString(undefined)).toBeUndefined();
      expect((runner as any).parseMemoryString("")).toBeUndefined();
      expect((runner as any).parseMemoryString("invalid")).toBeUndefined();
    });
  });

  describe("getContainerStats", () => {
    it("parses podman stats JSON output", async () => {
      const mockProc = createMockProcess();
      mockSpawn.mockReturnValue(mockProc);

      const statsPromise = runner.getContainerStats("test-container");

      (mockProc.stdout as EventEmitter).emit(
        "data",
        Buffer.from(
          JSON.stringify({
            MemUsage: "256MiB",
            MemLimit: "512MiB",
            MemPerc: "50.00%",
            CPUPerc: "25.00%",
          })
        )
      );
      mockProc.emit("close", 0);

      const result = await statsPromise;

      expect(result).toEqual({
        memoryUsageMB: 256,
        memoryLimitMB: 512,
        memoryPercent: 50,
        cpuPercent: 25,
      });

      expect(mockSpawn).toHaveBeenCalledWith(
        "podman",
        ["stats", "--no-stream", "--format", "json", "test-container"],
        { stdio: ["ignore", "pipe", "ignore"] }
      );
    });

    it("parses array format stats output", async () => {
      const mockProc = createMockProcess();
      mockSpawn.mockReturnValue(mockProc);

      const statsPromise = runner.getContainerStats("test-container");

      (mockProc.stdout as EventEmitter).emit(
        "data",
        Buffer.from(
          JSON.stringify([
            {
              MemUsage: "128MiB",
              MemLimit: "256MiB",
              MemPerc: "50%",
              CPUPerc: "10%",
            },
          ])
        )
      );
      mockProc.emit("close", 0);

      const result = await statsPromise;

      expect(result).toEqual({
        memoryUsageMB: 128,
        memoryLimitMB: 256,
        memoryPercent: 50,
        cpuPercent: 10,
      });
    });

    it("returns undefined on error", async () => {
      const mockProc = createMockProcess();
      mockSpawn.mockReturnValue(mockProc);

      const statsPromise = runner.getContainerStats("test-container");

      mockProc.emit("error", new Error("container not found"));

      const result = await statsPromise;
      expect(result).toBeUndefined();
    });

    it("returns undefined on non-zero exit", async () => {
      const mockProc = createMockProcess();
      mockSpawn.mockReturnValue(mockProc);

      const statsPromise = runner.getContainerStats("test-container");

      mockProc.emit("close", 1);

      const result = await statsPromise;
      expect(result).toBeUndefined();
    });

    it("returns undefined on invalid JSON", async () => {
      const mockProc = createMockProcess();
      mockSpawn.mockReturnValue(mockProc);

      const statsPromise = runner.getContainerStats("test-container");

      (mockProc.stdout as EventEmitter).emit("data", Buffer.from("not json"));
      mockProc.emit("close", 0);

      const result = await statsPromise;
      expect(result).toBeUndefined();
    });

    it("returns undefined on empty array", async () => {
      const mockProc = createMockProcess();
      mockSpawn.mockReturnValue(mockProc);

      const statsPromise = runner.getContainerStats("test-container");

      (mockProc.stdout as EventEmitter).emit("data", Buffer.from("[]"));
      mockProc.emit("close", 0);

      const result = await statsPromise;
      expect(result).toBeUndefined();
    });
  });

  describe("startDetached", () => {
    it("starts container in detached mode and returns container info", async () => {
      vi.useRealTimers();

      const mockKillProc = createMockProcess();
      const mockRmProc = createMockProcess();
      const mockRunProc = createMockProcess();

      mockSpawn
        .mockReturnValueOnce(mockKillProc)
        .mockReturnValueOnce(mockRmProc)
        .mockReturnValueOnce(mockRunProc);

      const promise = runner.startDetached({
        sessionKey: "test-session",
        prompt: "Hello world",
        hostClaudeDir: "/path/.claude",
        workspaceDir: "/path/workspace",
        apiKey: "sk-test",
      });

      // Complete cleanup
      mockKillProc.emit("close", 0);
      await new Promise((r) => setImmediate(r));
      mockRmProc.emit("close", 0);
      await new Promise((r) => setImmediate(r));

      // Return container ID
      (mockRunProc.stdout as EventEmitter).emit("data", Buffer.from("abc123def456\n"));
      mockRunProc.emit("close", 0);

      const result = await promise;

      expect(result.containerName).toBe("claude-test-session");
      expect(result.containerId).toBe("abc123def456");

      // Verify detach flag was used
      const runCall = mockSpawn.mock.calls[2];
      expect(runCall[1]).toContain("--detach");

      vi.useFakeTimers();
    });

    it("rejects on spawn error", async () => {
      vi.useRealTimers();

      const mockKillProc = createMockProcess();
      const mockRmProc = createMockProcess();
      const mockRunProc = createMockProcess();

      mockSpawn
        .mockReturnValueOnce(mockKillProc)
        .mockReturnValueOnce(mockRmProc)
        .mockReturnValueOnce(mockRunProc);

      const promise = runner.startDetached({
        sessionKey: "test",
        prompt: "test",
        hostClaudeDir: "/path/.claude",
        workspaceDir: "/path/workspace",
      });

      mockKillProc.emit("close", 0);
      await new Promise((r) => setImmediate(r));
      mockRmProc.emit("close", 0);
      await new Promise((r) => setImmediate(r));

      mockRunProc.emit("error", new Error("spawn failed"));

      await expect(promise).rejects.toThrow("Failed to spawn podman");

      vi.useFakeTimers();
    });

    it("rejects on non-zero exit code", async () => {
      vi.useRealTimers();

      const mockKillProc = createMockProcess();
      const mockRmProc = createMockProcess();
      const mockRunProc = createMockProcess();

      mockSpawn
        .mockReturnValueOnce(mockKillProc)
        .mockReturnValueOnce(mockRmProc)
        .mockReturnValueOnce(mockRunProc);

      const promise = runner.startDetached({
        sessionKey: "test",
        prompt: "test",
        hostClaudeDir: "/path/.claude",
        workspaceDir: "/path/workspace",
      });

      mockKillProc.emit("close", 0);
      await new Promise((r) => setImmediate(r));
      mockRmProc.emit("close", 0);
      await new Promise((r) => setImmediate(r));

      (mockRunProc.stderr as EventEmitter).emit("data", Buffer.from("container error"));
      mockRunProc.emit("close", 1);

      await expect(promise).rejects.toThrow("Failed to start container");

      vi.useFakeTimers();
    });

    it("uses --userns=keep-id:uid=1000,gid=1000 for rootless podman UID mapping", async () => {
      vi.useRealTimers();

      const mockKillProc = createMockProcess();
      const mockRmProc = createMockProcess();
      const mockRunProc = createMockProcess();

      mockSpawn
        .mockReturnValueOnce(mockKillProc)
        .mockReturnValueOnce(mockRmProc)
        .mockReturnValueOnce(mockRunProc);

      const promise = runner.startDetached({
        sessionKey: "userns-test",
        prompt: "test userns",
        hostClaudeDir: "/path/.claude",
        workspaceDir: "/path/workspace",
      });

      mockKillProc.emit("close", 0);
      await new Promise((r) => setImmediate(r));
      mockRmProc.emit("close", 0);
      await new Promise((r) => setImmediate(r));

      (mockRunProc.stdout as EventEmitter).emit("data", Buffer.from("container-id\n"));
      mockRunProc.emit("close", 0);

      await promise;

      const runCall = mockSpawn.mock.calls[2];
      const args = runCall[1] as string[];

      // Verify --userns=keep-id:uid=1000,gid=1000 maps host user to container's claude user
      expect(args).toContain("--userns=keep-id:uid=1000,gid=1000");

      // Verify --user flag is NOT present (mapping handles it)
      expect(args).not.toContain("--user");

      vi.useFakeTimers();
    });

    it("injects git env vars when gitEnv is provided", async () => {
      vi.useRealTimers();

      const mockKillProc = createMockProcess();
      const mockRmProc = createMockProcess();
      const mockRunProc = createMockProcess();

      mockSpawn
        .mockReturnValueOnce(mockKillProc)
        .mockReturnValueOnce(mockRmProc)
        .mockReturnValueOnce(mockRunProc);

      const promise = runner.startDetached({
        sessionKey: "git-test",
        prompt: "test git env",
        hostClaudeDir: "/path/.claude",
        workspaceDir: "/path/workspace",
        gitEnv: { name: "Jane Dev", email: "jane@dev.io" },
      });

      mockKillProc.emit("close", 0);
      await new Promise((r) => setImmediate(r));
      mockRmProc.emit("close", 0);
      await new Promise((r) => setImmediate(r));

      (mockRunProc.stdout as EventEmitter).emit("data", Buffer.from("container-id\n"));
      mockRunProc.emit("close", 0);

      await promise;

      const runCall = mockSpawn.mock.calls[2];
      const args = runCall[1] as string[];

      expect(args).toContain("GIT_AUTHOR_NAME=Jane Dev");
      expect(args).toContain("GIT_AUTHOR_EMAIL=jane@dev.io");
      expect(args).toContain("GIT_COMMITTER_NAME=Jane Dev");
      expect(args).toContain("GIT_COMMITTER_EMAIL=jane@dev.io");

      vi.useFakeTimers();
    });

    it("omits git env vars when gitEnv is not provided", async () => {
      vi.useRealTimers();

      const mockKillProc = createMockProcess();
      const mockRmProc = createMockProcess();
      const mockRunProc = createMockProcess();

      mockSpawn
        .mockReturnValueOnce(mockKillProc)
        .mockReturnValueOnce(mockRmProc)
        .mockReturnValueOnce(mockRunProc);

      const promise = runner.startDetached({
        sessionKey: "no-git-test",
        prompt: "test no git env",
        hostClaudeDir: "/path/.claude",
        workspaceDir: "/path/workspace",
      });

      mockKillProc.emit("close", 0);
      await new Promise((r) => setImmediate(r));
      mockRmProc.emit("close", 0);
      await new Promise((r) => setImmediate(r));

      (mockRunProc.stdout as EventEmitter).emit("data", Buffer.from("container-id\n"));
      mockRunProc.emit("close", 0);

      await promise;

      const runCall = mockSpawn.mock.calls[2];
      const args = runCall[1] as string[];

      const gitArgs = args.filter((arg) => arg.startsWith("GIT_"));
      expect(gitArgs).toHaveLength(0);

      vi.useFakeTimers();
    });

    it("mounts volumes with :rw instead of :U", async () => {
      vi.useRealTimers();

      const mockKillProc = createMockProcess();
      const mockRmProc = createMockProcess();
      const mockRunProc = createMockProcess();

      mockSpawn
        .mockReturnValueOnce(mockKillProc)
        .mockReturnValueOnce(mockRmProc)
        .mockReturnValueOnce(mockRunProc);

      const promise = runner.startDetached({
        sessionKey: "mount-test",
        prompt: "test mounts",
        hostClaudeDir: "/path/.claude",
        workspaceDir: "/path/workspace",
      });

      mockKillProc.emit("close", 0);
      await new Promise((r) => setImmediate(r));
      mockRmProc.emit("close", 0);
      await new Promise((r) => setImmediate(r));

      (mockRunProc.stdout as EventEmitter).emit("data", Buffer.from("container-id\n"));
      mockRunProc.emit("close", 0);

      await promise;

      const runCall = mockSpawn.mock.calls[2];
      const args = runCall[1] as string[];

      // Verify :rw mounts (not :U)
      const claudeMount = args.find((arg) => arg.includes("/home/claude/.claude"));
      const workspaceMount = args.find((arg) => arg.includes("/workspace"));

      expect(claudeMount).toBe("/path/.claude:/home/claude/.claude:rw");
      expect(workspaceMount).toBe("/path/workspace:/workspace:rw");

      // Verify no :U mounts
      const uMounts = args.filter((arg) => arg.endsWith(":U"));
      expect(uMounts).toHaveLength(0);

      vi.useFakeTimers();
    });

    it("applies hostPathTranslations to mount source paths", async () => {
      vi.useRealTimers();

      const translatingRunner = new PodmanRunner({
        ...config,
        hostPathTranslations: {
          "/root/.claude": "/host/bot-01/claude-credentials",
          "/root/.openclaw": "/host/bot-01",
        },
      });

      const mockKillProc = createMockProcess();
      const mockRmProc = createMockProcess();
      const mockRunProc = createMockProcess();
      mockSpawn
        .mockReturnValueOnce(mockKillProc)
        .mockReturnValueOnce(mockRmProc)
        .mockReturnValueOnce(mockRunProc);

      const promise = translatingRunner.startDetached({
        sessionKey: "xlate",
        prompt: "p",
        hostClaudeDir: "/root/.claude",
        workspaceDir: "/root/.openclaw/workspace/xlate",
      });
      mockKillProc.emit("close", 0);
      await new Promise((r) => setImmediate(r));
      mockRmProc.emit("close", 0);
      await new Promise((r) => setImmediate(r));
      (mockRunProc.stdout as EventEmitter).emit("data", Buffer.from("cid\n"));
      mockRunProc.emit("close", 0);
      await promise;

      const args = mockSpawn.mock.calls[2][1] as string[];
      expect(args).toContain("/host/bot-01/claude-credentials:/home/claude/.claude:rw");
      expect(args).toContain("/host/bot-01/workspace/xlate:/workspace:rw");

      vi.useFakeTimers();
    });

    it("appends extraMounts with default and explicit modes", async () => {
      vi.useRealTimers();

      const withMountsRunner = new PodmanRunner({
        ...config,
        extraMounts: [
          { hostPath: "/host/ssh-keys", containerPath: "/home/claude/.ssh" },
          { hostPath: "/host/gpg", containerPath: "/home/claude/.gnupg", mode: "ro" },
        ],
      });

      const mockKillProc = createMockProcess();
      const mockRmProc = createMockProcess();
      const mockRunProc = createMockProcess();
      mockSpawn
        .mockReturnValueOnce(mockKillProc)
        .mockReturnValueOnce(mockRmProc)
        .mockReturnValueOnce(mockRunProc);

      const promise = withMountsRunner.startDetached({
        sessionKey: "em",
        prompt: "p",
        hostClaudeDir: "/path/.claude",
        workspaceDir: "/path/workspace",
      });
      mockKillProc.emit("close", 0);
      await new Promise((r) => setImmediate(r));
      mockRmProc.emit("close", 0);
      await new Promise((r) => setImmediate(r));
      (mockRunProc.stdout as EventEmitter).emit("data", Buffer.from("cid\n"));
      mockRunProc.emit("close", 0);
      await promise;

      const args = mockSpawn.mock.calls[2][1] as string[];
      expect(args).toContain("/host/ssh-keys:/home/claude/.ssh:rw");
      expect(args).toContain("/host/gpg:/home/claude/.gnupg:ro");

      vi.useFakeTimers();
    });

    it("passes through extraEnvPassthrough keys from envFallback when process.env is empty", async () => {
      vi.useRealTimers();
      const saved = process.env.CLAUDE_CODE_OAUTH_TOKEN;
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN;

      const withEnvRunner = new PodmanRunner({
        ...config,
        extraEnvPassthrough: ["CLAUDE_CODE_OAUTH_TOKEN", "GH_TOKEN"],
        envFallback: {
          CLAUDE_CODE_OAUTH_TOKEN: "oat-from-config",
          GH_TOKEN: "ghp-from-config",
        },
      });

      const mockKillProc = createMockProcess();
      const mockRmProc = createMockProcess();
      const mockRunProc = createMockProcess();
      mockSpawn
        .mockReturnValueOnce(mockKillProc)
        .mockReturnValueOnce(mockRmProc)
        .mockReturnValueOnce(mockRunProc);

      const promise = withEnvRunner.startDetached({
        sessionKey: "envfb",
        prompt: "p",
        hostClaudeDir: "/path/.claude",
        workspaceDir: "/path/workspace",
      });
      mockKillProc.emit("close", 0);
      await new Promise((r) => setImmediate(r));
      mockRmProc.emit("close", 0);
      await new Promise((r) => setImmediate(r));
      (mockRunProc.stdout as EventEmitter).emit("data", Buffer.from("cid\n"));
      mockRunProc.emit("close", 0);
      await promise;

      const args = mockSpawn.mock.calls[2][1] as string[];
      expect(args).toContain("CLAUDE_CODE_OAUTH_TOKEN=oat-from-config");
      expect(args).toContain("GH_TOKEN=ghp-from-config");

      if (saved !== undefined) process.env.CLAUDE_CODE_OAUTH_TOKEN = saved;
      vi.useFakeTimers();
    });

    it("process.env wins over envFallback when both present", async () => {
      vi.useRealTimers();
      process.env.GH_TOKEN = "ghp-from-env";

      const withEnvRunner = new PodmanRunner({
        ...config,
        extraEnvPassthrough: ["GH_TOKEN"],
        envFallback: { GH_TOKEN: "ghp-from-config" },
      });

      const mockKillProc = createMockProcess();
      const mockRmProc = createMockProcess();
      const mockRunProc = createMockProcess();
      mockSpawn
        .mockReturnValueOnce(mockKillProc)
        .mockReturnValueOnce(mockRmProc)
        .mockReturnValueOnce(mockRunProc);

      const promise = withEnvRunner.startDetached({
        sessionKey: "envwin",
        prompt: "p",
        hostClaudeDir: "/path/.claude",
        workspaceDir: "/path/workspace",
      });
      mockKillProc.emit("close", 0);
      await new Promise((r) => setImmediate(r));
      mockRmProc.emit("close", 0);
      await new Promise((r) => setImmediate(r));
      (mockRunProc.stdout as EventEmitter).emit("data", Buffer.from("cid\n"));
      mockRunProc.emit("close", 0);
      await promise;

      const args = mockSpawn.mock.calls[2][1] as string[];
      expect(args).toContain("GH_TOKEN=ghp-from-env");
      expect(args).not.toContain("GH_TOKEN=ghp-from-config");

      delete process.env.GH_TOKEN;
      vi.useFakeTimers();
    });
  });

  describe("translateHostPath", () => {
    it("returns the path unchanged when translations is undefined", () => {
      expect(translateHostPath("/root/.claude", undefined)).toBe("/root/.claude");
    });

    it("returns the path unchanged when no prefix matches", () => {
      expect(translateHostPath("/var/lib/foo", { "/root": "/host" })).toBe("/var/lib/foo");
    });

    it("rewrites an exact prefix match", () => {
      expect(translateHostPath("/root/.claude", { "/root/.claude": "/host/claude" })).toBe(
        "/host/claude"
      );
    });

    it("rewrites a prefix with a suffix", () => {
      expect(
        translateHostPath("/root/.openclaw/workspace/proj", {
          "/root/.openclaw": "/host/bot/data",
        })
      ).toBe("/host/bot/data/workspace/proj");
    });

    it("prefers the longest matching prefix", () => {
      const tr = {
        "/root": "/host/generic",
        "/root/.claude": "/host/specific",
      };
      expect(translateHostPath("/root/.claude/creds", tr)).toBe("/host/specific/creds");
      expect(translateHostPath("/root/.other", tr)).toBe("/host/generic/.other");
    });

    it("does not rewrite a path that only shares a partial non-boundary prefix", () => {
      expect(translateHostPath("/rootless", { "/root": "/host" })).toBe("/rootless");
    });
  });

  describe("getContainerStatus", () => {
    it("returns status for running container", async () => {
      const mockProc = createMockProcess();
      mockSpawn.mockReturnValue(mockProc);

      const promise = runner.getContainerStatus("test-container");

      const inspectOutput = JSON.stringify([
        {
          State: {
            Running: true,
            ExitCode: 0,
            StartedAt: "2024-01-15T10:00:00.000Z",
            FinishedAt: "0001-01-01T00:00:00Z",
          },
        },
      ]);
      (mockProc.stdout as EventEmitter).emit("data", Buffer.from(inspectOutput));
      mockProc.emit("close", 0);

      const result = await promise;

      expect(result).toEqual({
        running: true,
        exitCode: 0,
        startedAt: "2024-01-15T10:00:00.000Z",
        finishedAt: "0001-01-01T00:00:00Z",
      });
    });

    it("returns status for stopped container", async () => {
      const mockProc = createMockProcess();
      mockSpawn.mockReturnValue(mockProc);

      const promise = runner.getContainerStatus("test-container");

      const inspectOutput = JSON.stringify([
        {
          State: {
            Running: false,
            ExitCode: 1,
            StartedAt: "2024-01-15T10:00:00.000Z",
            FinishedAt: "2024-01-15T10:05:00.000Z",
          },
        },
      ]);
      (mockProc.stdout as EventEmitter).emit("data", Buffer.from(inspectOutput));
      mockProc.emit("close", 0);

      const result = await promise;

      expect(result).toEqual({
        running: false,
        exitCode: 1,
        startedAt: "2024-01-15T10:00:00.000Z",
        finishedAt: "2024-01-15T10:05:00.000Z",
      });
    });

    it("returns null when container not found", async () => {
      const mockProc = createMockProcess();
      mockSpawn.mockReturnValue(mockProc);

      const promise = runner.getContainerStatus("nonexistent");

      mockProc.emit("close", 1);

      const result = await promise;
      expect(result).toBeNull();
    });

    it("returns null on spawn error", async () => {
      const mockProc = createMockProcess();
      mockSpawn.mockReturnValue(mockProc);

      const promise = runner.getContainerStatus("test");

      mockProc.emit("error", new Error("podman not found"));

      const result = await promise;
      expect(result).toBeNull();
    });

    it("returns null on invalid JSON", async () => {
      const mockProc = createMockProcess();
      mockSpawn.mockReturnValue(mockProc);

      const promise = runner.getContainerStatus("test");

      (mockProc.stdout as EventEmitter).emit("data", Buffer.from("not json"));
      mockProc.emit("close", 0);

      const result = await promise;
      expect(result).toBeNull();
    });

    it("returns null when State is missing", async () => {
      const mockProc = createMockProcess();
      mockSpawn.mockReturnValue(mockProc);

      const promise = runner.getContainerStatus("test");

      (mockProc.stdout as EventEmitter).emit("data", Buffer.from(JSON.stringify([{}])));
      mockProc.emit("close", 0);

      const result = await promise;
      expect(result).toBeNull();
    });
  });

  describe("getContainerLogs", () => {
    it("returns logs from container", async () => {
      const mockProc = createMockProcess();
      mockSpawn.mockReturnValue(mockProc);

      const promise = runner.getContainerLogs("test-container");

      (mockProc.stdout as EventEmitter).emit("data", Buffer.from("line1\n"));
      (mockProc.stdout as EventEmitter).emit("data", Buffer.from("line2\n"));
      mockProc.emit("close", 0);

      const result = await promise;

      expect(result).toBe("line1\nline2\n");
      expect(mockSpawn).toHaveBeenCalledWith("podman", ["logs", "test-container"], {
        stdio: ["ignore", "pipe", "pipe"],
      });
    });

    it("supports since option", async () => {
      const mockProc = createMockProcess();
      mockSpawn.mockReturnValue(mockProc);

      const promise = runner.getContainerLogs("test-container", { since: "10s" });

      (mockProc.stdout as EventEmitter).emit("data", Buffer.from("recent logs"));
      mockProc.emit("close", 0);

      await promise;

      expect(mockSpawn).toHaveBeenCalledWith(
        "podman",
        ["logs", "--since", "10s", "test-container"],
        { stdio: ["ignore", "pipe", "pipe"] }
      );
    });

    it("supports tail option", async () => {
      const mockProc = createMockProcess();
      mockSpawn.mockReturnValue(mockProc);

      const promise = runner.getContainerLogs("test-container", { tail: 100 });

      (mockProc.stdout as EventEmitter).emit("data", Buffer.from("last 100 lines"));
      mockProc.emit("close", 0);

      await promise;

      expect(mockSpawn).toHaveBeenCalledWith(
        "podman",
        ["logs", "--tail", "100", "test-container"],
        { stdio: ["ignore", "pipe", "pipe"] }
      );
    });

    it("combines stdout and stderr", async () => {
      const mockProc = createMockProcess();
      mockSpawn.mockReturnValue(mockProc);

      const promise = runner.getContainerLogs("test-container");

      (mockProc.stdout as EventEmitter).emit("data", Buffer.from("stdout\n"));
      (mockProc.stderr as EventEmitter).emit("data", Buffer.from("stderr\n"));
      mockProc.emit("close", 0);

      const result = await promise;

      expect(result).toBe("stdout\nstderr\n");
    });

    it("returns null on error", async () => {
      const mockProc = createMockProcess();
      mockSpawn.mockReturnValue(mockProc);

      const promise = runner.getContainerLogs("test-container");

      mockProc.emit("error", new Error("container not found"));

      const result = await promise;
      expect(result).toBeNull();
    });

    it("returns null on non-zero exit", async () => {
      const mockProc = createMockProcess();
      mockSpawn.mockReturnValue(mockProc);

      const promise = runner.getContainerLogs("test-container");

      mockProc.emit("close", 1);

      const result = await promise;
      expect(result).toBeNull();
    });
  });

  describe("listContainersByPrefix", () => {
    it("returns list of containers matching prefix", async () => {
      const mockProc = createMockProcess();
      mockSpawn.mockReturnValue(mockProc);

      const promise = runner.listContainersByPrefix("claude-");

      // Podman outputs one JSON object per line, not a JSON array
      const line1 = JSON.stringify({
        Names: ["claude-session1"],
        State: "running",
        CreatedAt: "2024-01-15T10:00:00.000Z",
      });
      const line2 = JSON.stringify({
        Names: ["claude-session2"],
        State: "exited",
        CreatedAt: "2024-01-15T09:00:00.000Z",
      });
      (mockProc.stdout as EventEmitter).emit("data", Buffer.from(`${line1}\n${line2}\n`));
      mockProc.emit("close", 0);

      const result = await promise;

      expect(result).toHaveLength(2);
      expect(result[0]).toEqual({
        name: "claude-session1",
        running: true,
        createdAt: "2024-01-15T10:00:00.000Z",
      });
      expect(result[1]).toEqual({
        name: "claude-session2",
        running: false,
        createdAt: "2024-01-15T09:00:00.000Z",
      });
    });

    it("returns empty array when no containers match", async () => {
      const mockProc = createMockProcess();
      mockSpawn.mockReturnValue(mockProc);

      const promise = runner.listContainersByPrefix("nonexistent-");

      (mockProc.stdout as EventEmitter).emit("data", Buffer.from("[]"));
      mockProc.emit("close", 0);

      const result = await promise;
      expect(result).toEqual([]);
    });

    it("returns empty array on error", async () => {
      const mockProc = createMockProcess();
      mockSpawn.mockReturnValue(mockProc);

      const promise = runner.listContainersByPrefix("claude-");

      mockProc.emit("error", new Error("podman error"));

      const result = await promise;
      expect(result).toEqual([]);
    });

    it("returns empty array on non-zero exit", async () => {
      const mockProc = createMockProcess();
      mockSpawn.mockReturnValue(mockProc);

      const promise = runner.listContainersByPrefix("claude-");

      mockProc.emit("close", 1);

      const result = await promise;
      expect(result).toEqual([]);
    });

    it("returns empty array on invalid JSON", async () => {
      const mockProc = createMockProcess();
      mockSpawn.mockReturnValue(mockProc);

      const promise = runner.listContainersByPrefix("claude-");

      (mockProc.stdout as EventEmitter).emit("data", Buffer.from("not json"));
      mockProc.emit("close", 0);

      const result = await promise;
      expect(result).toEqual([]);
    });

    it("skips containers with invalid data", async () => {
      const mockProc = createMockProcess();
      mockSpawn.mockReturnValue(mockProc);

      const promise = runner.listContainersByPrefix("claude-");

      // Podman outputs one JSON object per line
      const validLine = JSON.stringify({
        Names: ["claude-valid"],
        State: "running",
        CreatedAt: "2024-01-15T10:00:00.000Z",
      });
      const emptyNamesLine = JSON.stringify({
        Names: [],
        State: "running",
        CreatedAt: "2024-01-15T10:00:00.000Z",
      });
      const missingNamesLine = JSON.stringify({
        State: "running",
        CreatedAt: "2024-01-15T10:00:00.000Z",
      });
      (mockProc.stdout as EventEmitter).emit(
        "data",
        Buffer.from(`${validLine}\n${emptyNamesLine}\n${missingNamesLine}\n`)
      );
      mockProc.emit("close", 0);

      const result = await promise;

      expect(result).toHaveLength(1);
      expect(result[0].name).toBe("claude-valid");
    });
  });

  describe("containerNameFromSessionKey", () => {
    it("generates container name from session key", () => {
      expect(runner.containerNameFromSessionKey("my-session")).toBe("claude-my-session");
    });

    it("sanitizes special characters", () => {
      expect(runner.containerNameFromSessionKey("user@example.com")).toBe(
        "claude-user-example-com"
      );
      expect(runner.containerNameFromSessionKey("session_123")).toBe("claude-session-123");
      expect(runner.containerNameFromSessionKey("a.b.c")).toBe("claude-a-b-c");
    });

    it("preserves hyphens and alphanumeric", () => {
      expect(runner.containerNameFromSessionKey("test-123-abc")).toBe("claude-test-123-abc");
    });
  });

  describe("sessionKeyFromContainerName", () => {
    it("extracts session key from container name", () => {
      expect(runner.sessionKeyFromContainerName("claude-my-session")).toBe("my-session");
      expect(runner.sessionKeyFromContainerName("claude-test-123")).toBe("test-123");
    });

    it("returns null for non-claude containers", () => {
      expect(runner.sessionKeyFromContainerName("other-container")).toBeNull();
      expect(runner.sessionKeyFromContainerName("notclaude-session")).toBeNull();
    });

    it("returns empty string for claude- prefix only", () => {
      expect(runner.sessionKeyFromContainerName("claude-")).toBe("");
    });
  });
});
