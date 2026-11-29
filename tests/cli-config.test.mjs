import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configBody, createFixture, totalFunction } from "./cli-fixture.mjs";

const fixture = createFixture();
const { git, write, run } = fixture;
let repo;

before(() => {
  ({ repo } = fixture.setup());
});
after(() => fixture.cleanup());

test("a repo's own .jscpd.json thresholds apply instead of the defaults", (t) => {
  t.after(() => rmSync(join(repo, ".jscpd.json"), { force: true }));
  write(".jscpd.json", JSON.stringify({ minLines: 50 }));

  const { summary } = run();

  assert.equal(summary.totals.clones, 0);
});

test("thresholds from a jscpd key in package.json apply instead of the defaults", (t) => {
  t.after(() => rmSync(join(repo, "package.json"), { force: true }));
  write("package.json", JSON.stringify({ name: "fixture", jscpd: { minLines: 50 } }));

  const { summary } = run();

  assert.equal(summary.totals.clones, 0);
});

test("exit-code gates in .jscpd.json do not fail the scan", (t) => {
  t.after(() => rmSync(join(repo, ".jscpd.json"), { force: true }));
  write(
    ".jscpd.json",
    JSON.stringify({
      baseline: ".jscpd-baseline.json",
      baselineFromRef: "no-such-ref",
      threshold: 0,
      exitCode: 2,
      failOnNewClones: 0,
      failOnEmpty: true,
    }),
  );

  const { status, stderr, summary } = run();

  assert.equal(status, 0, stderr);
  assert.ok(summary.families.length >= 1);

  write(".jscpd.json", JSON.stringify({ minLines: 50, failOnEmpty: true }));
  const empty = run();

  assert.equal(empty.status, 0, empty.stderr);
  assert.equal(empty.summary.totals.clones, 0);
});

// jscpd 5 also reads these kebab-case spellings from its config.
test("kebab-case gates in .jscpd.json do not fail the scan", (t) => {
  t.after(() => rmSync(join(repo, ".jscpd.json"), { force: true }));
  write(
    ".jscpd.json",
    JSON.stringify({ "baseline-from-ref": "no-such-ref", "exit-code": 2, "fail-on-new-clones": 0 }),
  );

  const { status, stderr, summary } = run();

  assert.equal(status, 0, stderr);
  assert.ok(summary.families.length >= 1);
});

// jscpd 5.4.3 calls fail-on-empty an unknown field but still applies it, and
// a change that touches only files jscpd does not analyze scans no files.
function assertKebabFailOnEmptyScansNoFiles(t, configPath) {
  const configEntry = configPath.split("/")[0];
  t.after(() => {
    rmSync(join(repo, configEntry), { recursive: true, force: true });
    rmSync(join(repo, "data.xyz"), { force: true });
    rmSync(join(repo, ".git", "info", "exclude"), { force: true });
    git("switch", "--quiet", "change");
  });
  git("switch", "--quiet", "main");
  // Keep the config out of the diff, so that data.xyz is the only change.
  write(".git/info/exclude", `${configEntry}\n`);
  write(configPath, JSON.stringify({ "fail-on-empty": true }));
  write("data.xyz", "not source code\n");

  const { status, stderr, summary } = run();

  assert.equal(status, 0, stderr);
  assert.deepEqual(summary.formats, []);
}

test("kebab-case fail-on-empty in .jscpd.json does not fail a scan of no files", (t) => {
  assertKebabFailOnEmptyScansNoFiles(t, ".jscpd.json");
});

test("exit-code gates under package.json's jscpd key do not fail the scan", (t) => {
  t.after(() => rmSync(join(repo, "package.json"), { force: true }));
  write(
    "package.json",
    JSON.stringify({
      name: "fixture",
      jscpd: {
        baseline: ".jscpd-baseline.json",
        baselineFromRef: "no-such-ref",
        threshold: 0,
        exitCode: 2,
        failOnNewClones: 0,
        failOnEmpty: true,
        "baseline-from-ref": "no-such-ref",
        "exit-code": 2,
        "fail-on-new-clones": 0,
        "fail-on-empty": true,
      },
    }),
  );

  const { status, stderr, summary } = run();

  assert.equal(status, 0, stderr);
  assert.ok(summary.families.length >= 1);
});

