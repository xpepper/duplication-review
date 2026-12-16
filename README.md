# duplication-review

An agent skill that finds copy/paste clones touching a change and judges each group as a missing abstraction or acceptable repetition.

For every family of clones that touches your change, the agent opens the code, runs three fixed checks (`same rule`, `intent visible`, `call site clearer`), and rules **Extract** (naming the missing element and estimating the lines saved) or **Tolerate** (citing the failing check). The review leaves your files untouched unless you ask the agent to extract.

## Install

Install globally across your projects with [`npx skills`](https://github.com/vercel-labs/skills) (preferred):

```bash
npx skills add xpepper/duplication-review -g
```

Update an existing install with:

```bash
npx skills update duplication-review -g
```

Alternatively, install with the GitHub CLI:

```bash
gh skill install xpepper/duplication-review
```

Both installers pull from `main`.

Requires `git`, Node 22 or later (`node`, `npx`), and `gh` when reviewing a pull request by number.

Each `jscpd` run may take up to 60 seconds and is retried once if it times out. For a repository so large that one scan needs longer, set `CLONES_JSCPD_TIMEOUT_MS` to the limit in milliseconds.

## Usage

Run `/duplication-review` in Claude Code or Copilot CLI, including the non-interactive `claude -p` and `copilot -p`.

You can also ask for it in plain words ("is there any copy/paste in this branch?") or as part of another request, for example `/code-review main. Also, run a /duplication-review`. The description tells agents to leave the skill out of a general code review, but an agent decides from the wording, so it may occasionally start the skill when you did not ask for it.

To make the skill manual-only in Claude Code, add this to your `settings.json`. Agents can then no longer start it, and typing `/duplication-review` still works:

```json
{ "skillOverrides": { "duplication-review": "user-invocable-only" } }
```

Point it at uncommitted edits, a local branch, or a pull request number. For a pull request, the agent asks before checking out the PR branch and compares against its base branch.

Each family in the report looks like this:

```markdown
### calculateOrderTotal: Extract
Checks:
- same rule: yes (subtotal, tax, and shipping calculation, src/invoice.js:1-12, src/order.js:1-12)
- intent visible: yes (nothing distinguishes the fragments; whole fragment is the rule, src/order.js:1-12)
- call site clearer: yes (`calculateOrderTotal(items, taxRate)` replaces src/order.js:1-12)

Would have made this change easy because: invoice and order totals share the same subtotal, tax, and shipping rules.
Lives in: src/pricing.js · Lines: 24 now, about 14 after (estimate)
Clones:
- src/invoice.js:1-12 <> src/order.js:1-12 (introduced)
```

When you ask it to extract, the agent puts each extraction in its own refactor-only commit, runs the tests, and re-runs the scan to confirm that the clones are gone.

## How it works

A bundled script handles the mechanical work so every run starts from the same facts, and the agent handles the judgment.

```mermaid
flowchart TD
    subgraph script["1. Script (scripts/clones.mjs)"]
        A["Find changed line ranges from merge base"]
        B["Scan whole repo with jscpd in changed languages"]
        C["Group clones into families and label origins"]
        A --> B --> C
    end

    C -->|"Touched families"| D
    C -->|"Untouched families"| G

    subgraph agent["2. Agent (SKILL.md)"]
        D["Open every fragment and refine family boundaries"]
        E["Rule Extract or Tolerate for each family"]
        G["List largest bystanders as follow-ups"]
        D --> E
    end

    E --> R["Markdown review report"]
    G --> R
```

The script scans the whole repository, not just the diff, so it catches new code copied from existing files. It runs [jscpd](https://github.com/kucherenko/jscpd) only in the languages of the changed files, finds copies whose names changed (by syntax tree, and by a second scan with names normalized), honors the repository's own ignore rules and minimum clone sizes, and prints a JSON summary.

The agent opens every fragment in the touched families, merges two families when one element would retire both, or splits one when no single element fits all its fragments. It then runs the three checks to rule **Extract** or **Tolerate** on each family and lists the largest bystanders as follow-ups.

Read [How it works](docs/how-it-works.md) for the details on diff scoping, config handling, clone origins, family grouping, and limits.

## Related

Pairs with [code-refactor-review](https://github.com/xpepper/code-refactor-review), which covers the wider review lenses.

## Development

`scripts/clones.mjs` has no runtime dependencies. Run the test suite with:

```bash
node --test 'tests/*.test.mjs'
```

See [Development](docs/development.md) for test prerequisites, evals for the stability of the ruling, CI, bumping the pinned `jscpd` version, and semantic versioning rules.
