import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { commandText, executable, runJson } from "./orca.ts";
import type { Runner } from "./orca.ts";
import { localEnvironment } from "./launch-process.ts";

// ask (default): detect, then let the user choose open or headless.
// never: report that Orca is down. open: launch the desktop app.
// headless: own a window-less `orca serve`. auto: open, then fall back to headless.
export type RuntimeMode = "ask" | "never" | "open" | "headless" | "auto";
const modes: RuntimeMode[] = ["ask", "never", "open", "headless", "auto"];

// What the user picked when Orca was found not running.
export type RuntimeChoice = "open" | "headless" | "cancel";
export type Chooser = (signal?: AbortSignal) => Promise<RuntimeChoice>;

let chooser: Chooser | undefined;
// Tools install the current session's prompt before they touch Orca.
export function setRuntimeChooser(next: Chooser | undefined): void {
  chooser = next;
}

export function runtimeMode(env: NodeJS.ProcessEnv = process.env): RuntimeMode {
  const value = env.PI_ORCA_RUNTIME;
  if (value === undefined || value === "") return "ask";
  if (!modes.includes(value as RuntimeMode))
    throw new Error(
      "PI_ORCA_RUNTIME must be ask, never, open, headless or auto.",
    );
  return value as RuntimeMode;
}

export interface ServeHandle {
  // Resolves once the server announced readiness; rejects if it exits first.
  ready: Promise<void>;
  stop(): void;
}

export interface RuntimeOptions {
  env?: NodeJS.ProcessEnv;
  mode?: RuntimeMode;
  status?: Runner;
  open?: Runner;
  serve?: (signal?: AbortSignal) => ServeHandle;
  pollMs?: number;
  settleMs?: number;
  cacheMs?: number;
  now?: () => number;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function reachable(status: unknown): boolean {
  return (
    record(status) &&
    record(status.runtime) &&
    status.runtime.reachable === true &&
    status.runtime.state === "ready"
  );
}

export function spawnServe(
  env: NodeJS.ProcessEnv,
  timeoutMs = 60_000,
): ServeHandle {
  // Loopback only and no pairing offer: this server exists for local CLI use.
  const child: ChildProcess = spawn(
    executable(env),
    ["serve", "--json", "--no-pairing", "--bind", "127.0.0.1"],
    {
      shell: false,
      stdio: ["ignore", "pipe", "ignore"],
      env: localEnvironment(env),
    },
  );
  let buffer = "";
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ready = new Promise<void>((resolve, reject) => {
    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill("SIGTERM");
      reject(new Error(message));
    };
    timer = setTimeout(
      () => fail("Headless Orca did not become ready in time."),
      timeoutMs,
    );
    child.on("error", () => fail("Could not start headless Orca."));
    child.on("exit", () => fail("Headless Orca exited before it was ready."));
    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled) return;
      buffer = (buffer + chunk.toString("utf8")).slice(-65_536);
      for (const line of buffer.split("\n")) {
        try {
          const event: unknown = JSON.parse(line);
          if (record(event) && event.type === "orca_server_ready") {
            settled = true;
            clearTimeout(timer);
            return resolve();
          }
        } catch {
          // Electron prints non-JSON diagnostics around the readiness event.
        }
      }
    });
  });
  ready.catch(() => undefined);
  // Keep draining output after readiness so the child never blocks on a full pipe.
  child.stdout?.resume();
  return {
    ready,
    stop() {
      if (child.exitCode === null && !child.killed) child.kill("SIGTERM");
    },
  };
}

export class RuntimeManager {
  private readonly env: NodeJS.ProcessEnv;
  readonly mode: RuntimeMode;
  private readonly status: Runner;
  private readonly open: Runner;
  private readonly serve: (signal?: AbortSignal) => ServeHandle;
  private readonly pollMs: number;
  private readonly settleMs: number;
  private readonly cacheMs: number;
  private readonly now: () => number;
  private pending?: Promise<void>;
  private okUntil = 0;
  private server?: ServeHandle;

