// Run the frontend phases identically in a native checkout and in Docker.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const client = fileURLToPath(new URL("../../apps/client/", import.meta.url));
const installReceipt = join(client, "node_modules/.check-frontend-install");
const jest = join(client, "node_modules/jest/bin/jest.js");
const lcov = join(client, "coverage/lcov.info");
const lock = join(client, ".check-frontend-lock");
const defaultTimeouts = {
  "install (offline)": 60,
  "install (network)": 120,
  static: 90,
  targeted: 120,
  test: 180,
  coverage: 240,
  "coverage report": 15,
};
let activePhase;

function command(executable, args, signal, watchStderr) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd: client,
      detached: true,
      stdio: ["ignore", "inherit", watchStderr ? "pipe" : "inherit"],
    });
    if (watchStderr) {
      child.stderr.pipe(process.stderr, { end: false });
      createInterface({ input: child.stderr }).on("line", watchStderr);
    }

    function killProcessGroup() {
      // npm and Jest can spawn subprocesses. Wait for close before reusing files.
      if (child.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch (error) {
          if (error.code !== "ESRCH") reject(error);
        }
      }
    }

    signal.addEventListener("abort", killProcessGroup, { once: true });
    child.once("error", reject);
    child.once("close", (code, childSignal) => {
      signal.removeEventListener("abort", killProcessGroup);
      if (signal.aborted) reject(signal.reason);
      else resolve({ code, childSignal });
    });
  });
}

function requireSuccess(result, description) {
  if (result.code !== 0) {
    throw new Error(description + " exited with " + (result.childSignal ?? result.code));
  }
}

async function phase(name, operation, timeoutOverride) {
  const seconds = timeoutOverride ?? defaultTimeouts[name];
  const started = performance.now();
  const controller = new AbortController();
  activePhase = controller;
  const deadline = setTimeout(() => {
    controller.abort(Object.assign(new Error("timed out after " + seconds + "s"), { exitCode: 124 }));
  }, seconds * 1000);
  const elapsed = () => ((performance.now() - started) / 1000).toFixed(2) + "s";

  console.log("[frontend] " + name + ": start (limit " + seconds + "s)");
  try {
    const result = await operation(controller.signal);
    console.log("[frontend] " + name + ": " + (result ?? "ok") + " (" + elapsed() + ")");
    return result;
  } catch (error) {
    throw new Error(name + " failed after " + elapsed() + ": " + error.message, { cause: error });
  } finally {
    clearTimeout(deadline);
    activePhase = undefined;
  }
}

function installFingerprint() {
  const hash = createHash("sha256");
  hash.update(JSON.stringify([1, process.version, process.platform, process.arch]));
  for (const file of ["package.json", "package-lock.json", ".npmrc", "node_modules/.package-lock.json"]) {
    const path = join(client, file);
    hash.update(file + "\0");
    if (existsSync(path)) hash.update(readFileSync(path));
    hash.update("\0");
  }
  return hash.digest("hex") + "\n";
}

function recordInstall() {
  if (!existsSync(jest)) throw new Error("npm ci did not produce the Jest executable");
  writeFileSync(installReceipt, installFingerprint());
}

async function install({ offlineOnly, timeoutOverride }) {
  if (existsSync(installReceipt) && existsSync(jest) &&
      readFileSync(installReceipt, "utf8") === installFingerprint()) {
    console.log("[frontend] install: reusing verified lockfile install");
    return;
  }

  rmSync(installReceipt, { force: true });
  const npmArgs = [
    "ci", "--include=dev", "--ignore-scripts", "--no-audit", "--no-fund",
    "--no-update-notifier", "--color=false",
  ];
  const offlineResult = await phase("install (offline)", async (signal) => {
    let cacheMiss = false;
    const result = await command("npm", [...npmArgs, "--offline"], signal, (line) => {
      if (/^npm (?:error|ERR!) code ENOTCACHED\s*$/.test(line)) cacheMiss = true;
    });
    if (result.code !== 0 && cacheMiss) {
      if (offlineOnly) throw new Error("npm cache miss (ENOTCACHED) with --offline-only");
      return "npm cache miss (ENOTCACHED)";
    }

    requireSuccess(result, "npm ci --offline");
    recordInstall();
  }, timeoutOverride);

  if (offlineResult) {
    console.log("[frontend] install: attempting one network npm ci");
    await phase("install (network)", async (signal) => {
      const result = await command(
        "npm", [...npmArgs, "--offline=false", "--prefer-offline", "--fetch-retries=0"], signal,
      );
      requireSuccess(result, "network npm ci");
      recordInstall();
    }, timeoutOverride);
  }
}

