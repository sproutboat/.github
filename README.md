# Sproutboat shared GitHub files

Shared GitHub configuration for the `sproutboat` organization: the org profile
(`profile/README.md`), the media, and the shared policy check.

## Policy

One rules file, `policy/policy.jsonc`, is the source for the policy enforcer:
the CI job and the git hooks. There is no per-repo rules file; repo-specific
exceptions live under `repoExceptions` in the same file, keyed by `owner/name`
(the short repo name is also accepted). Host and guard rules are not kept in
this public repository.

### Files

- `policy/policy.jsonc`: every rule (commit trailers, author emails, em dash
  paths, no new `.py`, Bun pin, gitleaks allowlists, TypeScript toolchain and
  Effect rules).
- `policy/policy.ts`: the checker. Modes:
  - `--commit-msg <file>`: one commit message file (lefthook `commit-msg`).
  - `--staged`: staged diff and tree pins (lefthook `pre-commit`).
  - `--range <base>..<head>`: PR or push range, all checks (CI and
    lefthook `pre-push`).
  - `--tree`: every tracked file (report and audit runs).
  - Options: `--config <path>`, `--repo <owner/name>`, `--report-only`
    (prints findings and exits 0).
- `policy/install.ts`: the one install command per repo (package bin
  `sproutboat-policy`).
- `policy/policy.test.ts`, `policy/install.test.ts`: bun tests with pass and
  fail cases for each check.
- `.github/workflows/policy.yml`: the reusable `workflow_call` workflow.

### Checks

Each check is named and prints `file:line` or commit SHA findings, no fix
hints. A rejected email address or secret value is never printed; secret
findings show `file:line` and the gitleaks rule id only.

- `commit-trailers`: no `Co-Authored-By:` trailer and no `Generated with`
  line in commit messages in the range (and in `--commit-msg`).
- `commit-emails`: author and committer emails must be
  `@users.noreply.github.com` or an allowlisted bot (`noreply@github.com`,
  `github-actions[bot]`, `dependabot[bot]`, `*[bot]@users.noreply.github.com`).
  A rejected address is reported as "a non-noreply address" plus the commit
  SHA.
- `em-dash`: no U+2014 in added lines of changed files or in commit
  messages. Lockfiles are ignored. `sproutboat/site` allows a lone em dash in
  a table cell. `sproutboat/cli` allows test assertions that check output has
  no em dash.
- `python`: no new `.py` files; vendored paths are allowlisted globally and
  `sproutboat/sproutd` grandfathers its three legacy files.
- `bun-pin`: every `bun-version:` in `.github/workflows` (and action
  workflows) and any `packageManager` in `package.json` must match
  `bun.pin` (`1.4.5`).
- `secrets`: gitleaks `8.30.1` scans the PR range, staged diff or tree.
  `sproutboat/cli` allowlists vendored files, `src/*.test.ts` and
  `test/fixtures/`; a repo's own `.gitleaks.toml` is extended when present.

### TS stack rules

