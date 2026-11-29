// End-to-end tests need network access the first time to fetch jscpd.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { JSCPD_VERSION } from "../scripts/clones.mjs";
import {
  createFixture, SCRIPT, reportFunction, totalFunction, renamedTotalFunction,
  cartTest, basketTest, serverModule, SERVER_FIXTURE, GAP_FIXTURE,
  clonesIn, clonesBetween, hasClone,
} from "./cli-fixture.mjs";

const fixture = createFixture();
const { git, write, writeAll, run } = fixture;
let repo;
let base;

before(() => {
  ({ repo, base } = fixture.setup());
});
after(() => fixture.cleanup());

const emptySummary = (changedFiles) => ({
  jscpd: JSCPD_VERSION,
  base,
  changedFiles,
  formats: [],
  report: null,
  totals: { clones: 0, duplicatedLines: 0, percentage: 0, kinds: ["exact", "similar"] },
  renamed: { report: null, clones: 0 },
  families: [],
  bystanders: { count: 0, clones: 0, largest: [] },
});

test("a branch with nothing changed reports nothing and scans nothing", (t) => {
  t.after(() => git("switch", "--quiet", "change"));
  git("switch", "--quiet", "main");

  const { status, stderr, summary } = run();

  assert.equal(status, 0, stderr);
  assert.deepEqual(summary, emptySummary(0));
});

test("the summary names the exact jscpd version it ran", () => {
  const { status, stderr, summary } = run();

  assert.equal(status, 0, stderr);
  assert.match(summary.jscpd, /^\d+\.\d+\.\d+$/);
});

test("a committed copy is involved and an old clone elsewhere is a bystander", () => {
  const { status, stderr, summary } = run();

  assert.equal(status, 0, stderr);
  assert.equal(summary.base, base);
  assert.deepEqual(summary.formats, ["javascript"]);
  assert.deepEqual(
    summary.families.map((family) => family.fragments.map((f) => [f.path, f.touched])),
    [[["src/invoice.js", false], ["src/order.js", true]]],
  );
  assert.equal(summary.families[0].clones[0].origin, "introduced");
  assert.deepEqual(
    summary.bystanders.largest.map((family) => family.fragments.map((f) => [f.path, f.touched])),
    [[["legacy/export_a.js", false], ["legacy/export_b.js", false]]],
  );
  assert.equal(summary.bystanders.largest[0].clones, 1);
  assert.equal(
    clonesIn(summary.families) + summary.bystanders.clones,
    summary.totals.clones + summary.renamed.clones,
  );
});

test("only the languages of the changed files are scanned", () => {
  const { summary } = run();
  const formats = summary.families.flatMap((family) => family.clones).map((clone) => clone.format);
  const paths = [...summary.families, ...summary.bystanders.largest].flatMap((family) =>
    family.fragments.map((f) => f.path),
  );

  assert.deepEqual([...new Set(formats)], ["javascript"]);
  assert.equal(paths.some((path) => path.endsWith(".py")), false);
  assert.equal(summary.totals.clones, 2, "the Python clone is not counted");
});

// jscpd names a plain Markdown code block `text` and a Vue template `html` in
// its statistics, but rejects both names as --format values.
const embeddedBlocks = (ext) => {
  const rows = Array.from({ length: 8 }, (_, i) => `row ${i}: node run.mjs --base main --out report-${i}.json`);
  if (ext === "md") return `# Guide\n\n\`\`\`\n${rows.join("\n")}\n\`\`\`\n`;
  const cells = rows.map((row) => `    <p class="r"><span>${row}</span></p>`).join("\n");
  return `<template>\n  <div>\n${cells}\n  </div>\n</template>\n`;
};