function* javascriptFiles(directory) {
  for (const entry of readdirSync(join(client, directory), { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) yield* javascriptFiles(path);
    else if (entry.isFile() && entry.name.endsWith(".js")) yield path;
  }
}

async function checkStatic(signal) {
  let files = 0;
  for (const path of javascriptFiles("static")) {
    requireSuccess(await command(process.execPath, ["--check", path], signal), path);
    files++;
  }
  for (const script of ["scripts/check-i18n.mjs", "scripts/check-dom-interactions.mjs"]) {
    requireSuccess(await command(process.execPath, [script], signal), script);
  }
  return files + " JavaScript files checked, i18n and DOM interactions ok";
}

async function runJest(name, paths, signal) {
  const args = [
    "--experimental-vm-modules",
    jest,
    "--ci",
    "--runInBand",
    "--testPathIgnorePatterns=.*-contracts\\.test\\.js$",
    name === "coverage" ? "--coverage" : "--coverage=false",
  ];
  if (name === "targeted") args.push("--runTestsByPath", "--", ...paths);
  if (name === "coverage") rmSync(lcov, { force: true });
  requireSuccess(await command(process.execPath, args, signal), "Jest");
}

function checkCoverageReport() {
  if (!existsSync(lcov)) throw new Error("Jest did not generate coverage/lcov.info");
  const report = readFileSync(lcov, "utf8");
  const files = report.match(/^SF:.+$/gm)?.length ?? 0;
  const records = report.match(/^end_of_record$/gm)?.length ?? 0;
  if (!files || records !== files || !/^DA:\d+,\d+/m.test(report)) {
    throw new Error("coverage/lcov.info does not contain complete line coverage records");
  }
  return files + " source records in apps/client/coverage/lcov.info";
}

function parseArguments(argv) {
  const offlineOnly = argv[0] === "--offline-only";
  const [selection = "default", ...paths] = offlineOnly ? argv.slice(1) : argv;
  if (!["default", "install", "static", "targeted", "test", "coverage"].includes(selection) ||
      (selection === "targeted" ? !paths.length : paths.length)) {
    throw new Error("invalid command or test paths. See bin/check-frontend --help.");
  }

  const override = process.env.CRAFTCONTROL_FRONTEND_TIMEOUT_SECONDS;
  const timeoutOverride = override ? Number(override) : undefined;
  if (override && (!/^[1-9]\d*$/.test(override) || timeoutOverride > 2147483)) {
    throw new Error("CRAFTCONTROL_FRONTEND_TIMEOUT_SECONDS must be a positive integer in seconds");
  }
  return { selection, paths, offlineOnly, timeoutOverride };
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  const { selection, paths, timeoutOverride } = options;
  try {
    mkdirSync(lock);
  } catch (error) {
    if (error.code === "EEXIST") throw new Error("another check owns apps/client/.check-frontend-lock");
    throw error;
  }

  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => activePhase?.abort(new Error("interrupted by " + signal)));
  }

  try {
    if (selection !== "static") await install(options);
    if (selection === "default" || selection === "static") {
      await phase("static", checkStatic, timeoutOverride);
    }
    const testPhase = selection === "default" ? "coverage" : selection;
    if (["targeted", "test", "coverage"].includes(testPhase)) {
      await phase(testPhase, (signal) => runJest(testPhase, paths, signal), timeoutOverride);
    }
    if (testPhase === "coverage") {
      await phase("coverage report", checkCoverageReport, timeoutOverride);
    }
    console.log(selection === "default" ? "frontend gate: ok" : "frontend " + selection + ": ok");
  } finally {
    rmdirSync(lock);
  }
}

main().catch((error) => {
  console.error("[frontend] " + error.message);
  process.exitCode = error.cause?.exitCode ?? 1;
});