// With "absolute": true, jscpd reports absolute paths. Those match none of the
// changed files, so every family would turn into a bystander. The space in
// the copy's name and the run through a symlinked checkout come from the
// acceptance criteria of #46, and both pass without the fix. They guard
// against a different fix, one that would rewrite jscpd's absolute paths
// relative to the working directory. That rewrite can go wrong for a path
// with a space or for a working directory reached through a symlink.
for (const source of [".jscpd.json", ".config/jscpd.json", ".config/.jscpd.json", "package.json"]) {
  test(`absolute: true in ${source} does not change the summary`, (t) => {
    const links = mkdtempSync(join(tmpdir(), "clones-checkout-"));
    t.after(() => {
      rmSync(join(repo, source), { force: true });
      rmSync(join(repo, ".config"), { recursive: true, force: true });
      rmSync(join(repo, "src", "invoice copy.js"), { force: true });
      rmSync(links, { recursive: true, force: true });
    });
    // An untracked exact copy of a committed file, with a space in its name.
    write("src/invoice copy.js", totalFunction("invoiceTotal"));
    // The config file is itself a change, so both runs need one.
    write(source, JSON.stringify(configBody(source, {})));
    const plain = run();
    assert.equal(plain.status, 0, plain.stderr);
    assert.ok(
      plain.summary.families[0].fragments.some((f) => f.path === "src/invoice copy.js" && f.touched),
    );

    write(source, JSON.stringify(configBody(source, { absolute: true })));
    const absolute = run();
    symlinkSync(repo, join(links, "checkout"));
    const throughSymlink = run([], { cwd: join(links, "checkout") });

    assert.equal(absolute.status, 0, absolute.stderr);
    assert.deepEqual(absolute.summary, plain.summary);
    assert.equal(throughSymlink.status, 0, throughSymlink.stderr);
    assert.deepEqual(throughSymlink.summary, plain.summary);
  });
}

for (const dotConfig of [".config/jscpd.json", ".config/.jscpd.json"]) {
  test(`${dotConfig} keeps thresholds and ignores while stripping camelCase gates`, (t) => {
    t.after(() => rmSync(join(repo, ".config"), { recursive: true, force: true }));
    write(
      dotConfig,
      JSON.stringify({
        ignore: ["**/legacy/**"],
        baseline: ".jscpd-baseline.json",
        baselineFromRef: "no-such-ref",
        threshold: 0,
        exitCode: 2,
        failOnNewClones: 0,
        failOnEmpty: true,
      }),
    );

    const { status, stderr, summary } = run();

    assert.equal(status, 0, stderr);
    assert.equal(summary.families.length, 1);
    assert.equal(summary.bystanders.count, 0, "ignore pattern survived");
    assert.equal(summary.totals.clones, 1);

    write(dotConfig, JSON.stringify({ minLines: 50, failOnEmpty: true }));
    const thresholded = run();

    assert.equal(thresholded.status, 0, thresholded.stderr);
    assert.equal(thresholded.summary.totals.clones, 0, "minLines threshold survived");
  });

  test(`${dotConfig} keeps kebab-case thresholds and ignores while stripping kebab-case gates`, (t) => {
    t.after(() => rmSync(join(repo, ".config"), { recursive: true, force: true }));
    write(
      dotConfig,
      JSON.stringify({
        ignore: ["**/legacy/**"],
        "baseline-from-ref": "no-such-ref",
        "exit-code": 2,
        "fail-on-new-clones": 0,
      }),
    );

    const { status, stderr, summary } = run();

    assert.equal(status, 0, stderr);
    assert.equal(summary.families.length, 1);
    assert.equal(summary.bystanders.count, 0);

    write(dotConfig, JSON.stringify({ "min-lines": 50 }));
    const thresholded = run();

    assert.equal(thresholded.status, 0, thresholded.stderr);
    assert.equal(thresholded.summary.totals.clones, 0);
  });

  test(`kebab-case fail-on-empty in ${dotConfig} does not fail a scan of no files`, (t) => {
    assertKebabFailOnEmptyScansNoFiles(t, dotConfig);
  });

  test(`invalid ${dotConfig} fails with a message naming its source`, (t) => {
    t.after(() => {
      rmSync(join(repo, ".config"), { recursive: true, force: true });
      rmSync(join(repo, "package.json"), { force: true });
    });
    write("package.json", JSON.stringify({ name: "fixture", jscpd: { minLines: 50 } }));
    write(dotConfig, "{not valid json");

    const invalidJson = run();

    assert.equal(invalidJson.status, 1);
    assert.match(invalidJson.stderr, new RegExp(`Invalid ${dotConfig.replaceAll(".", "\\.")}:`));

    write(dotConfig, "[]");
    const nonObject = run();

    assert.equal(nonObject.status, 1);
    assert.match(
      nonObject.stderr,
      new RegExp(`Invalid ${dotConfig.replaceAll(".", "\\.")}: expected a JSON object\\.`),
    );
  });

  // Under --config, jscpd rejects the whole file over one ill-typed field,
  // and its message names the sanitized copy rather than the file to fix.
  test(`a field jscpd rejects in ${dotConfig} fails with a message naming its source`, (t) => {
    t.after(() => rmSync(join(repo, ".config"), { recursive: true, force: true }));
    write(dotConfig, JSON.stringify({ minLines: 50, entry: "src/index.js" }));

    const { status, stderr } = run();

    assert.equal(status, 1);
    assert.match(stderr, /invalid type/);
    assert.match(stderr, new RegExp(`from ${dotConfig.replaceAll(".", "\\.")}`));
  });
}