  constructor(options: RuntimeOptions = {}) {
    this.env = options.env ?? process.env;
    this.mode = options.mode ?? runtimeMode(this.env);
    const binary = executable(this.env);
    const env = localEnvironment(this.env);
    this.status =
      options.status ??
      ((args, signal) =>
        runJson(binary, args, { signal, env, timeoutMs: 8000 }));
    this.open =
      options.open ??
      ((args, signal) =>
        runJson(binary, args, { signal, env, timeoutMs: 90_000 }));
    this.serve = options.serve ?? (() => spawnServe(this.env));
    this.pollMs = options.pollMs ?? 500;
    this.settleMs = options.settleMs ?? 30_000;
    this.cacheMs = options.cacheMs ?? 15_000;
    this.now = options.now ?? Date.now;
  }

  async probe(signal?: AbortSignal): Promise<boolean> {
    try {
      return reachable(await this.status(["status", "--json"], signal));
    } catch {
      return false;
    }
  }

  // Concurrent callers share one recovery attempt so Orca is launched once.
  ensure(signal?: AbortSignal): Promise<void> {
    if (this.now() < this.okUntil) return Promise.resolve();
    this.pending ??= this.recover(signal).finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  stop(): void {
    this.server?.stop();
    this.server = undefined;
    this.okUntil = 0;
  }

  private async settle(signal?: AbortSignal): Promise<boolean> {
    const deadline = this.now() + this.settleMs;
    for (;;) {
      if (await this.probe(signal)) return true;
      if (this.now() >= deadline || signal?.aborted) return false;
      await new Promise((r) => setTimeout(r, this.pollMs));
    }
  }

  private async recover(signal?: AbortSignal): Promise<void> {
    if (await this.probe(signal)) return this.markOk();
    const recovery = commandText(["open"], this.env);
    let mode: RuntimeMode = this.mode;
    let fallback = false;
    if (mode === "ask") {
      let pick: RuntimeChoice = "cancel";
      if (chooser)
        pick = await chooser(signal).catch((): RuntimeChoice => "cancel");
      if (pick === "cancel")
        throw new Error(
          `Orca is not running and nothing was started. Start it (${recovery}) or set PI_ORCA_RUNTIME to open, headless or auto.`,
        );
      mode = pick;
    } else fallback = mode === "auto";
    if (mode === "never")
      throw new Error(
        `Orca is not running. Start it (${recovery}) or set PI_ORCA_RUNTIME to ask, open, headless or auto.`,
      );
    if (mode === "open" || mode === "auto") {
      try {
        await this.open(["open", "--json"], signal);
        if (await this.settle(signal)) return this.markOk();
      } catch {
        // Fall through to headless in auto mode, otherwise report below.
      }
      if (!fallback)
        throw new Error(
          `Orca did not become reachable after ${recovery}. Open the app yourself and retry.`,
        );
    }
    try {
      this.server ??= this.serve(signal);
      await this.server.ready;
      if (await this.settle(signal)) return this.markOk();
    } catch {
      // Report one stable message; process details can include local paths.
    }
    this.stop();
    throw new Error(
      "Orca is not running and headless startup failed. Open the Orca app yourself and retry.",
    );
  }

  private markOk(): void {
    this.okUntil = this.now() + this.cacheMs;
  }
}

const shared = new Map<string, RuntimeManager>();

// One manager per executable so every client shares recovery and the headless child.
export function sharedRuntime(
  env: NodeJS.ProcessEnv = process.env,
): RuntimeManager {
  const key = `${executable(env)}\0${env.PI_ORCA_RUNTIME ?? ""}`;
  let manager = shared.get(key);
  if (!manager) {
    manager = new RuntimeManager({ env });
    shared.set(key, manager);
  }
  return manager;
}

export function stopSharedRuntimes(): void {
  for (const manager of shared.values()) manager.stop();
  shared.clear();
}

// Wrap a read runner so Orca is brought up (per PI_ORCA_RUNTIME) before it runs.
export function withRuntime(run: Runner, manager: RuntimeManager): Runner {
  return async (args, signal) => {
    await manager.ensure(signal);
    return run(args, signal);
  };
}

process.once("exit", stopSharedRuntimes);
