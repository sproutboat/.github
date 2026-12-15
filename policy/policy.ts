#!/usr/bin/env bun
// Sproutboat policy checker. One script for CI, git hooks and local runs.
// Modes:
//   --commit-msg <file>     check one commit message file
//   --staged                check the staged diff and tree pins
//   --range <base>..<head>  check commits and diff in a PR or push range
//   --tree                  check every tracked file in the tree
// Options:
//   --config <path>         policy.jsonc (default: next to this script)
//   --repo <owner/name>     override repo detection (default: GITHUB_REPOSITORY or origin)
//   --report-only           print findings and exit 0

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

type Finding = {
  file?: string;
  line?: number;
  sha?: string;
  message: string;
};

type CheckResult = {
  name: string;
  findings: Finding[];
  note?: string;
};

type Mode =
  | { kind: "commit-msg"; file: string }
  | { kind: "staged" }
  | { kind: "range"; range: string }
  | { kind: "tree" };

type GitResult = { status: number; stdout: string; stderr: string };

const MAX_FINDINGS_PER_CHECK = 100;

function run(
  cmd: string,
  args: string[],
  cwd: string,
  env?: Record<string, string | undefined>,
): GitResult {
  const result = spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
    env: env ? { ...process.env, ...env } : process.env,
  });
  if (result.error) {
    return { status: 127, stdout: "", stderr: String(result.error.message ?? result.error) };
  }
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function git(args: string[], cwd: string): GitResult {
  return run("git", ["-c", "core.quotepath=false", ...args], cwd);
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function globToRegExp(pattern: string): RegExp {
  const glob = pattern.replace(/\\/g, "/");
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          out += "(?:.*/)?";
        } else {
          out += ".*";
        }
      } else {
        out += "[^/]*";
      }
    } else if (c === "?") {
      out += "[^/]";
    } else if (c === "{") {
      const end = glob.indexOf("}", i);
      if (end > i) {
        const parts = glob
          .slice(i + 1, end)
          .split(",")
          .map((part) => escapeRegex(part));
        out += `(?:${parts.join("|")})`;
        i = end;
      } else {
        out += "\\{";
      }
    } else {
      out += escapeRegex(c);
    }
  }
  if (!glob.includes("/")) out = `(?:.*/)?${out}`;
  return new RegExp(`^${out}$`);
}

function matchesAny(path: string, patterns: string[] | undefined): boolean {
  if (!patterns || patterns.length === 0) return false;
  return patterns.some((pattern) => globToRegExp(pattern).test(path));
}

function stripJsonc(text: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      out += c;
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === "\"") inString = false;
      continue;
    }
    if (c === "\"") {
      inString = true;
      out += c;
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      if (i < text.length) out += "\n";
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
      continue;
    }
    out += c;
  }
  // Remove trailing commas before } or ].
  return out.replace(/,(\s*[}\]])/g, "$1");
}

export function loadConfig(path: string): any {
  const text = readFileSync(path, "utf8");
  return JSON.parse(stripJsonc(text));
}

function repoException(config: any, section: string, repo: string): any {
  const table = config?.[section]?.repoExceptions ?? {};
  const short = repo.includes("/") ? repo.slice(repo.lastIndexOf("/") + 1) : repo;
  return table[repo] ?? table[short] ?? {};
}

function detectRepo(root: string, override?: string): string {
  if (override) return override;
  if (process.env.GITHUB_REPOSITORY) return process.env.GITHUB_REPOSITORY;
  const remote = git(["remote", "get-url", "origin"], root);
  if (remote.status === 0) {
    const url = remote.stdout.trim().replace(/\.git$/, "");
    const match = /github\.com[:/]([^/]+)\/([^/]+)$/.exec(url);
    if (match) return `${match[1]}/${match[2]}`;
  }
  return basename(root);
}

function isBinary(buffer: Buffer): boolean {
  const end = Math.min(buffer.length, 8000);
  for (let i = 0; i < end; i++) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

function lineNumberAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text[i] === "\n") line++;
  }
  return line;
}

function resolveRange(range: string, root: string): {
  base: string;
  head: string;
  diffFrom: string;
  display: string;
} {
  const match = /^(.+?)\.\.(.+)$/.exec(range);
  if (!match) throw new Error(`invalid range "${range}" (expected base..head)`);
  const rawBase = match[1];
  const rawHead = match[2] || "HEAD";
  const headResult = git(["rev-parse", "--verify", "--quiet", `${rawHead}^{commit}`], root);
  if (headResult.status !== 0) throw new Error(`cannot resolve range head "${rawHead}"`);
  const head = headResult.stdout.trim();

  let baseResult = git(["rev-parse", "--verify", "--quiet", `${rawBase}^{commit}`], root);
  let base = "";
  if (/^0+$/.test(rawBase) || baseResult.status !== 0) {
    const parent = git(["rev-parse", "--verify", "--quiet", `${head}^`], root);
    if (parent.status !== 0) return { base: "", head, diffFrom: "", display: range };
    base = parent.stdout.trim();
  } else {
    base = baseResult.stdout.trim();
  }

  let diffFrom = base;
  if (base) {
    const mergeBase = git(["merge-base", base, head], root);
    if (mergeBase.status === 0 && mergeBase.stdout.trim()) diffFrom = mergeBase.stdout.trim();
  }
  return { base, head, diffFrom, display: range };
}