The `tsStack` section of `policy/policy.jsonc` holds the TypeScript toolchain
and Effect rules for `sproutboat/cli`, `sproutboat/cloud`,
`sproutboat/packages` and `sproutboat/ikada`. Unlike the other checks, these
failures include a fix-it message (for example "set oxlint to 1.97.0 in
package.json (repo pin)").

- `toolchain-pins`: root `package.json` must pin `typescript` 7.0.2 exact,
  `oxlint` and `@oxlint/plugins` 1.97.0, `oxfmt` 0.70.0 and `lefthook`
  2.1.14. Dated exceptions in `tsStack.pinExceptions`: packages oxlint and
  `@oxlint/plugins` until `sproutboat/packages#372` merges; cloud oxfmt until
  the one-commit cloud format change lands.
- `anti-slop`: the vendored plugin at `tools/oxlint/anti-slop` must have a
  `PROVENANCE.md` naming the upstream commit as a 40-character SHA, and the
  enabled anti-slop rule count may only go up. Floors on 15 Dec: cli 15,
  cloud 7, packages 15, ikada 15.
- `effect-imports`: no `effect`, `effect/*` or `@effect/*` imports outside
  cloud `infra/` and the Effect pilot module `dashboard/src/effect-island/`,
  and never in Porffor-compiled paths (`packages/runtime/src/**` and the
  sproutd prelude/transport inputs). The packages `emit` fixture under
  `packages/emit/test/fixtures/` is ignored because it bundles an Effect app
  on purpose. The failure names the reason: spike 026 (3 shims, F4, +99
  functions, 1.5 GB compile).
- `effect-versions`: cloud `infra/package.json` must match the fork: `effect`
  and `@effect/*` in 4.2.x, `alchemy` and `@alchemy.run/*` at
  `2.0.0-beta.88`.

### Local git hooks

`lefthook` runs the same script against the same shared `policy.jsonc`:

- `commit-msg`: `bun scripts/sproutboat-policy.ts --commit-msg {1}`
- `pre-commit`: `bun scripts/sproutboat-policy.ts --staged`
- `pre-push`: `bun scripts/sproutboat-policy.ts --range origin/main..HEAD`

`scripts/sproutboat-policy.ts` is a small generated launcher pinned to a
`policy/policy.ts` and `policy/policy.jsonc` commit SHA. On first use it
fetches both into `~/.cache/sproutboat-policy/<sha>/` from
`raw.githubusercontent.com`; after that it runs from the cache with no network
access. The cache key is the immutable SHA, so re-running install with a new
SHA picks up the new rules. gitleaks `8.30.1` must be on `PATH` for the
`secrets` hook; if it is missing the check fails with a clear finding.

The hooks work in private repos on the GitHub Free plan with no rulesets: they
reject the same things locally. In CI the same job still runs and shows a red
check even when no ruleset blocks the merge.

### CI

Caller workflow (written by the installer at `.github/workflows/policy.yml`):

```yaml
name: policy
on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
  push:
    branches: [main]
jobs:
  policy:
    uses: sproutboat/.github/.github/workflows/policy.yml@<40-char sha>
```

The caller pins the workflow to a commit SHA, not a branch. The reusable
workflow checks out the caller repo (`fetch-depth: 0`), checks out this repo's
`policy/` directory at `job.workflow_sha` (the same SHA the caller pinned),
sets up Bun, installs gitleaks `8.30.1` from the release tarball after
verifying its SHA-256 checksum, and runs `policy.ts --range <base>..<head>`.
Actions are pinned to commit SHAs (`actions/checkout` v7.0.1,
`oven-sh/setup-bun` v2.2.0). The workflow runs on draft pull requests too, so a
draft gets the check.

A public reusable workflow can be called from a private repository:
GitHub's "Access to reusable workflows" table lists `private` callers as able
to use `private` and `public` workflow repositories (and `public` callers
`public` only), provided the caller repo's Actions settings allow actions and
reusable workflows. This works on the Free plan; no org plan upgrade is needed
for the workflow to run and report a red or green check.
Reference: https://docs.github.com/en/actions/reference/workflows-and-actions/reusing-workflow-configurations

### Install in a repo

Run from the repo root, pinning the package checkout to a commit SHA and
passing the same SHA as `--ref`:

```sh
bunx --package github:sproutboat/.github#<sha> sproutboat-policy install --ref <sha>
```

`bun install.ts install --ref <sha>` run from a checkout of this repo works the
same way (`bun /path/to/.github/policy/install.ts install --ref <sha>`). The
package bin is `sproutboat-policy`; `--ref` must be a 40-character commit SHA.

The command writes or updates:

- `.github/workflows/policy.yml` (the caller above);
- `scripts/sproutboat-policy.ts` (the pinned local launcher);
- `lefthook.yml` entries for `commit-msg`, `pre-commit` and `pre-push`,
  preserving existing hooks and comments. Re-running is idempotent.

### Tests

```sh
bun test policy
```
