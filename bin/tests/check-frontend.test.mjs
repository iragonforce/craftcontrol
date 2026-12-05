// Exercise the shell entry point with an isolated project and synthetic npm/Jest.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync,
  readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";

const jestFixture = String.raw`
const fs = require("node:fs");
fs.appendFileSync(process.env.FIXTURE_LOG, "jest " + process.argv.slice(2).join(" ") + "\n");
if (process.env.FIXTURE_JEST === "fail") process.exit(2);
if (process.argv.includes("--coverage") && process.env.FIXTURE_JEST !== "no-report") {
  fs.mkdirSync("coverage", { recursive: true });
  fs.writeFileSync("coverage/lcov.info", process.env.FIXTURE_JEST === "bad-report"
    ? "SF:static/example.js\n"
    : "TN:\nSF:static/example.js\nDA:1,1\nend_of_record\n");
}
`;

const npmFixture = String.raw`#!/usr/bin/env node
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FIXTURE_LOG, "npm " + args.join(" ") + "\n");
if (process.env.FIXTURE_NPM === "timeout" || (
    process.env.FIXTURE_NPM === "network-timeout" && !args.includes("--offline"))) {
  spawn(process.execPath, ["-e", 'setTimeout(() => require("node:fs").writeFileSync(process.env.FIXTURE_CHILD, "alive"), 1500)']);
  setInterval(() => {}, 1000);
  return;
}
if (process.env.FIXTURE_NPM === "bad-lock") {
  console.error("npm error code EUSAGE");
  process.exit(46);
}
if (args.includes("--offline") && /^cache-miss|^network-/.test(process.env.FIXTURE_NPM ?? "")) {
  console.error("npm error code ENOTCACHED");
  process.exit(1);
}
if (process.env.FIXTURE_NPM === "network-fail") process.exit(47);
fs.mkdirSync("node_modules/jest/bin", { recursive: true });
fs.writeFileSync("node_modules/.package-lock.json", "{}\n");
fs.writeFileSync("node_modules/jest/bin/jest.js", ${JSON.stringify(jestFixture)});
`;

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "check-frontend-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "--quiet", root]);

  function write(path, data) {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, data);
    return file;
  }

  for (const path of ["bin/check-frontend", "bin/lib/check-frontend.mjs"]) {
    copyFileSync(new URL("../../" + path, import.meta.url), write(path, ""));
  }
  const wrapper = join(root, "bin/check-frontend");
  chmodSync(wrapper, 0o755);
  chmodSync(write("fake-bin/npm", npmFixture), 0o755);
  write("apps/client/package.json", "{}\n");
  write("apps/client/package-lock.json", "{}\n");
  write("apps/client/static/example.js", "const example = 1;\n");
  write("apps/client/scripts/check-i18n.mjs", "");
  write("apps/client/scripts/check-dom-interactions.mjs", "");
  const log = write("commands.log", "");
  const child = join(root, "descendant-marker");

  return {
    root, write, child,
    calls: () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean),
    run(args = [], env = {}) {
      const result = spawnSync(wrapper, args, {
        cwd: root,
        encoding: "utf8",
        timeout: 10000,
        env: {
          ...process.env, PATH: join(root, "fake-bin") + ":" + process.env.PATH,
          FIXTURE_LOG: log, FIXTURE_CHILD: child, ...env,
        },
      });
      assert.ifError(result.error);
      return { status: result.status, output: result.stdout + result.stderr };
    },
  };
}

function expectRun(result, status, pattern) {
  assert.equal(result.status, status, result.output);
  assert.match(result.output, pattern);
}

test("default runs the lockfile install once, static checks, serial Jest and LCOV validation", (t) => {
  const f = fixture(t);
  expectRun(f.run(), 0, /static: 1 JavaScript[\s\S]*coverage report: 1 source records[\s\S]*frontend gate: ok/);
  assert.match(f.calls()[0], /^npm ci --include=dev --ignore-scripts --no-audit --no-fund.* --offline$/);
  assert.match(f.calls()[1], /^jest .*--runInBand.* --coverage$/);
  assert.equal(f.calls().length, 2);
  expectRun(f.run(["targeted", "tests/one test.js"]), 0, /reusing verified lockfile install/);
  assert.match(f.calls()[2], /^jest .*--runInBand.* --coverage=false --runTestsByPath -- tests\/one test.js$/);
  f.write("apps/client/package-lock.json", '{ "changed": true }\n');
  expectRun(f.run(["install"]), 0, /install \(offline\): ok/);
  assert.equal(f.calls().filter((line) => line.startsWith("npm ")).length, 2);
});

