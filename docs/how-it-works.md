# How duplication-review works

`duplication-review` separates mechanical clone detection from design judgment. A zero-dependency Node script ([scripts/clones.mjs](../scripts/clones.mjs)) collects repeatable evidence from git and a pinned release of [jscpd](https://github.com/kucherenko/jscpd). The agent then follows [SKILL.md](../SKILL.md) to read the code and decide what deserves an abstraction.

## 1. Scoping the change

Before scanning any files, the script resolves a base commit. When given `--base <ref>` (as the skill does for a pull request), it uses that ref; otherwise it tries `refs/remotes/origin/HEAD`, `origin/main`, `origin/master`, `main`, and `master` in order. It computes `git merge-base HEAD <ref>` from the first ref that exists, so commits landed on the base branch after you branched stay out of your diff.

Next, the script runs `git diff -U0` from the merge base to the working tree, capturing committed, staged, and unstaged edits. It adds untracked non-ignored files from `git ls-files --others --exclude-standard` with every line marked as changed. Because a pure deletion leaves no lines on disk, the script records it as the gap between the two adjacent lines that remain; a clone touches that deletion only when it spans across the gap.

## 2. Scanning with jscpd

The script runs a pinned `jscpd` release through `npx` (`JSCPD_VERSION` in [scripts/clones.mjs](../scripts/clones.mjs)) up to four times, and retries a run once if it times out (see below). First, a format probe runs `jscpd` on only the changed files that exist on disk (with `--min-lines 1 --min-tokens 1`) so `jscpd` names their language formats. Those names include the languages of blocks inside a file, and `--format` rejects some of them, such as `text` for a Markdown code block with no language and `html` for a Vue, Svelte or Astro template. When the probe names at least one format, the script runs `jscpd --list` (without the repository's config, which it does not read) and keeps only the names that appear there. A scan in the format of the file itself (`markdown`, `vue`) already covers those blocks, and `clones[].format` keeps the name that `jscpd` reports for a clone inside one, so `summary.formats` lists only the formats passed to `--format`. If the probe names no format, the script does not run `jscpd --list`. If none of the names remain, or none match a format that `jscpd` knows, the script skips both scans and emits an empty summary, which tells the skill to stop. Neither the probe nor the `--list` call counts as a scan, so the two runs that follow are the first scan and the second scan, as in [SKILL.md](../SKILL.md).

Each `jscpd` run has a time limit of 60 seconds, which `CLONES_JSCPD_TIMEOUT_MS` overrides with a positive whole number of milliseconds. With npm 12, `npx` checks the npm registry on every call, even when the pinned release is cached, and a stalled connection would otherwise hang the review with no end. A stall usually clears on a fresh attempt, so a run that times out is tried once more with the same limit. If the second try also times out, the review fails with a message that names the variable. Raise it for a repository so large that one scan needs more than a minute. Any other failure fails at once, without a retry. An invalid value of the variable fails the review before `jscpd` runs.

In the first scan, the script scans the whole repository (`.`) for those formats with `--similarity --max-gap-lines 3`. Scanning the whole tree catches code copied from untouched files elsewhere in the repository, and `--similarity` adds clones of kind `similar` in two ways, which `jscpd` names in each clone's `method`: `ast` for structural copies whose local names or literals differ, and `gap` for token clones merged across a short run of lines that differ. `--max-gap-lines 3` bounds that run only loosely: with `jscpd` 5.4.3, four differing lines on each side still merge into one `gap` clone, and eight inserted lines do not. The statistics of this scan are the summary's `totals`, whose `kinds` name the clone kinds they count: `exact` and `similar`.

In the second scan, the script scans the whole repository again with `--ignore-identifiers=consistent --kind renamed`, for clones of kind `renamed`: code that matches token for token once each name on one side stands for one name on the other. Literals still have to match. This scan finds renamed copies where structural matching does not look: in test files, outside whole functions, and in languages whose syntax trees `jscpd` does not compare, such as Lua. With names normalized, `jscpd` pairs each copy with one anchor, so a renamed copy that sorts first would take the place of an exact pair whose whole range it matches. That is why the renamed clones come from a scan of their own, and why the script adds only the ones that the first scan did not report. A renamed clone repeats a clone of the first scan when, on each side, the two ranges share at least half of the longer one, and that clone's side is touched whenever the renamed side is. So a renamed clone that spans more than about twice the clone it overlaps stays, and so does one that touches the change where the clone it overlaps does not, so that the change keeps its family. The summary counts the renamed clones it adds in `renamed.clones`, so the clones in families and bystanders add up to `totals.clones` plus `renamed.clones`. The script also gives this scan `--max-gap-lines 0`, because a gap setting in the repository's config would merge renamed clones into `similar` ones, which `--kind renamed` then drops.

Reports land in `<git-dir>/jscpd-out` (`jscpd-report.json` and `renamed-report.json`), leaving the working tree clean. In a linked git worktree, `<git-dir>` sits inside the main repository's `.git` directory, outside the worktree checkout.

### Repository jscpd configuration

When the repository already configures `jscpd`, the script discovers the config in `jscpd`'s own precedence order:

1. `.jscpd.json`
2. `.config/jscpd.json`
3. `.config/.jscpd.json`
4. The `jscpd` key in `package.json`

The script keeps project settings such as `ignore` globs and `minLines` or `minTokens` thresholds. Before invoking `jscpd`, it writes a copy to `<git-dir>/jscpd-out/config.json` without settings that would break or distort this review (`STRIPPED_CONFIG_KEYS`), then passes `--config` so `jscpd` ignores the unsanitized file:

| Stripped settings | Why the script removes them |
| --- | --- |
| `threshold`, `exitCode` / `exit-code`, `failOnNewClones` / `fail-on-new-clones`, `failOnEmpty` / `fail-on-empty` | These CI gates make `jscpd` exit non-zero, which would abort the scan before the script reads the report. |
| `baseline`, `baselineFromRef` / `baseline-from-ref` | Comparing against a baseline fails when the ref or file is missing and scans a second tree unnecessarily. The script already derives clone origin from the git diff. |
| `absolute` | Absolute file paths match none of the repo-relative paths from `git diff`, which would turn every touched family into a bystander. |
| `semantic`, `deadCode` / `dead-code`, `kind` | `semantic` fails without a downloaded embedding model, `deadCode` writes a dead-code report instead of a clone report, and `kind` filters out other clone kinds (or fails the scan if its value is not a list). |
| `history`, `historySince` / `history-since` | History mode rescans past commits in temporary worktrees, which slows every scan, and it fails when the range or date selects no commits. The script reads none of the history it adds to the report. |
| `ignoreIdentifiers` / `ignore-identifiers`, `ignoreLiterals` / `ignore-literals`, `ignoreAnnotations` / `ignore-annotations` | `jscpd` then matches code after normalizing names, literals or decorators, and an exact pair can give way to normalized ones, as explained above for the second scan. The summary would lose its strongest evidence. |
| `maxGapLines` / `max-gap-lines` | Both clone scans set their own gap with `--max-gap-lines`, which overrides the setting. A file that spells it both ways fails the scan with a `duplicate field` error. |
| `reportName` / `report-name` | The format probe and both clone scans name their reports with `--report-name`, which overrides the setting. A file that spells it both ways fails the scan with a `duplicate field` error. |

`jscpd` parses a file given with `--config` strictly, and the script passes the sanitized copy that way. So a value of the wrong type in the repository's config, such as `{"minLines": "x"}`, fails the review, although `jscpd` run on its own only warns about it and goes on scanning. The error names the repository's config file and the bad value, but not the field. To find the field, run `npx jscpd@<JSCPD_VERSION> .` in the repository and read its `invalid value for '...'` warning. Then fix the value in the repository's config and run the review again.

## 3. Clone origins

For each duplicate pair that `jscpd` reports, the script checks both sides against the changed line ranges and assigns an `origin`:

| Origin | Rule | How the agent uses it |
| --- | --- | --- |
| `introduced` | The change added or modified at least half the lines of one side. | Flags duplication introduced by this change. |
| `pre-existing-edited` | At least one side overlaps a changed range (or straddles a deletion), but the change wrote less than half of either side. | Prompts the agent to check whether the other copy needs the same edit. |
| `pre-existing` | Neither side overlaps the diff. | Appears on untouched clones inside a larger touched family (bystanders report only a clone count). |

## 4. Candidate families and bystanders

`jscpd` pairs every copy with one anchor, so a four-way copy arrives as three separate pairs, and line ranges for one copy can shift by a few lines across pairs. To rebuild each group, the script runs two union-find passes. First, it merges two clone sides in the same file into one fragment whenever they share at least half the lines of the shorter side, widening the fragment to cover all merged sides and marking it `touched` if any side overlaps the diff. Second, it treats every clone as an edge between its two fragments, so each connected component becomes a candidate family sorted largest first by `duplicatedLines` (the sum of its fragments' line counts).

Families with at least one `touched` fragment go into `families` for the agent to review. Families that the change does not touch go into `bystanders`, summarized as a family `count`, a total `clones` count, and the five `largest` families. To keep the summary small when bystanders have many clones, each entry in `bystanders.largest` keeps `lines`, `duplicatedLines`, and `fragments`, and replaces its `clones` list with the integer count of clones in that family. The clone counts across `families` and `bystanders.clones` still add up to `totals.clones` plus `renamed.clones`, and each bystander's individual clones remain in the raw `jscpd` reports. Because the half-overlap rule is transitive, overlapping copies in one file can chain together or collapse a self-overlapping clone into one wide fragment; the agent inspects the code and splits those families.

## 5. Agent judgment and report

Starting from the JSON summary, the agent opens every fragment in `families` and asks of each family: *what element, had it existed, would have made this change easy?* It merges two families when one shared element would retire both, and splits a family when no single element fits all its fragments.

For each family, the agent sketches a candidate element first and answers three fixed checks before writing any report entry:

1. **`same rule`**: the fragments state one rule or fact where changing one without the others would be a bug (in tests, silently stopping a test from exercising a valid case). Matching domain logic and rule values in the same domain counts as evidence even when local names or incidental labels differ; signature changes, code shape, and hypothetical future copies do not count.
2. **`intent visible`**: after reading the whole function or test around each fragment, the values and steps that distinguish each site or explain its expected result remain readable at the call site.
3. **`call site clearer`**: call sites read at least as clearly with the element named (fewer lines alone is no reason to extract).

The agent rules **Extract** only when all three checks answer `yes`, and **Tolerate** when any answers `no` (including uncertain or unsupported checks), with no conditional or hedged rulings.

The report prints **Extract** entries first, ordered by `duplicatedLines`, followed by **Tolerate** entries, the largest bystanders as follow-ups, and whole-repository totals. Both `Extract` and `Tolerate` entries print a three-bullet `Checks:` block with `file:line` evidence and a `Clones:` list; `Extract` entries also name the element in the repository's domain terms, explain why it would have made the change easy, propose where it should live, and estimate the lines after extraction. The raw `jscpd` reports stay at `<git-dir>/jscpd-out/jscpd-report.json` and `renamed-report.json` if the agent needs a detail omitted from the summary. Unless you ask for extractions, the agent leaves the working tree unchanged; when asked, it puts each extraction in its own refactor-only commit, runs the tests, and re-runs the script to confirm that the clones are gone.

## Limits

- `jscpd` detects repeated token structure and misses the same intent written in different ways.
- Unless a repository configures a lower limit, `jscpd` ignores clones shorter than 5 lines or 50 tokens.
- `jscpd` excludes test files from the structural (`ast`) matching of `--similarity`. In test files, the renamed scan still finds copies whose names changed, and gap merging finds copies with a short run of differing lines.
- The renamed scan normalizes names, not literals. A copy whose literals changed in many places is found only by structural matching, so only as a whole function outside test files.
- Finding no clones does not prove that no duplicated logic exists.