function rangeCommits(base: string, head: string, root: string): string[] {
  if (!base) return [head];
  const log = git(["rev-list", "--reverse", `${base}..${head}`], root);
  if (log.status !== 0) return [];
  return log.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
}

function commitData(
  sha: string,
  root: string,
): { authorEmail: string; committerEmail: string; message: string } {
  const show = git(["show", "-s", "--format=%ae%x00%ce%x00%B", sha], root);
  if (show.status !== 0) return { authorEmail: "", committerEmail: "", message: "" };
  const first = show.stdout.indexOf("\0");
  const second = show.stdout.indexOf("\0", first + 1);
  return {
    authorEmail: show.stdout.slice(0, first).trim(),
    committerEmail: show.stdout.slice(first + 1, second).trim(),
    message: show.stdout.slice(second + 1),
  };
}

type AddedLine = { file: string; line: number; text: string };

function unquoteGitPath(path: string): string {
  if (path.startsWith("\"") && path.endsWith("\"")) {
    const body = path.slice(1, -1);
    try {
      return JSON.parse(`"${body.replace(/\\/g, "\\\\").replace(/\\\\"/g, "\\\"")}"`);
    } catch {
      return body;
    }
  }
  return path;
}

function diffAddedLines(diffArgs: string[], root: string): AddedLine[] {
  const result = git(
    [
      "diff",
      "--unified=0",
      "--no-color",
      "--no-ext-diff",
      "--diff-filter=ACMR",
      "--no-renames",
      ...diffArgs,
    ],
    root,
  );
  if (result.status !== 0) return [];
  const lines: AddedLine[] = [];
  let file: string | null = null;
  let newLine = 0;
  for (const raw of result.stdout.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      file = null;
      continue;
    }
    if (raw.startsWith("+++ ")) {
      let path = raw.slice(4).trim();
      if (path.startsWith("\"")) path = unquoteGitPath(path);
      if (path === "/dev/null") file = null;
      else if (path.startsWith("b/")) file = path.slice(2);
      else file = path;
      continue;
    }
    if (raw.startsWith("--- ")) continue;
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      newLine = Number(hunk[1]);
      continue;
    }
    if (!file) continue;
    if (raw.startsWith("+") && !raw.startsWith("+++")) {
      lines.push({ file, line: newLine, text: raw.slice(1) });
      newLine++;
    } else if (raw.startsWith("-") && !raw.startsWith("---")) {
      // Deleted line: no new line number.
    } else if (raw.startsWith(" ")) {
      newLine++;
    }
  }
  return lines;
}

function addedFiles(diffArgs: string[], root: string): string[] {
  const result = git(
    ["diff", "--name-status", "--diff-filter=A", "--no-renames", ...diffArgs],
    root,
  );
  if (result.status !== 0) return [];
  const files: string[] = [];
  for (const raw of result.stdout.split("\n")) {
    if (!raw.trim()) continue;
    const tab = raw.indexOf("\t");
    if (tab === -1) continue;
    files.push(unquoteGitPath(raw.slice(tab + 1).trim()));
  }
  return files;
}

function trackedFiles(root: string): string[] {
  const result = git(["ls-files", "-z"], root);
  if (result.status !== 0) return [];
  return result.stdout.split("\0").filter(Boolean);
}

function isAllowedEmail(email: string, config: any): boolean {
  const value = email.trim().toLowerCase();
  if (!value) return true;
  const commit = config?.commit ?? {};
  const suffixes: string[] = commit.allowedEmailSuffixes ?? [];
  const emails: string[] = (commit.allowedEmails ?? []).map((item: string) => item.toLowerCase());
  const patterns: string[] = commit.allowedEmailPatterns ?? [];
  if (emails.includes(value)) return true;
  if (suffixes.some((suffix) => value.endsWith(String(suffix).toLowerCase()))) return true;
  for (const pattern of patterns) {
    try {
      if (new RegExp(pattern, "i").test(value)) return true;
    } catch {
      // Ignore an invalid allow pattern; other allow rules still apply.
    }
  }
  return false;
}

function forbiddenLineMatchers(config: any): Array<{ name: string; pattern: RegExp }> {
  const entries = config?.commit?.forbiddenLines ?? [];
  return entries
    .map((entry: any) => {
      const name = typeof entry === "string" ? entry : String(entry.name ?? entry.pattern ?? "");
      const pattern = typeof entry === "string" ? entry : String(entry.pattern ?? "");
      try {
        return { name, pattern: new RegExp(pattern, "i") };
      } catch {
        return null;
      }
    })
    .filter(Boolean) as Array<{ name: string; pattern: RegExp }>;
}