test("falls back to one bounded network install only after ENOTCACHED", (t) => {
  const f = fixture(t);
  expectRun(f.run(["--offline-only", "install"], { FIXTURE_NPM: "cache-miss" }), 1, /ENOTCACHED.*--offline-only/);
  expectRun(f.run(["install"], { FIXTURE_NPM: "bad-lock" }), 1, /npm ci --offline exited with 46/);
  assert.equal(f.calls().length, 2);
  expectRun(f.run(["install"], { FIXTURE_NPM: "network-fail" }), 1, /network npm ci exited with 47/);
  assert.equal(f.calls().length, 4);
  expectRun(f.run(["install"], { FIXTURE_NPM: "cache-miss" }), 0, /network\): ok/);
  assert.equal(f.calls().length, 6);
  assert.match(f.calls()[5], /^npm ci .*--offline=false --prefer-offline --fetch-retries=0$/);
  expectRun(f.run(["install"]), 0, /reusing verified lockfile install/);
  assert.equal(f.calls().length, 6);
});

test("times out offline and network phases without retries or surviving subprocesses", async (t) => {
  const f = fixture(t);
  const timeout = { CRAFTCONTROL_FRONTEND_TIMEOUT_SECONDS: "1" };
  expectRun(f.run(["install"], { ...timeout, FIXTURE_NPM: "timeout" }), 124, /offline\) failed.*timed out/);
  assert.equal(f.calls().length, 1);
  await delay(650);
  assert.equal(existsSync(f.child), false);
  expectRun(f.run(["install"], { ...timeout, FIXTURE_NPM: "network-timeout" }), 124, /network\) failed.*timed out/);
  assert.equal(f.calls().length, 3);
  await delay(650);
  assert.equal(existsSync(f.child), false);
  expectRun(f.run(["install"]), 0, /install \(offline\): ok/);
});

test("resumes after static, Jest or coverage failures without reinstalling", (t) => {
  const f = fixture(t);
  f.write("apps/client/static/example.js", "const broken = ;");
  expectRun(f.run(), 1, /static failed.*example\.js/);
  assert.equal(f.calls().length, 1);
  f.write("apps/client/static/example.js", "const fixed = 1;");
  expectRun(f.run(["static"]), 0, /frontend static: ok/);
  expectRun(f.run(["test"], { FIXTURE_JEST: "fail" }), 1, /test failed.*Jest exited with 2/);
  expectRun(f.run(["test"]), 0, /reusing verified lockfile install/);
  assert.match(f.calls().at(-1), /^jest .*--runInBand.* --coverage=false$/);

  f.write("apps/client/coverage/lcov.info", "SF:old.js\nDA:1,1\nend_of_record\n");
  expectRun(f.run(["coverage"], { FIXTURE_JEST: "no-report" }), 1, /coverage report failed.*did not generate/);
  expectRun(f.run(["coverage"], { FIXTURE_JEST: "bad-report" }), 1, /coverage report failed.*complete line/);
  expectRun(f.run(["coverage"]), 0, /coverage report: 1 source records/);
  assert.equal(f.calls().filter((line) => line.startsWith("npm ")).length, 1);
});

test("refuses a concurrent check in the same working tree", (t) => {
  const f = fixture(t);
  const lock = join(f.root, "apps/client/.check-frontend-lock");
  mkdirSync(lock);
  expectRun(f.run(["install"]), 1, /another check owns/);
  assert.equal(f.calls().length, 0);
  assert.equal(existsSync(lock), true);
});

test("passes flags to the same runner in the Docker fallback", (t) => {
  const f = fixture(t);
  const fallbackBin = join(f.root, "fallback-bin");
  mkdirSync(fallbackBin);
  for (const command of ["bash", "git", "id"]) {
    const executable = execFileSync("sh", ["-c", "command -v " + command], { encoding: "utf8" }).trim();
    symlinkSync(executable, join(fallbackBin, command));
  }
  const docker = f.write("fallback-bin/docker", "#!/bin/sh\nprintf 'docker %s\\n' \"$*\"\n");
  chmodSync(docker, 0o755);
  expectRun(
    f.run(["--offline-only", "targeted", "tests/example.test.js"], { PATH: fallbackBin }),
    0,
    /docker run --rm .*node:22-alpine node bin\/lib\/check-frontend\.mjs --offline-only targeted tests\/example\.test\.js/,
  );
});