for (const [label, ext, block, host] of [
  ["plain Markdown code block", "md", "text", "markdown"],
  ["Vue template", "vue", "html", "vue"],
]) {
  test(`a copied ${label} is found through the format of its file`, (t) => {
    const content = embeddedBlocks(ext);
    writeAll(t, { [`docs/a.${ext}`]: content, [`docs/b.${ext}`]: content });

    const { status, stderr, summary } = run();

    assert.equal(status, 0, stderr);
    assert.ok(summary.formats.includes(host), summary.formats.join());
    assert.ok(!summary.formats.includes(block), summary.formats.join());
    assert.equal(clonesBetween(summary.families, "exact", [`docs/a.${ext}`, `docs/b.${ext}`])[0]?.format, block);
  });
}

// A stand-in for npx that logs each call's arguments, one JSON array per line,
// and answers some calls itself. Every other call goes to the real npx.
//   probedFormats: the format names that the format probe reports
//   supportedList: the output of `jscpd --list`
//   failList:      the message with which `jscpd --list` fails
//   failOnScan:    a clone scan fails instead of running
//   stallCalls:    the first this many calls sleep for stallMs before going on
const NPX_SHIM = `#!/usr/bin/env node
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
const config = JSON.parse(process.env.NPX_STUB_CONFIG);
const earlierCalls = fs.existsSync(process.env.NPX_LOG) ? fs.readFileSync(process.env.NPX_LOG, "utf8").split("\\n").length - 1 : 0;
fs.appendFileSync(process.env.NPX_LOG, JSON.stringify(args) + "\\n");
if (earlierCalls < (config.stallCalls ?? 0)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, config.stallMs);
const answer = (stdout, stderr, status) => {
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  process.exit(status);
};
const isList = args.includes("--list");
const isProbe = args.includes("changed-formats");
if (isList && config.failList) answer("", config.failList + "\\n", 1);
if (isList && config.supportedList !== undefined) answer(config.supportedList, "", 0);
if (isProbe && config.probedFormats) {
  const outDir = args[args.indexOf("--output") + 1];
  const formats = Object.fromEntries(config.probedFormats.map((name) => [name, {}]));
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(outDir + "/changed-formats.json", JSON.stringify({ duplicates: [], statistics: { formats } }));
  answer("", "", 0);
}
if (config.failOnScan && !isList && !isProbe) answer("", "unexpected clone scan\\n", 1);
const real = spawnSync("npx", args, { env: { ...process.env, PATH: process.env.ORIG_PATH }, stdio: "inherit" });
process.exit(real.status ?? 1);
`;