test("config precedence matches jscpd: .jscpd.json > .config/jscpd.json > .config/.jscpd.json > package.json", (t) => {
  t.after(() => {
    rmSync(join(repo, ".jscpd.json"), { force: true });
    rmSync(join(repo, ".config"), { recursive: true, force: true });
    rmSync(join(repo, "package.json"), { force: true });
  });

  // Root .jscpd.json wins over both dot-config files and package.json.
  write(".jscpd.json", JSON.stringify({}));
  write(".config/jscpd.json", JSON.stringify({ minLines: 50 }));
  write(".config/.jscpd.json", JSON.stringify({ minLines: 50 }));
  write("package.json", JSON.stringify({ name: "fixture", jscpd: { minLines: 50 } }));
  assert.ok(run().summary.totals.clones > 0, ".jscpd.json wins over dot-config and package.json");

  // .config/jscpd.json wins over .config/.jscpd.json and package.json.
  rmSync(join(repo, ".jscpd.json"), { force: true });
  write(".config/jscpd.json", JSON.stringify({ minLines: 50 }));
  write(".config/.jscpd.json", JSON.stringify({ minLines: 5 }));
  write("package.json", JSON.stringify({ name: "fixture", jscpd: { minLines: 5 } }));
  assert.equal(run().summary.totals.clones, 0, ".config/jscpd.json wins over .config/.jscpd.json and package.json");

  // .config/.jscpd.json wins over package.json.
  rmSync(join(repo, ".config/jscpd.json"), { force: true });
  write(".config/.jscpd.json", JSON.stringify({ minLines: 50 }));
  write("package.json", JSON.stringify({ name: "fixture", jscpd: { minLines: 5 } }));
  assert.equal(run().summary.totals.clones, 0, ".config/.jscpd.json wins over package.json");

  // And an empty dot-config still shadows package.json's thresholds.
  write(".config/.jscpd.json", JSON.stringify({}));
  write("package.json", JSON.stringify({ name: "fixture", jscpd: { minLines: 50 } }));
  assert.ok(run().summary.totals.clones > 0, "empty .config/.jscpd.json shadows package.json");
});

test("a package.json that is not valid JSON is left to jscpd, which ignores it", (t) => {
  t.after(() => rmSync(join(repo, "package.json"), { force: true }));
  write("package.json", "{not valid json");

  const { status, stderr, summary } = run();

  assert.equal(status, 0, stderr);
  assert.ok(summary.totals.clones > 0);
});

test("a .jscpd.json that is not valid JSON fails with a message", (t) => {
  t.after(() => rmSync(join(repo, ".jscpd.json"), { force: true }));
  write(".jscpd.json", "{not valid json");

  const { status, stderr } = run();

  assert.equal(status, 1);
  assert.match(stderr, /Invalid \.jscpd\.json:/);
});

// jscpd only warns about this value in a file it discovers itself, but the
// script passes the sanitized copy with --config, which jscpd parses strictly.
test("a .jscpd.json value of the wrong type fails with a message that names the file and the value", (t) => {
  t.after(() => rmSync(join(repo, ".jscpd.json"), { force: true }));
  write(".jscpd.json", JSON.stringify({ minLines: "x" }));

  const { status, stderr } = run();

  assert.equal(status, 1);
  assert.match(stderr, /"x"/);
  const lastLine = stderr.trimEnd().split("\n").at(-1);
  assert.match(lastLine, /\.jscpd\.json/);
  assert.ok(lastLine.includes(join(repo, ".git", "jscpd-out", "config.json")), lastLine);
  assert.doesNotMatch(lastLine, /CI gates/, "the copy strips more than the CI gates");
});
