import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configBody, createFixture } from "./cli-fixture.mjs";

const fixture = createFixture();
const { git, write, run } = fixture;
let repo;

before(() => {
  ({ repo } = fixture.setup());
});
after(() => fixture.cleanup());

// Each of these settings switches jscpd 5.4.3 away from the scan the script
// wants. semantic fails the scan unless a model is downloaded, deadCode makes
// jscpd write a dead-code report instead of a clone report, and kind drops
// clones of the other kinds. A kind that is not a list fails the scan. The
// empty JSCPD_CACHE_DIR hides any model the developer has downloaded, so
// semantic fails the same way on every machine and never downloads one.
const MODE_SETTINGS = [
  { semantic: true },
  { semantic: { enabled: true } },
  { deadCode: true },
  { "dead-code": true },
  { kind: ["renamed"] },
  { kind: "renamed" },
];

for (const source of [".jscpd.json", "package.json"]) {
  for (const setting of MODE_SETTINGS) {
    test(`${JSON.stringify(setting)} in ${source} does not change the summary`, (t) => {
      const cache = mkdtempSync(join(tmpdir(), "clones-jscpd-cache-"));
      t.after(() => {
        rmSync(join(repo, source), { force: true });
        rmSync(cache, { recursive: true, force: true });
      });
      const env = { ...process.env, JSCPD_CACHE_DIR: cache };
      write(source, JSON.stringify(configBody(source, {})));
      const plain = run([], { env });
      assert.equal(plain.status, 0, plain.stderr);
      assert.ok(plain.summary.totals.clones >= 1);

      write(source, JSON.stringify(configBody(source, setting)));
      const withSetting = run([], { env });

      assert.equal(withSetting.status, 0, withSetting.stderr);
      assert.deepEqual(withSetting.summary, plain.summary);
    });
  }
}

// A repo's reportName renames the file jscpd writes. The script names both of
// its reports on the command line, so the setting changes neither of them.
// Both spellings in one file fail a scan given that file with --config, so the
// script strips them.
const REPORT_NAME_SETTINGS = [
  { reportName: "custom" },
  { "report-name": "custom" },
  { reportName: "custom", "report-name": "custom" },
];

for (const source of [".jscpd.json", "package.json"]) {
  for (const setting of REPORT_NAME_SETTINGS) {
    test(`${JSON.stringify(setting)} in ${source} does not change the summary`, (t) => {
      t.after(() => rmSync(join(repo, source), { force: true }));
      write(source, JSON.stringify(configBody(source, {})));
      const plain = run();
      assert.equal(plain.status, 0, plain.stderr);
      assert.ok(plain.summary.families.length >= 1);

      write(source, JSON.stringify(configBody(source, setting)));
      const withSetting = run();

      assert.equal(withSetting.status, 0, withSetting.stderr);
      assert.deepEqual(withSetting.summary, plain.summary);
      assert.ok(existsSync(withSetting.summary.report));
      assert.deepEqual(readdirSync(join(repo, ".git", "jscpd-out")).sort(), [
        "changed-formats.json",
        "config.json",
        "jscpd-report.json",
        "renamed-report.json",
      ]);
      assert.equal(git("status", "--short", "--untracked-files=all"), `?? ${source}`);
    });
  }
}

// A repo's history settings make jscpd 5.4.3 rescan past commits in temporary
// worktrees and add a history field to the report, which the script does not
// use. A range or date that selects nothing fails the scan; the fixture has
// only two commits, so HEAD~5..HEAD does not exist.
const HISTORY_SETTINGS = [
  { history: "HEAD~5..HEAD" },
  { historySince: "not-a-date" },
  { "history-since": "not-a-date" },
];

for (const source of [".jscpd.json", "package.json"]) {
  for (const setting of HISTORY_SETTINGS) {
    test(`${JSON.stringify(setting)} in ${source} does not change the summary`, (t) => {
      t.after(() => rmSync(join(repo, source), { force: true }));
      write(source, JSON.stringify(configBody(source, {})));
      const plain = run();
      assert.equal(plain.status, 0, plain.stderr);
      assert.ok(plain.summary.families.length >= 1);

      write(source, JSON.stringify(configBody(source, setting)));
      const withSetting = run();

      assert.equal(withSetting.status, 0, withSetting.stderr);
      assert.deepEqual(withSetting.summary, plain.summary);
      const report = JSON.parse(readFileSync(withSetting.summary.report, "utf8"));
      assert.equal("history" in report, false);
      assert.deepEqual(readdirSync(join(repo, ".git", "jscpd-out")).sort(), [
        "changed-formats.json",
        "config.json",
        "jscpd-report.json",
        "renamed-report.json",
      ]);
      assert.equal(git("worktree", "list").split("\n").length, 1);
      assert.equal(git("status", "--short", "--untracked-files=all"), `?? ${source}`);
    });
  }
}