function npxSpy(t, stub = {}) {
  const binDir = mkdtempSync(join(tmpdir(), "clones-npx-"));
  t.after(() => rmSync(binDir, { recursive: true, force: true }));
  const log = join(binDir, "calls.log");
  const shim = join(binDir, "npx");
  writeFileSync(shim, NPX_SHIM);
  chmodSync(shim, 0o755);
  const env = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH}`,
    ORIG_PATH: process.env.PATH,
    NPX_LOG: log,
    NPX_STUB_CONFIG: JSON.stringify(stub),
  };
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []);
  return { env, calls };
}

const noCloneReports = () => [
  existsSync(join(repo, ".git", "jscpd-out", "jscpd-report.json")),
  existsSync(join(repo, ".git", "jscpd-out", "renamed-report.json")),
];

test("when the format probe finds no formats, jscpd --list is not run and the summary is empty", (t) => {
  t.after(() => {
    rmSync(join(repo, "data.xyz"), { force: true });
    git("switch", "--quiet", "change");
  });
  git("switch", "--quiet", "main");
  write("data.xyz", "not source code\n");
  const { env, calls } = npxSpy(t);

  const { status, stderr, summary } = run([], { env });

  assert.equal(status, 0, stderr);
  assert.deepEqual(summary, emptySummary(1));
  assert.equal(calls().length, 1);
  assert.ok(calls()[0].includes("changed-formats"));
  assert.ok(calls().every((args) => !args.includes("--list")));
  assert.deepEqual(noCloneReports(), [false, false]);
});

test("when no probed format is one that --list names, both clone scans are skipped and the summary is empty", (t) => {
  const { env, calls } = npxSpy(t, {
    probedFormats: ["text", "html"],
    supportedList: "markdown\nvue\n",
    failOnScan: true,
  });

  const { status, stderr, summary } = run([], { env });

  assert.equal(status, 0, stderr);
  assert.deepEqual(summary, emptySummary(1));
  assert.equal(calls().length, 2);
  assert.ok(calls()[0].includes("changed-formats"));
  assert.ok(calls()[1].includes("--list"));
  assert.ok(!calls()[1].includes("--config"), "the list does not depend on the repository's config");
  assert.deepEqual(noCloneReports(), [false, false]);
});

test("a failure of jscpd --list does not blame the repository's config", (t) => {
  t.after(() => rmSync(join(repo, ".jscpd.json"), { force: true }));
  write(".jscpd.json", JSON.stringify({}));
  const { env } = npxSpy(t, { probedFormats: ["javascript"], failList: "Error: list failed" });

  const { status, stderr } = run([], { env });

  assert.equal(status, 1);
  assert.match(stderr, /list failed/);
  assert.doesNotMatch(stderr, /\.jscpd\.json/);
  assert.doesNotMatch(stderr, /config\.json/);
});

test("a jscpd run that times out twice fails with a message that names the override", (t) => {
  const { env, calls } = npxSpy(t, { stallCalls: 2, stallMs: 5000 });

  const { status, stderr } = run([], { env: { ...env, CLONES_JSCPD_TIMEOUT_MS: "2000" } });

  assert.equal(status, 1);
  assert.match(stderr, /npx/);
  assert.match(stderr, /jscpd/);
  assert.match(stderr, /2000 ms/);
  assert.match(stderr, /twice/);
  assert.match(stderr, /registry/);
  assert.match(stderr, /too large/);
  assert.match(stderr, /CLONES_JSCPD_TIMEOUT_MS/);
  assert.equal(calls().length, 2);
});

test("a jscpd run that times out once is retried and the review completes", (t) => {
  const { env, calls } = npxSpy(t, { stallCalls: 1, stallMs: 5000, probedFormats: [] });

  const { status, stderr, summary } = run([], { env: { ...env, CLONES_JSCPD_TIMEOUT_MS: "2000" } });

  assert.equal(status, 0, stderr);
  assert.deepEqual(summary, emptySummary(1));
  assert.equal(calls().length, 2);
  assert.deepEqual(calls()[1], calls()[0], "the timed-out run is repeated with the same arguments");
});

test("a jscpd failure that is not a timeout is not retried", (t) => {
  const { env, calls } = npxSpy(t, { probedFormats: ["javascript"], failList: "Error: list failed" });

  const { status } = run([], { env: { ...env, CLONES_JSCPD_TIMEOUT_MS: "3000" } });

  assert.equal(status, 1);
  assert.equal(calls().filter((args) => args.includes("--list")).length, 1);
});

test("an override that is not a positive whole number of milliseconds fails before jscpd runs", (t) => {
  for (const value of ["abc", "0", "-5", "1.5", "", "99999999999999999999"]) {
    const { env, calls } = npxSpy(t);

    const { status, stderr } = run([], { env: { ...env, CLONES_JSCPD_TIMEOUT_MS: value } });

    assert.equal(status, 1, `value ${JSON.stringify(value)}`);
    assert.match(stderr, /CLONES_JSCPD_TIMEOUT_MS/);
    assert.match(stderr, /positive whole number/);
    assert.equal(calls().length, 0);
  }
});

test("an invalid override fails even when no changed file needs jscpd", () => {
  const { status, stderr } = run(["--base", "HEAD"], { env: { ...process.env, CLONES_JSCPD_TIMEOUT_MS: "abc" } });

  assert.equal(status, 1);
  assert.match(stderr, /CLONES_JSCPD_TIMEOUT_MS must be a positive whole number/);
});

test("the report lands in the git directory and the working tree stays clean", () => {
  const { summary } = run();

  assert.equal(summary.report, join(repo, ".git", "jscpd-out", "jscpd-report.json"));
  assert.ok(existsSync(summary.report));
  assert.equal(summary.renamed.report, join(repo, ".git", "jscpd-out", "renamed-report.json"));
  assert.ok(existsSync(summary.renamed.report));
  assert.equal(git("status", "--short"), "");
});

// The branch adds a clone that the base lacks, so a scan against a baseline
// would count it as new. Origin comes from the diff, so no such scan is needed.
test("the scan compares against no baseline", () => {
  const { summary } = run();

  const report = JSON.parse(readFileSync(summary.report, "utf8"));
  assert.equal(report.statistics.total.newClones, 0);
});

test("a report left by an earlier run is cleared first", () => {
  const stale = join(repo, ".git", "jscpd-out", "stale.json");
  write(".git/jscpd-out/stale.json", "{}");

  run();

  assert.equal(existsSync(stale), false);
});

// The script relies on jscpd's own minimum clone size. If a version bump
// changes it, decide whether to pass the old values again.
test(`jscpd ${JSCPD_VERSION} defaults to clones of at least 5 lines and 50 tokens`, () => {
  const empty = mkdtempSync(join(tmpdir(), "jscpd-defaults-"));
  try {
    const output = execFileSync("npx", ["--yes", `jscpd@${JSCPD_VERSION}`, ".", "--debug"], {
      cwd: empty,
      encoding: "utf8",
    });

    assert.match(output, /"min_lines": 5,/);
    assert.match(output, /"min_tokens": 50,/);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

test("uncommitted and untracked files count as part of the change", (t) => {
  t.after(() => {
    git("checkout", "--", "legacy/export_a.js");
    rmSync(join(repo, "src/cart.js"), { force: true });
  });
  write("legacy/export_a.js", reportFunction("exportA").replace("lines.sort();", "lines.reverse();"));
  write("src/cart.js", totalFunction("cartTotal"));

  const { summary } = run();
  const touched = summary.families.flatMap((family) =>
    family.fragments.filter((f) => f.touched).map((f) => f.path),
  );

  assert.ok(touched.includes("src/cart.js"), "untracked file");
  assert.ok(touched.includes("legacy/export_a.js"), "uncommitted edit");
  assert.deepEqual(summary.bystanders, { count: 0, clones: 0, largest: [] });
  assert.equal(clonesIn(summary.families), summary.totals.clones + summary.renamed.clones);
  assert.deepEqual(
    summary.families.map((family) => family.fragments.map((f) => f.path)),
    [["src/cart.js", "src/invoice.js", "src/order.js"], ["legacy/export_a.js", "legacy/export_b.js"]],
    "three copies of one function are one family",
  );
  // jscpd reports the edited copy as an exact prefix and a structural match; both predate the change.
  assert.deepEqual(
    summary.families.map((family) => [...new Set(family.clones.map((clone) => clone.origin))]),
    [["introduced"], ["pre-existing-edited"]],
  );
});

test("a similar clone says whether jscpd merged a gap or matched the syntax tree", (t) => {
  writeAll(t, { "src/quote.js": renamedTotalFunction, ...GAP_FIXTURE });

  const { status, stderr, summary } = run();
  const clonesOf = (path) =>
    summary.families
      .flatMap((family) => family.clones)
      .filter((clone) => clone.sides.some((side) => side.path === path))
      .map((clone) => [clone.kind, clone.method]);

  assert.equal(status, 0, stderr);
  assert.deepEqual(clonesOf("src/setup_a.js"), [["similar", "gap"]]);
  assert.deepEqual(clonesOf("src/quote.js"), [["similar", "ast"]]);
});

// src/basket.js renames src/invoice.js and sorts before it and its exact copy
// src/order.js, so a single scan with names normalized would pair basket.js
// with each and lose the exact pair. The renamed scan only adds to the first.
test("a renamed copy of test setup is a renamed clone, and an exact copy keeps its kind and pair", (t) => {
  writeAll(t, {
    "src/basket.js": renamedTotalFunction,
    "tests/basket.test.js": basketTest,
    "tests/cart.test.js": cartTest(),
  });

  const { status, stderr, summary } = run();

  assert.equal(status, 0, stderr);
  assert.ok(hasClone(summary.families, "renamed", ["tests/basket.test.js", "tests/cart.test.js"]), "renamed setup");
  assert.ok(hasClone(summary.families, "exact", ["src/invoice.js", "src/order.js"]), "exact pair");
  assert.equal(
    clonesIn(summary.families) + summary.bystanders.clones,
    summary.totals.clones + summary.renamed.clones,
  );
});

test("a renamed copy of top-level code is found block by block", (t) => {
  writeAll(t, SERVER_FIXTURE);

  const { status, stderr, summary } = run();
  const servers = summary.families.filter((f) => f.fragments.some((x) => x.path === "src/server_a.js"));

  assert.equal(status, 0, stderr);
  assert.deepEqual(
    servers.map((f) => f.clones.map((clone) => [clone.kind, ...clone.sides.map((side) => side.path)])),
    [
      [["renamed", "src/server_a.js", "src/server_b.js"]],
      [["renamed", "src/server_a.js", "src/server_b.js"]],
    ],
  );
});

// The first scan merges the two exact blocks of these copies across the
// literal lines into one gap clone. The shorter block, after the gap, is less
// than half of that clone, so it would not count as a repeat of it.
test("the second scan adds no exact block of a gap clone from the first", (t) => {
  writeAll(t, {
    "src/boot_a.js": serverModule("app", "settings", 'logStartup("a");\ntrackBoot("web", 2);'),
    "src/boot_b.js": serverModule("app", "settings", 'logStartup("b");\ntrackBoot("api", 3);'),
  });

  const { status, stderr, summary } = run();
  const boot = summary.families.filter((f) => f.fragments.some((x) => x.path === "src/boot_a.js"));

  assert.equal(status, 0, stderr);
  assert.equal(summary.renamed.clones, 0);
  assert.deepEqual(
    boot.map((f) => f.clones.map((clone) => [clone.kind, clone.method, ...clone.sides.map((side) => side.path)])),
    [[["similar", "gap", "src/boot_a.js", "src/boot_b.js"]]],
  );
});

test("an explicit base narrows the change to what came after it", () => {
  const { summary } = run(["--base", "HEAD"]);

  assert.equal(summary.base, git("rev-parse", "HEAD"));
  assert.equal(summary.changedFiles, 0);
});

test("the base is the merge base, so commits made on the base branch since are not part of the change", (t) => {
  t.after(() => git("branch", "--force", "main", base));
  git("switch", "--quiet", "main");
  write("src/later.js", "export const later = 1;\n");
  git("add", "--all");
  git("commit", "--quiet", "--message", "later work on main");
  git("switch", "--quiet", "change");

  const { status, stderr, summary } = run(["--base", "main"]);

  assert.equal(status, 0, stderr);
  assert.equal(summary.base, base);
  assert.equal(summary.changedFiles, 1, "only src/order.js");
});

test("it runs when the skill directory is reached through a symlink", (t) => {
  const links = mkdtempSync(join(tmpdir(), "clones-link-"));
  t.after(() => rmSync(links, { recursive: true, force: true }));
  symlinkSync(join(dirname(SCRIPT), ".."), join(links, "skill"));

  const linked = join(links, "skill", "scripts", "clones.mjs");
  const { status, stderr, summary } = run(["--base", "HEAD"], { script: linked });

  assert.equal(status, 0, stderr);
  assert.equal(summary.changedFiles, 0);
});

test("a base that does not exist fails with a message instead of a stack trace", () => {
  const { status, stderr } = run(["--base", "no-such-branch"]);

  assert.equal(status, 1);
  assert.equal(stderr.trim(), "No merge base between HEAD and 'no-such-branch'.");
});

test("outside a git repository it says so", () => {
  const { status, stderr } = run([], { cwd: tmpdir() });

  assert.equal(status, 1);
  assert.equal(stderr.trim(), "Not inside a git repository.");
});
