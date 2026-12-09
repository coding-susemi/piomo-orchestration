#!/usr/bin/env node
import { spawn } from "node:child_process";
import { mkdir, writeFile, readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { PatchError } from "./patch.mjs";

const config = JSON.parse(await readFile(new URL("./qualification.json", import.meta.url), "utf8"));
const digest = (value) => createHash("sha256").update(value).digest("hex");

export async function runProof(label, args) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(label) || args.length === 0) {
    throw new PatchError("argument", "Proof label and Node arguments are required");
  }
  const scratch = join(config.paths.E, "tmp", label);
  await mkdir(scratch, { recursive: true });
  const ownershipDir = join(scratch, "owners");
  await mkdir(ownershipDir);
  const nonce = randomUUID();
  const sourceFiles = [];
  for (const directory of [config.paths.Q, join(config.paths.Q, "test")]) {
    for (const name of await readdir(directory)) {
      if (!name.endsWith(".mjs")) continue;
      const path = join(directory, name);
      sourceFiles.push({ path, sha256: digest(await readFile(path)) });
    }
  }
  const environment = {};
  for (const name of ["PATH", "Path", "SystemRoot", "WINDIR", "COMSPEC", "PATHEXT"]) {
    if (process.env[name] !== undefined) environment[name] = process.env[name];
  }
  Object.assign(environment, {
    TMPDIR: scratch, TMP: scratch, TEMP: scratch,
    HOME: scratch, USERPROFILE: scratch, APPDATA: join(scratch, "appdata"),
    LOCALAPPDATA: join(scratch, "localappdata"),
    NODE_COMPILE_CACHE: join(scratch, "node-compile-cache"),
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: join(scratch, "bun-transpiler"),
    SENPI_CODING_AGENT_DIR: join(scratch, "agent"),
    SENPI_CODING_AGENT_SESSION_DIR: join(scratch, "sessions"),
    G1_OWNERSHIP_DIR: ownershipDir, G1_OWNERSHIP_NONCE: nonce, G1_PROOF_LABEL: label,
    NODE_OPTIONS: `--import=${new URL("./test/support.mjs", import.meta.url).href}`,
    GIT_MASTER: "1", GIT_OPTIONAL_LOCKS: "0", GIT_PAGER: "cat",
  });
  const startedAt = new Date().toISOString();
  const child = spawn(process.execPath, args, {
    cwd: config.paths.Q, env: environment, shell: false,
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  const stdout = [];
  const stderr = [];
  child.stdout.on("data", (data) => stdout.push(data));
  child.stderr.on("data", (data) => stderr.push(data));
  let timedOut = false;
  let treeTermination;
  const deadline = setTimeout(() => {
    timedOut = true;
    if (child.exitCode !== null || child.signalCode !== null) return;
    if (process.platform === "win32") {
      treeTermination = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"],
        { shell: false, windowsHide: true, stdio: "ignore" });
    } else child.kill("SIGKILL");
  }, 120000);
  const outcome = await new Promise((accept, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => accept({ code, signal }));
  }).finally(() => clearTimeout(deadline));
  const output = Buffer.concat(stdout);
  const errors = Buffer.concat(stderr);
  const ownershipFiles = await readdir(ownershipDir);
  const births = await Promise.all(ownershipFiles.filter((name) => name.endsWith(".birth.json"))
    .map(async (name) => JSON.parse(await readFile(join(ownershipDir, name), "utf8"))));
  const exits = await Promise.all(ownershipFiles.filter((name) => name.endsWith(".exit.json"))
    .map(async (name) => JSON.parse(await readFile(join(ownershipDir, name), "utf8"))));
  const stdoutPath = join(config.paths.E, `${label}.stdout.log`);
  const stderrPath = join(config.paths.E, `${label}.stderr.log`);
  const status = {
    schema: "f3-proof-command/1", label,
    command: [process.execPath, ...args], cwd: config.paths.Q,
    sourceFiles,
    startedAt, finishedAt: new Date().toISOString(),
    owner: { runnerPid: process.pid, runnerTimeOriginMs: performance.timeOrigin, childPid: child.pid, spawnNonce: nonce },
    exitCode: outcome.code, signal: outcome.signal, timedOut,
    treeTerminationPid: treeTermination?.pid ?? null,
    childClosed: true, childExitObserved: child.exitCode !== null || child.signalCode !== null,
    processBirths: births, processExits: exits,
    ownedProcessesSettled: births.length > 0 && births.every((birth) =>
      exits.some((exit) => exit.pid === birth.pid && exit.birthTimeOriginMs === birth.birthTimeOriginMs &&
        exit.ownerNonce === nonce)),
    stdout: { path: stdoutPath, sha256: digest(output), bytes: output.length },
    stderr: { path: stderrPath, sha256: digest(errors), bytes: errors.length },
    environmentPolicy: "OS executable paths only plus owned temporary/home/session/cache paths; no inherited credentials",
    externalProviderApiCallsAuthorized: 0,
  };
  await writeFile(stdoutPath, output, { flag: "wx" });
  await writeFile(stderrPath, errors, { flag: "wx" });
  await writeFile(join(config.paths.E, `${label}.status.json`), JSON.stringify(status, null, 2) + "\n", { flag: "wx" });
  process.stdout.write(output);
  process.stderr.write(errors);
  console.log(`PROOF_STATUS ${JSON.stringify({ label, exitCode: status.exitCode, timedOut,
    ownedProcessesSettled: status.ownedProcessesSettled, sourceFiles: sourceFiles.length,
    receipt: join(config.paths.E, `${label}.status.json`) })}`);
  process.exitCode = timedOut ? 124 : !status.ownedProcessesSettled ? 125 : outcome.code ?? 1;
  return status;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [label, ...args] = process.argv.slice(2);
  if (label === "--help") {
    console.log("Usage: node proof-runner.mjs <unique-label> <node-arguments...>; 120-second owned subprocess capture");
  } else {
    runProof(label, args).catch((error) => {
      console.error(error);
      process.exitCode = 2;
    });
  }
}
