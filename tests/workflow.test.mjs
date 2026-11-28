import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT_PATH = join(REPO_ROOT, ".github", "should-run-tests.sh");

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function withTempRepo(fn) {
  const dir = mkdtempSync(join(tmpdir(), "duplication-review-workflow-"));
  try {
    git(dir, ["init", "-q", "-b", "main"]);
    git(dir, ["config", "user.email", "test@example.com"]);
    git(dir, ["config", "user.name", "Test"]);
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function writeFiles(dir, files) {
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = join(dir, relPath);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content);
  }
}

function commitFiles(dir, message, files) {
  writeFiles(dir, files);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", message]);
  return git(dir, ["rev-parse", "HEAD"]);
}

function checkoutPullRequestMerge(dir, baseSha, headSha) {
  git(dir, ["checkout", "-q", "--detach", baseSha]);
  git(dir, ["merge", "-q", "--no-ff", headSha, "-m", `Merge ${headSha} into ${baseSha}`]);
}

function runDetector(cwd, env = {}) {
  const outputPath = join(cwd, ".github-output-test");
  writeFileSync(outputPath, "");
  const result = spawnSync("bash", [SCRIPT_PATH], {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      GITHUB_OUTPUT: outputPath,
      ...env,
    },
  });
  const output = readFileSync(outputPath, "utf8").trim();
  rmSync(outputPath, { force: true });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    output,
  };
}

test("pull_request changing only root markdown and docs/ skips the test suite", () => {
  withTempRepo((dir) => {
    const baseSha = commitFiles(dir, "initial", {
      "README.md": "# Title\n",
      "docs/development.md": "Dev docs\n",
      "scripts/clones.mjs": "export const x = 1;\n",
    });

    git(dir, ["checkout", "-q", "-b", "docs-edit"]);
    const headSha = commitFiles(dir, "update docs", {
      "README.md": "# Updated Title\n",
      "AGENTS.md": "How to work here\n",
      "docs/development.md": "Updated dev docs\n",
      "docs/nested/diagram.png": "png-bytes",
    });

    checkoutPullRequestMerge(dir, baseSha, headSha);

    const res = runDetector(dir, { GITHUB_EVENT_NAME: "pull_request" });
    assert.equal(res.status, 0);
    assert.equal(res.output, "run=false");
  });
});

test("pull_request touching SKILL.md runs the full suite even when base diverged with same edit", () => {
  withTempRepo((dir) => {
    commitFiles(dir, "initial", {
      "SKILL.md": "v1\n",
      "README.md": "# Title\n",
    });

    git(dir, ["checkout", "-q", "-b", "skill-edit"]);
    commitFiles(dir, "edit SKILL.md", {
      "SKILL.md": "v2\n",
    });
    const headSha = commitFiles(dir, "follow-up docs edit", {
      "README.md": "# Updated\n",
    });

    git(dir, ["checkout", "-q", "main"]);
    const baseSha = commitFiles(dir, "independent identical SKILL.md edit on main", {
      "SKILL.md": "v2\n",
    });

    checkoutPullRequestMerge(dir, baseSha, headSha);

    const res = runDetector(dir, { GITHUB_EVENT_NAME: "pull_request" });
    assert.equal(res.status, 0);
    assert.equal(res.output, "run=true");
  });
});

test("push changing only docs paths skips the test suite", () => {
  withTempRepo((dir) => {
    const beforeSha = commitFiles(dir, "initial", {
      "README.md": "# Title\n",
      "scripts/clones.mjs": "export const x = 1;\n",
    });

    commitFiles(dir, "first docs commit", {
      "README.md": "# Updated\n",
    });
    commitFiles(dir, "second docs commit", {
      "docs/how-it-works.md": "Details\n",
    });

    const res = runDetector(dir, {
      GITHUB_EVENT_NAME: "push",
      GITHUB_BEFORE_SHA: beforeSha,
    });
    assert.equal(res.status, 0);
    assert.equal(res.output, "run=false");
  });
});

test("empty diff fails open and runs the full suite", () => {
  withTempRepo((dir) => {
    const sha = commitFiles(dir, "initial", {
      "README.md": "# Title\n",
    });

    const res = runDetector(dir, {
      GITHUB_EVENT_NAME: "push",
      GITHUB_BEFORE_SHA: sha,
    });
    assert.equal(res.status, 0);
    assert.equal(res.output, "run=true");
  });
});

test("pull_request runs the full suite for code paths, non-docs markdown, and renames out of code", () => {
  const codeCases = [
    ["scripts path", { "scripts/clones.mjs": "export const x = 2;\n" }],
    ["tests path", { "tests/cli.test.mjs": "test();\n" }],
    ["workflow path", { ".github/workflows/test.yml": "name: test\n" }],
    ["nested markdown outside docs", { ".github/PULL_REQUEST_TEMPLATE.md": "template\n" }],
    ["evals markdown", { "evals/README.md": "evals\n" }],
    ["root non-markdown", { LICENSE: "MIT\n" }],
    [
      "mixed docs and code",
      { "README.md": "# Changed\n", "scripts/clones.mjs": "export const x = 2;\n" },
    ],
  ];

  for (const [label, changedFiles] of codeCases) {
    withTempRepo((dir) => {
      const baseSha = commitFiles(dir, "initial", {
        "README.md": "# Title\n",
        "scripts/clones.mjs": "export const x = 1;\n",
      });
      git(dir, ["checkout", "-q", "-b", "feature"]);
      const headSha = commitFiles(dir, label, changedFiles);
      checkoutPullRequestMerge(dir, baseSha, headSha);

      const res = runDetector(dir, { GITHUB_EVENT_NAME: "pull_request" });
      assert.equal(res.status, 0, label);
      assert.equal(res.output, "run=true", label);
    });
  }

  withTempRepo((dir) => {
    const baseSha = commitFiles(dir, "initial", {
      "scripts/old.mjs": "export const x = 1;\n",
    });
    git(dir, ["checkout", "-q", "-b", "rename-code-to-docs"]);
    mkdirSync(join(dir, "docs"), { recursive: true });
    git(dir, ["mv", "scripts/old.mjs", "docs/old.md"]);
    git(dir, ["commit", "-q", "-m", "move script into docs"]);
    const headSha = git(dir, ["rev-parse", "HEAD"]);
    checkoutPullRequestMerge(dir, baseSha, headSha);

    const res = runDetector(dir, { GITHUB_EVENT_NAME: "pull_request" });
    assert.equal(res.status, 0);
    assert.equal(res.output, "run=true");
  });
});