function checkCommitLines(
  message: string,
  config: any,
  prefix: { sha?: string; file?: string },
  skipCommentLines: boolean,
): { trailers: Finding[]; emDash: Finding[] } {
  const trailers: Finding[] = [];
  const emDash: Finding[] = [];
  const matchers = forbiddenLineMatchers(config);
  const checkEmDash = config?.commit?.emDash !== false;
  const lines = message.split("\n");
  lines.forEach((line, index) => {
    if (skipCommentLines && /^\s*#/.test(line)) return;
    for (const matcher of matchers) {
      if (matcher.pattern.test(line)) {
        trailers.push({ ...prefix, line: index + 1, message: `forbidden commit line: ${matcher.name}` });
        break;
      }
    }
    if (checkEmDash && line.includes("\u2014")) {
      emDash.push({ ...prefix, line: index + 1, message: "commit message contains U+2014 (em dash)" });
    }
  });
  return { trailers, emDash };
}

function checkRangeCommits(
  shas: string[],
  root: string,
  config: any,
): { trailers: Finding[]; emails: Finding[]; emDash: Finding[] } {
  const trailers: Finding[] = [];
  const emails: Finding[] = [];
  const emDash: Finding[] = [];
  for (const sha of shas) {
    const data = commitData(sha, root);
    const lines = checkCommitLines(data.message, config, { sha }, false);
    trailers.push(...lines.trailers);
    emDash.push(...lines.emDash);
    if (!isAllowedEmail(data.authorEmail, config)) {
      emails.push({ sha, message: "author address is a non-noreply address" });
    }
    if (!isAllowedEmail(data.committerEmail, config)) {
      emails.push({ sha, message: "committer address is a non-noreply address" });
    }
  }
  return { trailers, emails, emDash };
}

function tableCellDashAllowed(line: string): boolean {
  const cells = line.split("|");
  const withDash = cells.filter((cell) => cell.includes("\u2014"));
  if (withDash.length === 0) return false;
  return withDash.every((cell) => cell.trim() === "\u2014");
}

function checkEmDashLines(
  lines: AddedLine[],
  config: any,
  repo: string,
  modeLabel: "added line" | "line",
): Finding[] {
  const emCfg = config?.emDash ?? {};
  const exception = repoException(config, "emDash", repo);
  const paths: string[] = exception.paths ?? emCfg.paths ?? ["**/*"];
  const ignorePaths: string[] = [...(emCfg.ignorePaths ?? []), ...(exception.ignorePaths ?? [])];
  const allowTableCells: boolean =
    exception.allowTableCells !== undefined ? exception.allowTableCells : Boolean(emCfg.allowTableCells);
  const allowLineMatchers: RegExp[] = (exception.allowLinePatterns ?? [])
    .map((source: string) => {
      try {
        return new RegExp(source);
      } catch {
        return null;
      }
    })
    .filter(Boolean) as RegExp[];
  const findings: Finding[] = [];
  for (const entry of lines) {
    if (!matchesAny(entry.file, paths)) continue;
    if (matchesAny(entry.file, ignorePaths)) continue;
    if (!entry.text.includes("\u2014")) continue;
    if (allowTableCells && tableCellDashAllowed(entry.text)) continue;
    if (allowLineMatchers.some((pattern) => pattern.test(entry.text))) continue;
    findings.push({
      file: entry.file,
      line: entry.line,
      message: `${modeLabel} contains U+2014 (em dash)`,
    });
  }
  return findings;
}

function treeLines(root: string, files: string[]): AddedLine[] {
  const lines: AddedLine[] = [];
  for (const file of files) {
    const full = join(root, file);
    let buffer: Buffer;
    try {
      buffer = readFileSync(full);
    } catch {
      continue;
    }
    if (isBinary(buffer)) continue;
    const text = buffer.toString("utf8");
    const split = text.split("\n");
    split.forEach((line, index) => {
      lines.push({ file, line: index + 1, text: line.replace(/\r$/, "") });
    });
  }
  return lines;
}

function checkPython(
  files: string[],
  treeMode: boolean,
  config: any,
  repo: string,
): Finding[] {
  const pyCfg = config?.python ?? {};
  const extensions: string[] = pyCfg.extensions ?? [".py"];
  const exception = repoException(config, "python", repo);
  const allowPaths: string[] = [...(pyCfg.allowPaths ?? []), ...(exception.allowPaths ?? [])];
  const findings: Finding[] = [];
  for (const file of files) {
    if (!extensions.some((ext) => file.endsWith(ext))) continue;
    if (matchesAny(file, allowPaths)) continue;
    findings.push({
      file,
      line: 1,
      message: treeMode ? "Python file not in allowlist (no new .py files)" : "new Python file (no new .py files)",
    });
  }
  return findings;
}

function checkBunPin(root: string, tracked: string[], config: any): Finding[] {
  const bunCfg = config?.bun ?? {};
  const pin: string | undefined = bunCfg.pin;
  if (!pin) return [];
  const findings: Finding[] = [];
  const workflowPaths: string[] = bunCfg.workflowPaths ?? [
    ".github/workflows/**/*.yml",
    ".github/workflows/**/*.yaml",
  ];
  const versionPattern = /^\s*(?:-\s*)?bun-version:\s*['"]?([^'"\s#]+)['"]?/;
  for (const file of tracked) {
    if (matchesAny(file, workflowPaths)) {
      let text = "";
      try {
        text = readFileSync(join(root, file), "utf8");
      } catch {
        continue;
      }
      text.split("\n").forEach((line, index) => {
        const match = versionPattern.exec(line);
        if (!match) return;
        const value = match[1];
        // A wrapper action forwards an input expression (`bun-version: ${{ inputs.bun-version }}`); the caller pins it.
        if (value.startsWith("${{")) return;
        if (value !== pin) {
          findings.push({
            file,
            line: index + 1,
            message: `bun-version ${value} does not match pinned ${pin}`,
          });
        }
      });
    }
    if (basename(file) === "package.json") {
      let text = "";
      try {
        text = readFileSync(join(root, file), "utf8");
      } catch {
        continue;
      }
      let parsed: any;
      try {
        parsed = JSON.parse(text);
      } catch {
        continue;
      }
      if (parsed && Object.prototype.hasOwnProperty.call(parsed, "packageManager")) {
        const value = String(parsed.packageManager);
        if (value !== `bun@${pin}`) {
          const index = text.indexOf("\"packageManager\"");
          findings.push({
            file,
            line: index >= 0 ? lineNumberAt(text, index) : 1,
            message: `packageManager ${value} does not match bun@${pin}`,
          });
        }
      } else if (bunCfg.requirePackageManager === true) {
        findings.push({
          file,
          line: 1,
          message: `packageManager field missing (expected bun@${pin})`,
        });
      }
    }
  }
  return findings;
}

function shortRepoName(repo: string): string {
  return repo.includes("/") ? repo.slice(repo.lastIndexOf("/") + 1) : repo;
}

function readJsonFile(root: string, file: string): { text: string; parsed: any } | null {
  try {
    const text = readFileSync(join(root, file), "utf8");
    const parsed = JSON.parse(text);
    return { text, parsed };
  } catch {
    return null;
  }
}

function manifestLine(text: string, dep: string): number {
  const index = text.indexOf(`"${dep}"`);
  return index >= 0 ? lineNumberAt(text, index) : 1;
}

function checkToolchainPins(
  root: string,
  repo: string,
  config: any,
): { findings: Finding[]; note?: string } {
  const tsCfg = config?.tsStack ?? {};
  const scope: string[] = tsCfg.repos ?? [];
  if (scope.length > 0 && !scope.includes(repo) && !scope.includes(shortRepoName(repo))) {
    return { findings: [], note: "not in TS stack scope" };
  }
  const pins: Record<string, string> = tsCfg.pins ?? {};
  const exceptionTable = tsCfg.pinExceptions ?? {};
  const exceptions = exceptionTable[repo] ?? exceptionTable[shortRepoName(repo)] ?? {};
  const manifest = "package.json";
  const data = readJsonFile(root, manifest);
  const findings: Finding[] = [];
  const applied: string[] = [];

  if (!data) {
    for (const [dep, expected] of Object.entries(pins)) {
      const exception = exceptions[dep];
      if (exception) {
        applied.push(`${dep} (until ${exception.until ?? "exception"})`);
        continue;
      }
      findings.push({
        file: manifest,
        line: 1,
        message: `package.json is missing; add "${dep}": "${expected}" to devDependencies in package.json (repo pin)`,
      });
    }
    return { findings, note: applied.length > 0 ? `exceptions: ${applied.join(", ")}` : undefined };
  }

  const deps = { ...(data.parsed.dependencies ?? {}), ...(data.parsed.devDependencies ?? {}) };
  for (const [dep, expected] of Object.entries(pins)) {
    const exception = exceptions[dep];
    const actual = deps[dep];
    if (exception) {
      if (String(actual) !== expected) {
        applied.push(`${dep} (until ${exception.until ?? "exception"})`);
      }
      continue;
    }
    if (actual === undefined) {
      findings.push({
        file: manifest,
        line: 1,
        message: `"${dep}" is missing; add "${dep}": "${expected}" to devDependencies in package.json (repo pin)`,
      });
    } else if (String(actual) !== expected) {
      findings.push({
        file: manifest,
        line: manifestLine(data.text, dep),
        message: `${dep} is ${JSON.stringify(actual)}; set ${dep} to ${expected} in package.json (repo pin)`,
      });
    }
  }
  return { findings, note: applied.length > 0 ? `exceptions: ${applied.join(", ")}` : undefined };
}

function ruleEnabled(value: any): boolean {
  if (Array.isArray(value)) {
    return value.length > 0 && value[0] !== "off" && value[0] !== 0 && value[0] !== false;
  }
  return value === "error" || value === "warn" || value === true || value === 2 || value === 1;
}

function countEnabledAntiSlop(
  root: string,
  configFile: string,
  prefix: string,
): { count: number; error?: "missing" | "invalid" } {
  let text = "";
  try {
    text = readFileSync(join(root, configFile), "utf8");
  } catch {
    return { count: 0, error: "missing" };
  }
  const names = new Set<string>();
  if (/\.jsonc?$/.test(configFile)) {
    let parsed: any;
    try {
      parsed = JSON.parse(stripJsonc(text));
    } catch {
      return { count: 0, error: "invalid" };
    }
    const rules = parsed?.rules ?? {};
    for (const [key, value] of Object.entries(rules)) {
      if (key.startsWith(prefix) && ruleEnabled(value)) names.add(key);
    }
    return { count: names.size };
  }
  const pattern = new RegExp(
    `["'](${escapeRegex(prefix)}[a-z0-9-]+)["']\\s*:\\s*(?:"(?:error|warn)"|2|true)`,
    "g",
  );
  for (const match of text.matchAll(pattern)) names.add(match[1]);
  return { count: names.size };
}

function checkAntiSlop(root: string, repo: string, config: any): Finding[] {
  const autoCfg = config?.tsStack?.antiSlop ?? {};
  const table = autoCfg.repos ?? {};
  const key = table[repo] ? repo : table[shortRepoName(repo)] ? shortRepoName(repo) : null;
  if (!key) return [];
  const repoCfg = table[key];
  const pluginPath: string = repoCfg.pluginPath ?? autoCfg.pluginPath ?? "tools/oxlint/anti-slop";
  const provenanceFile: string = autoCfg.provenanceFile ?? "PROVENANCE.md";
  const provenancePath = `${pluginPath}/${provenanceFile}`;
  const prefix: string = autoCfg.rulePrefix ?? "anti-slop/";
  const findings: Finding[] = [];

  if (!existsSync(join(root, pluginPath))) {
    findings.push({
      file: pluginPath,
      line: 1,
      message: `vendored anti-slop is missing; restore ${pluginPath} and ${provenancePath} (copy the vendored plugin from sproutboat/cli)`,
    });
  } else if (!existsSync(join(root, provenancePath))) {
    findings.push({
      file: provenancePath,
      line: 1,
      message: `add ${provenancePath} naming the upstream anti-slop commit (40-character SHA; copy it from sproutboat/cli)`,
    });
  } else {
    const text = readFileSync(join(root, provenancePath), "utf8");
    if (!/\b[0-9a-f]{40}\b/i.test(text)) {
      findings.push({
        file: provenancePath,
        line: 1,
        message: `add the upstream anti-slop commit SHA (40 hex characters) to ${provenancePath}; copy the Revision line from sproutboat/cli`,
      });
    }
  }

  const configFile: string | undefined = repoCfg.config;
  const minRules = Number(repoCfg.minRules ?? 0);
  if (!configFile) {
    findings.push({
      file: pluginPath,
      line: 1,
      message: `configure the oxlint config for ${key} in policy.jsonc antiSlop.repos; add a config path and a minimum enabled rule count`,
    });
  } else {
    const result = countEnabledAntiSlop(root, configFile, prefix);
    if (result.error === "missing") {
      findings.push({
        file: configFile,
        line: 1,
        message: `add ${configFile} with at least ${minRules} anti-slop rules enabled (repo floor)`,
      });
    } else if (result.error === "invalid") {
      findings.push({
        file: configFile,
        line: 1,
        message: `fix ${configFile} so it parses as JSON/JSONC and enables at least ${minRules} anti-slop rules (repo floor)`,
      });
    } else if (result.count < minRules) {
      const missing = minRules - result.count;
      findings.push({
        file: configFile,
        line: 1,
        message: `${result.count} anti-slop rules enabled, floor is ${minRules}; enable ${missing} more anti-slop rule${missing === 1 ? "" : "s"} in ${configFile} (the enabled count may only go up)`,
      });
    }
  }
  return findings;
}

function findEffectImports(content: string): Array<{ index: number; specifier: string }> {
  const imports: Array<{ index: number; specifier: string }> = [];
  const patterns = [
    /\bimport\s+(?:type\s+)?(?:[^"';]*?\bfrom\s+)?["']([^"']+)["']/g,
    /\bexport\s+(?:type\s+)?(?:\*|\{[^}]*\})\s+from\s+["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of content.matchAll(pattern)) {
      imports.push({ index: match.index ?? 0, specifier: match[1] });
    }
  }
  return imports;
}

function checkEffectImports(root: string, tracked: string[], repo: string, config: any): Finding[] {
  const effectCfg = config?.tsStack?.effect ?? {};
  const forbidden: string[] = effectCfg.forbiddenImports ?? ["effect", "@effect/"];
  if (forbidden.length === 0) return [];
  const allowedTable = effectCfg.allowedPaths ?? {};
  const allowed: string[] = allowedTable[repo] ?? allowedTable[shortRepoName(repo)] ?? [];
  const ignoredTable = effectCfg.ignoredPaths ?? {};
  const ignored: string[] = ignoredTable[repo] ?? ignoredTable[shortRepoName(repo)] ?? [];
  const porfforTable = effectCfg.porfforCompiledPaths ?? {};
  const porffor: string[] = porfforTable[repo] ?? porfforTable[shortRepoName(repo)] ?? [];
  const codeExtensions = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
  const findings: Finding[] = [];
  const seen = new Set<string>();
  for (const file of tracked) {
    if (!codeExtensions.some((ext) => file.endsWith(ext))) continue;
    if (matchesAny(file, ignored)) continue;
    let buffer: Buffer;
    try {
      buffer = readFileSync(join(root, file));
    } catch {
      continue;
    }
    if (isBinary(buffer)) continue;
    const content = buffer.toString("utf8");
    for (const entry of findEffectImports(content)) {
      const specifier = entry.specifier;
      const isForbidden = forbidden.some((pattern) =>
        pattern.endsWith("/")
          ? specifier.startsWith(pattern)
          : specifier === pattern || specifier.startsWith(`${pattern}/`),
      );
      if (!isForbidden) continue;
      const isPorffor = matchesAny(file, porffor);
      const isAllowed = !isPorffor && matchesAny(file, allowed);
      if (isAllowed) continue;
      const line = lineNumberAt(content, entry.index);
      const key = `${file}:${line}:${specifier}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const reason = "spike 026 (3 shims, F4, +99 functions, 1.5 GB compile)";
      const message = isPorffor
        ? `effect import "${specifier}" in Porffor-compiled code is forbidden: ${reason}; remove the effect import from ${file}`
        : `effect import "${specifier}" is forbidden: ${reason}; remove it from ${file} (effect is allowed only in cloud infra/ and the Effect pilot module dashboard/src/effect-island/)`;
      findings.push({ file, line, message });
    }
  }
  return findings;
}

function expectedVersionFix(expected: string): string {
  if (expected.includes("x")) {
    const prefix = expected.startsWith("~") ? "~" : "";
    return `${prefix}${expected.replace(/^[~^]/, "").replace(/\.x$/, ".0")}`;
  }
  return expected;
}

function versionMatches(actual: string, expected: string): boolean {
  if (!expected.includes("x")) return actual === expected;
  const core = expected.replace(/^[~^]/, "").replace(/x/g, "\\d+").replace(/\./g, "\\.");
  return new RegExp(`^[~^]?${core}$`).test(actual);
}

function checkEffectVersions(root: string, repo: string, config: any): Finding[] {
  const versions = config?.tsStack?.effect?.versions ?? {};
  const repoCfg = versions[repo] ?? versions[shortRepoName(repo)];
  if (!repoCfg) return [];
  const manifest: string = repoCfg.manifest ?? "infra/package.json";
  const ranges: Record<string, string> = repoCfg.ranges ?? {};
  const data = readJsonFile(root, manifest);
  if (!data) {
    const expected = ranges.effect ?? "~4.2.x";
    const alchemy = ranges.alchemy ?? "2.0.0-beta.88";
    return [
      {
        file: `${manifest}`,
        line: 1,
        message: `add ${manifest} with effect ${expected} and alchemy ${alchemy} to match the fork`,
      },
    ];
  }
  const deps = { ...(data.parsed.dependencies ?? {}), ...(data.parsed.devDependencies ?? {}) };
  const findings: Finding[] = [];
  const matchedRuleKeys = new Set<string>();
  for (const depName of Object.keys(deps)) {
    for (const [ruleKey, expected] of Object.entries(ranges)) {
      const matches = ruleKey.endsWith("/") ? depName.startsWith(ruleKey) : depName === ruleKey;
      if (!matches) continue;
      matchedRuleKeys.add(ruleKey);
      const actual = String(deps[depName]);
      if (!versionMatches(actual, expected)) {
        findings.push({
          file: manifest,
          line: manifestLine(data.text, depName),
          message: `${depName} is ${JSON.stringify(actual)}; set ${depName} to ${expectedVersionFix(expected)} in ${manifest} to match the fork`,
        });
      }
    }
  }
  for (const [ruleKey, expected] of Object.entries(ranges)) {
    if (ruleKey.endsWith("/")) continue;
    if (matchedRuleKeys.has(ruleKey)) continue;
    findings.push({
      file: manifest,
      line: 1,
      message: `"${ruleKey}" is missing; add "${ruleKey}": "${expectedVersionFix(expected)}" to dependencies in ${manifest} to match the fork`,
    });
  }
  return findings;
}

function checkSecrets(
  kind: "range" | "staged" | "tree",
  root: string,
  range: { base: string; head: string } | null,
  config: any,
  repo: string,
): { findings: Finding[]; note?: string } {
  const secretCfg = config?.secrets ?? {};
  const pin: string | undefined = secretCfg.gitleaksVersion;
  if (!pin) return { findings: [], note: "secrets check disabled" };
  const version = run("gitleaks", ["version"], root);
  if (version.status !== 0) {
    return {
      findings: [{ message: `gitleaks is not installed (pinned version ${pin})` }],
    };
  }
  const foundVersion = version.stdout.trim();
  if (foundVersion !== pin) {
    return {
      findings: [{ message: `gitleaks version ${foundVersion || "unknown"} does not match pinned ${pin}` }],
    };
  }
  const dir = mkdtempSync(join(tmpdir(), "sproutboat-policy-"));
  const reportPath = join(dir, "gitleaks.json");
  try {
    const exception = repoException(config, "secrets", repo);
    const allowPaths: string[] = [
      ...(secretCfg.allowPaths ?? []),
      ...(exception.allowPaths ?? []),
    ];
    const allowRegexes: string[] = [
      ...(secretCfg.allowRegexes ?? []),
      ...(exception.allowRegexes ?? []),
    ];
    let configArgs: string[] = [];
    const repoToml = join(root, ".gitleaks.toml");
    if (allowPaths.length > 0 || allowRegexes.length > 0) {
      const lines: string[] = ['title = "sproutboat-policy"', "[extend]"];
      if (existsSync(repoToml)) {
        lines.push(`path = ${JSON.stringify(repoToml)}`);
      } else {
        lines.push("useDefault = true");
      }
      lines.push("", "[allowlist]");
      if (allowPaths.length > 0) {
        lines.push(`paths = [${allowPaths.map((item) => `'''${item.replace(/'''/g, "")}'''`).join(", ")}]`);
      }
      if (allowRegexes.length > 0) {
        lines.push(`regexes = [${allowRegexes.map((item) => `'''${item.replace(/'''/g, "")}'''`).join(", ")}]`);
      }
      const generatedConfig = join(dir, "gitleaks.toml");
      writeFileSync(generatedConfig, `${lines.join("\n")}\n`);
      configArgs = ["--config", generatedConfig];
    } else if (existsSync(repoToml)) {
      configArgs = ["--config", repoToml];
    }
    const baseArgs = [
      "--redact",
      "--no-banner",
      "--no-color",
      "--exit-code",
      "0",
      "--report-format",
      "json",
      "--report-path",
      reportPath,
      ...configArgs,
    ];
    let result: GitResult;
    if (kind === "range" && range?.base) {
      result = run(
        "gitleaks",
        ["git", ...baseArgs, "--log-opts", `${range.base}..${range.head}`, root],
        root,
      );
    } else if (kind === "range") {
      result = run(
        "gitleaks",
        ["git", ...baseArgs, "--log-opts", "-1", root],
        root,
      );
    } else if (kind === "staged") {
      result = run("gitleaks", ["git", "--pre-commit", "--staged", ...baseArgs, root], root);
    } else {
      result = run("gitleaks", ["dir", ...baseArgs, root], root);
    }
    let entries: any[] = [];
    if (existsSync(reportPath)) {
      try {
        const text = readFileSync(reportPath, "utf8");
        const parsed = JSON.parse(text);
        if (Array.isArray(parsed)) entries = parsed;
      } catch {
        // Treated as a tool error below.
      }
    }
    if (entries.length === 0 && result.status !== 0) {
      return {
        findings: [
          {
            message: `gitleaks failed to run (exit ${result.status}): ${result.stderr.trim().split("\n")[0] || "no report"}`,
          },
        ],
      };
    }
    const findings: Finding[] = [];
    const seen = new Set<string>();
    for (const entry of entries) {
      let file = String(entry.File ?? entry.file ?? "");
      if (file.startsWith(root + "/")) file = file.slice(root.length + 1);
      const line = Number(entry.StartLine ?? entry.startLine ?? 1) || 1;
      const rule = String(entry.RuleID ?? entry.ruleId ?? "secret");
      const key = `${file}:${line}:${rule}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push({
        file: file || undefined,
        line,
        message: `secret detected (rule ${rule})`,
      });
    }
    return { findings };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function parseArgs(argv: string[]): {
  mode: Mode;
  configPath?: string;
  repo?: string;
  reportOnly: boolean;
} {
  let mode: Mode | null = null;
  let configPath: string | undefined;
  let repo: string | undefined;
  let reportOnly = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--commit-msg") {
      const file = argv[++i];
      if (!file) throw new Error("--commit-msg needs a file path");
      mode = { kind: "commit-msg", file };
    } else if (arg === "--staged") {
      mode = { kind: "staged" };
    } else if (arg === "--range") {
      const range = argv[++i];
      if (!range) throw new Error("--range needs base..head");
      mode = { kind: "range", range };
    } else if (arg === "--tree") {
      mode = { kind: "tree" };
    } else if (arg === "--config") {
      configPath = argv[++i];
      if (!configPath) throw new Error("--config needs a path");
    } else if (arg === "--repo") {
      repo = argv[++i];
      if (!repo) throw new Error("--repo needs owner/name");
    } else if (arg === "--report-only") {
      reportOnly = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (!mode) {
    throw new Error(
      "usage: policy.ts (--commit-msg <file> | --staged | --range <base>..<head> | --tree) [--config <path>] [--repo <owner/name>] [--report-only]",
    );
  }
  return { mode, configPath, repo, reportOnly };
}

function check(
  name: string,
  findings: Finding[],
  note?: string,
): CheckResult {
  return { name, findings, note };
}

function formatFinding(finding: Finding): string {
  if (finding.file) return `${finding.file}:${finding.line ?? 1}: ${finding.message}`;
  if (finding.sha) {
    return finding.line !== undefined
      ? `${finding.sha}:${finding.line}: ${finding.message}`
      : `${finding.sha}: ${finding.message}`;
  }
  return finding.message;
}

function printReport(
  modeLabel: string,
  repo: string,
  checks: CheckResult[],
  reportOnly: boolean,
): number {
  const lines: string[] = [`[policy] repo=${repo} mode=${modeLabel}`];
  for (const entry of checks) {
    if (entry.findings.length === 0) {
      lines.push(`PASS ${entry.name}${entry.note ? ` (${entry.note})` : ""}`);
      continue;
    }
    lines.push(
      `FAIL ${entry.name} (${entry.findings.length} finding${entry.findings.length === 1 ? "" : "s"})${entry.note ? ` [${entry.note}]` : ""}`,
    );
    const shown = entry.findings.slice(0, MAX_FINDINGS_PER_CHECK);
    for (const finding of shown) lines.push(`  ${formatFinding(finding)}`);
    if (entry.findings.length > shown.length) {
      lines.push(`  ... and ${entry.findings.length - shown.length} more`);
    }
  }
  const failed = checks.filter((entry) => entry.findings.length > 0).length;
  const passed = checks.length - failed;
  const suffix = reportOnly ? " Report only; exit 0." : "";
  lines.push(`[policy] ${failed} failed, ${passed} passed.${suffix}`);
  console.log(lines.join("\n"));
  return failed > 0 && !reportOnly ? 1 : 0;
}

function main(): number {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`[policy] ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
  const { mode, configPath, repo: repoArg, reportOnly } = parsed;
  const resolvedConfigPath =
    configPath ?? process.env.SPROUTBOAT_POLICY_CONFIG ?? join(import.meta.dir, "policy.jsonc");
  let config: any;
  try {
    config = loadConfig(resolvedConfigPath);
  } catch (error) {
    console.error(
      `[policy] cannot read config ${resolvedConfigPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 2;
  }

  if (mode.kind === "commit-msg") {
    let message = "";
    try {
      message = readFileSync(mode.file, "utf8");
    } catch (error) {
      console.error(
        `[policy] cannot read commit message ${mode.file}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return 2;
    }
    const result = checkCommitLines(message, config, { file: mode.file }, true);
    const checks = [
      check("commit-trailers", result.trailers),
      check("em-dash", result.emDash),
    ];
    return printReport("commit-msg", "local", checks, reportOnly);
  }

  const cwd = process.cwd();
  const rootResult = git(["rev-parse", "--show-toplevel"], cwd);
  if (rootResult.status !== 0) {
    console.error("[policy] not inside a git repository");
    return 2;
  }
  const root = rootResult.stdout.trim();
  const repo = detectRepo(root, repoArg);
  const tracked = trackedFiles(root);
  const checks: CheckResult[] = [];
  let modeLabel = "";
  let diffArgs: string[] = [];
  let commitShas: string[] = [];
  let resolvedRange: { base: string; head: string; diffFrom: string; display: string } | null = null;
  let treeScanLines: AddedLine[] | null = null;

  if (mode.kind === "range") {
    try {
      resolvedRange = resolveRange(mode.range, root);
    } catch (error) {
      console.error(`[policy] ${error instanceof Error ? error.message : String(error)}`);
      return 2;
    }
    modeLabel = resolvedRange.display;
    diffArgs = resolvedRange.diffFrom ? [resolvedRange.diffFrom, resolvedRange.head] : [];
    commitShas = rangeCommits(resolvedRange.base, resolvedRange.head, root);
  } else if (mode.kind === "staged") {
    modeLabel = "staged";
    diffArgs = ["--cached"];
  } else {
    modeLabel = "tree";
  }

  if (mode.kind === "range") {
    const commits = checkRangeCommits(commitShas, root, config);
    checks.push(check("commit-trailers", commits.trailers));
    checks.push(check("commit-emails", commits.emails));
    const added = diffAddedLines(diffArgs, root);
    const emFindings = [...commits.emDash, ...checkEmDashLines(added, config, repo, "added line")];
    checks.push(check("em-dash", emFindings));
    const addedPy = addedFiles(diffArgs, root);
    checks.push(check("python", checkPython(addedPy, false, config, repo)));
  } else if (mode.kind === "staged") {
    const added = diffAddedLines(diffArgs, root);
    checks.push(check("em-dash", checkEmDashLines(added, config, repo, "added line")));
    const addedPy = addedFiles(diffArgs, root);
    checks.push(check("python", checkPython(addedPy, false, config, repo)));
  } else {
    treeScanLines = treeLines(root, tracked);
    checks.push(check("em-dash", checkEmDashLines(treeScanLines, config, repo, "line")));
    checks.push(check("python", checkPython(tracked, true, config, repo)));
  }

  checks.push(check("bun-pin", checkBunPin(root, tracked, config)));

  const toolchainPins = checkToolchainPins(root, repo, config);
  checks.push(check("toolchain-pins", toolchainPins.findings, toolchainPins.note));
  checks.push(check("anti-slop", checkAntiSlop(root, repo, config)));
  checks.push(check("effect-imports", checkEffectImports(root, tracked, repo, config)));
  checks.push(check("effect-versions", checkEffectVersions(root, repo, config)));

  let secretsCheck: CheckResult;
  if (mode.kind === "range") {
    secretsCheck = check(
      "secrets",
      checkSecrets("range", root, resolvedRange, config, repo).findings,
    );
  } else if (mode.kind === "staged") {
    secretsCheck = check("secrets", checkSecrets("staged", root, null, config, repo).findings);
  } else {
    secretsCheck = check("secrets", checkSecrets("tree", root, null, config, repo).findings);
  }
  checks.push(secretsCheck);

  return printReport(modeLabel, repo, checks, reportOnly);
}

if (import.meta.main) {
  process.exit(main());
}
