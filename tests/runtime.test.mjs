import assert from "node:assert/strict";
import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  RuntimeManager,
  setRuntimeChooser,
  reachable,
  runtimeMode,
  spawnServe,
  withRuntime,
} from "../src/runtime.ts";

const up = { runtime: { reachable: true, state: "ready" } };
const down = { runtime: { reachable: false, state: "not_running" } };

function harness(
  mode,
  { statuses = [], openFails = false, serveFails = false } = {},
) {
  const log = [];
  const queue = [...statuses];
  const manager = new RuntimeManager({
    env: {},
    mode,
    pollMs: 1,
    settleMs: 20,
    cacheMs: 1000,
    status: async () => {
      log.push("status");
      return queue.length > 1 ? queue.shift() : queue[0];
    },
    open: async () => {
      log.push("open");
      if (openFails) throw new Error("open failed");
      queue.splice(0, queue.length, up);
      return {};
    },
    serve: () => {
      log.push("serve");
      return {
        ready: serveFails
          ? Promise.reject(new Error("no"))
          : Promise.resolve().then(() => queue.splice(0, queue.length, up)),
        stop: () => log.push("stop"),
      };
    },
  });
  return { manager, log };
}

test("PI_ORCA_RUNTIME defaults to ask and rejects unknown values", () => {
  assert.equal(runtimeMode({}), "ask");
  assert.equal(runtimeMode({ PI_ORCA_RUNTIME: "auto" }), "auto");
  assert.throws(() => runtimeMode({ PI_ORCA_RUNTIME: "yes" }));
});

test("reachable requires a ready runtime", () => {
  assert.equal(reachable(up), true);
  assert.equal(reachable(down), false);
  assert.equal(reachable({ runtime: { reachable: true } }), false);
  assert.equal(reachable(null), false);
});

test("a running Orca is never opened", async () => {
  const { manager, log } = harness("open", { statuses: [up] });
  await manager.ensure();
  assert.deepEqual(log, ["status"]);
});

test("never mode fails without launching anything", async () => {
  const { manager, log } = harness("never", { statuses: [down] });
  await assert.rejects(manager.ensure(), /not running/);
  assert.deepEqual(log, ["status"]);
});

test("open mode launches the app once for concurrent callers", async () => {
  const { manager, log } = harness("open", { statuses: [down] });
  await Promise.all([manager.ensure(), manager.ensure(), manager.ensure()]);
  assert.equal(log.filter((x) => x === "open").length, 1);
  assert.equal(log.includes("serve"), false);
});

test("open mode does not fall back to headless", async () => {
  const { manager, log } = harness("open", {
    statuses: [down],
    openFails: true,
  });
  await assert.rejects(manager.ensure(), /did not become reachable/);
  assert.equal(log.includes("serve"), false);
});

test("auto mode falls back to headless when open fails", async () => {
  const { manager, log } = harness("auto", {
    statuses: [down],
    openFails: true,
  });
  await manager.ensure();
  assert.ok(log.indexOf("open") < log.indexOf("serve"));
});

test("headless mode never opens the app and stops a failed server", async () => {
  const { manager, log } = harness("headless", {
    statuses: [down],
    serveFails: true,
  });
  await assert.rejects(manager.ensure(), /headless startup failed/);
  assert.equal(log.includes("open"), false);
  assert.ok(log.includes("stop"));
});

test("a recent success is cached and stop() clears it", async () => {
  const { manager, log } = harness("open", { statuses: [up] });
  await manager.ensure();
  await manager.ensure();
  assert.equal(log.length, 1);
  manager.stop();
  await manager.ensure();
  assert.equal(log.length, 2);
});

test("withRuntime runs the command only after Orca is ready", async () => {
  const { manager } = harness("never", { statuses: [down] });
  let ran = false;
  const run = withRuntime(async () => (ran = true), manager);
  await assert.rejects(run(["x"]));
  assert.equal(ran, false);
});

test("spawnServe resolves on the readiness event and stops the child", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-orca-serve-"));
  const fake = join(dir, "fake-orca");
  await writeFile(
    fake,
    `#!/bin/sh\necho "noise"\necho '{"type":"orca_server_ready","schemaVersion":1}'\nexec sleep 30\n`,
  );
  await chmod(fake, 0o755);
  const handle = spawnServe(
    { ORCA_CLI_COMMAND: fake, PATH: process.env.PATH },
    5000,
  );
  await handle.ready;
  handle.stop();
});

test("spawnServe rejects when the child exits before readiness", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-orca-serve-"));
  const fake = join(dir, "fake-orca");
  await writeFile(fake, "#!/bin/sh\nexit 3\n");
  await chmod(fake, 0o755);
  const handle = spawnServe({ ORCA_CLI_COMMAND: fake }, 5000);
  await assert.rejects(handle.ready, /exited before/);
});

test("ask mode detects first and starts nothing without a choice", async () => {
  setRuntimeChooser(undefined);
  const { manager, log } = harness("ask", { statuses: [down] });
  await assert.rejects(manager.ensure(), /nothing was started/);
  assert.deepEqual(log, ["status"]);
});

test("ask mode honors cancel, open and headless", async () => {
  for (const [pick, expect, absent] of [
    ["cancel", null, ["open", "serve"]],
    ["open", "open", ["serve"]],
    ["headless", "serve", ["open"]],
  ]) {
    setRuntimeChooser(async () => pick);
    const { manager, log } = harness("ask", { statuses: [down] });
    if (expect) await manager.ensure();
    else await assert.rejects(manager.ensure(), /nothing was started/);
    if (expect) assert.ok(log.includes(expect));
    for (const x of absent) assert.equal(log.includes(x), false);
  }
  setRuntimeChooser(undefined);
});

test("ask mode does not prompt when Orca is already running", async () => {
  let asked = false;
  setRuntimeChooser(async () => ((asked = true), "open"));
  const { manager } = harness("ask", { statuses: [up] });
  await manager.ensure();
  assert.equal(asked, false);
  setRuntimeChooser(undefined);
});