test("paths with spaces and non-ASCII characters are classified without quoting bugs", () => {
  withTempRepo((dir) => {
    const baseSha = commitFiles(dir, "initial", {
      "README.md": "# Title\n",
    });
    git(dir, ["checkout", "-q", "-b", "spaced-docs"]);
    const headSha = commitFiles(dir, "add spaced docs", {
      "docs/guida rapida.md": "Contenuto — café\n",
      "NOTES 2026.md": "Notes\n",
    });
    checkoutPullRequestMerge(dir, baseSha, headSha);

    const res = runDetector(dir, { GITHUB_EVENT_NAME: "pull_request" });
    assert.equal(res.status, 0);
    assert.equal(res.output, "run=false");
  });
});

test("multi-commit push touching SKILL.md or code runs the full suite", () => {
  for (const touched of [
    { "SKILL.md": "updated skill\n" },
    { "scripts/clones.mjs": "export const x = 2;\n" },
  ]) {
    withTempRepo((dir) => {
      const beforeSha = commitFiles(dir, "initial", {
        "SKILL.md": "initial skill\n",
        "scripts/clones.mjs": "export const x = 1;\n",
        "README.md": "# Title\n",
      });
      commitFiles(dir, "touch code or SKILL.md", touched);
      commitFiles(dir, "follow-up docs commit", { "README.md": "# Updated\n" });

      const res = runDetector(dir, {
        GITHUB_EVENT_NAME: "push",
        GITHUB_BEFORE_SHA: beforeSha,
      });
      assert.equal(res.status, 0);
      assert.equal(res.output, "run=true");
    });
  }
});

test("git errors, shallow clones, invalid refs, unknown events, and mktemp failure fail open", () => {
  withTempRepo((dir) => {
    const baseSha = commitFiles(dir, "initial", { "README.md": "# Title\n" });
    git(dir, ["checkout", "-q", "-b", "docs-only"]);
    const headSha = commitFiles(dir, "docs", { "README.md": "# Updated\n" });

    // Non-merge HEAD on pull_request
    let res = runDetector(dir, { GITHUB_EVENT_NAME: "pull_request" });
    assert.equal(res.status, 0);
    assert.equal(res.output, "run=true");

    // Shallow --depth=1 clone of merge commit (parents missing)
    checkoutPullRequestMerge(dir, baseSha, headSha);
    const mergeSha = git(dir, ["rev-parse", "HEAD"]);
    const shallowDir = mkdtempSync(join(tmpdir(), "duplication-review-shallow-"));
    try {
      git(shallowDir, ["init", "-q"]);
      git(shallowDir, ["fetch", "-q", "--depth=1", `file://${dir}`, mergeSha]);
      git(shallowDir, ["checkout", "-q", "--detach", "FETCH_HEAD"]);
      res = runDetector(shallowDir, { GITHUB_EVENT_NAME: "pull_request" });
      assert.equal(res.status, 0);
      assert.equal(res.output, "run=true");
    } finally {
      rmSync(shallowDir, { recursive: true, force: true });
    }

    // Invalid / zero / missing / unreachable GITHUB_BEFORE_SHA on push
    for (const badBefore of [
      "",
      "0000000000000000000000000000000000000000",
      "not-a-sha",
      "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
    ]) {
      res = runDetector(dir, {
        GITHUB_EVENT_NAME: "push",
        GITHUB_BEFORE_SHA: badBefore,
      });
      assert.equal(res.status, 0, `before=${badBefore}`);
      assert.equal(res.output, "run=true", `before=${badBefore}`);
    }

    // Unknown or missing event name
    res = runDetector(dir, { GITHUB_EVENT_NAME: "workflow_dispatch" });
    assert.equal(res.status, 0);
    assert.equal(res.output, "run=true");

    res = runDetector(dir, {});
    assert.equal(res.status, 0);
    assert.equal(res.output, "run=true");

    // Unwritable TMPDIR fails open cleanly without shell redirect error
    res = runDetector(dir, {
      GITHUB_EVENT_NAME: "pull_request",
      TMPDIR: join(dir, "does-not-exist"),
    });
    assert.equal(res.status, 0);
    assert.equal(res.output, "run=true");
    assert.match(res.stderr, /Could not create temporary file/);
  });

  // Outside any git repository
  const nonGitDir = mkdtempSync(join(tmpdir(), "duplication-review-nongit-"));
  try {
    const res = runDetector(nonGitDir, { GITHUB_EVENT_NAME: "pull_request" });
    assert.equal(res.status, 0);
    assert.equal(res.output, "run=true");
  } finally {
    rmSync(nonGitDir, { recursive: true, force: true });
  }
});



