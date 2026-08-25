// rtfs — read the fuckin' source from the shell. A tiny CLI that pulls files,
// lists, finds, and searches from any public GitHub repo. No server, no MCP.
//
//   rtfs <repo> ls    [dir] [--depth N]             list file paths (flat, one/line)
//   rtfs <repo> cat   <path> [--start N] [--end N]  read a file (raw)
//   rtfs <repo> find  <pattern>                     find file paths by name
//   rtfs <repo> grep  <query> [--path P]            full-text code search (needs token)
//   rtfs <repo> head                                fetch the README
//
// stdout is pure data (pipe it); notes/warnings go to stderr. --json is never
// capped. Aliases: ls=list  cat=read  grep=code  head=readme.
// Requires Deno (https://deno.com). Run: deno run --allow-net --allow-env cli.ts ...
// (or just ./rtfs if you symlink it).

import {
  GitHubError,
  listDir,
  readRaw,
  readReadme,
  repoTree,
  resolveRepo,
  token,
} from "./github.ts";

// Deno doesn't auto-load .env — pull keys (e.g. GITHUB_TOKEN) from ./.env or the
// repo's .env into the environment, without clobbering anything already set.
function loadDotenv() {
  const candidates = [
    new URL("./.env", import.meta.url).pathname,
    Deno.cwd() + "/.env",
  ];
  for (const file of candidates) {
    let text: string;
    try {
      text = Deno.readTextFileSync(file);
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (m && Deno.env.get(m[1]) === undefined) {
        Deno.env.set(m[1], m[2].replace(/^(\"|')(.*)\1$/, "$2"));
      }
    }
  }
}
loadDotenv();

// ---- output caps ---------------------------------------------------------
// Human output is capped by DEFAULT_MAX_OUTPUT (override with RTFS_MAX_CHARS or
// --chars). --json is NEVER capped — if you read JSON raw, that's on you.
const DEFAULT_MAX_OUTPUT = 10_000; // chars (~2–3k tokens)
const MAX_FIND = 100; // find matches

function maxOutput(): number {
  const env = Deno.env.get("RTFS_MAX_CHARS");
  if (env) {
    const n = Number(env);
    if (Number.isInteger(n) && n > 0) return n;
  }
  return DEFAULT_MAX_OUTPUT;
}

// cap a list of lines to maxOutput() chars → [shownLines, extraCount]
function capLines(lines: string[], max = maxOutput()): [string[], number] {
  let out = "";
  let n = 0;
  for (const l of lines) {
    if (out.length + l.length + 1 > max) break;
    out += (n ? "\n" : "") + l;
    n++;
  }
  return [out.split("\n"), lines.length - n];
}

// ---- commands (return plain JSON-shaped objects) -------------------------

interface ListResult {
  repo: string;
  branch: string;
  path: string;
  files: string[];
  count: number;
  truncated: boolean;
}
interface ReadResult {
  repo: string;
  path: string;
  branch: string;
  url: string;
  total_lines: number;
  content: string;
  truncated: boolean;
}
interface FindResult {
  repo: string;
  branch: string;
  pattern: string;
  matches: string[];
  count: number;
  truncated: boolean;
}
interface GrepResult {
  repo: string;
  query: string;
  count: number;
  engine?: "gh" | "rest"; // which search answered (gh = better index)
  matches: { path: string; url: string; snippet: string }[];
}
interface HeadResult {
  repo: string;
  branch: string;
  text: string;
  truncated: boolean;
}

async function cmdList(
  repo: string,
  dir = "",
  o: Opts = { _: [], json: false },
): Promise<ListResult> {
  const info = await resolveRepo(repo);
  const depth = Math.max(o.depth ?? 1, 1);
  const branch = o.branch ?? info.defaultBranch;
  const dirC = dir.replace(/^\/+/, "");

  let entries: { path: string; type: "file" | "dir" }[];
  let truncated = false;
  if (depth === 1) {
    // cheap single-level listing (contents API)
    entries = (await listDir(info.fullName, dirC, branch)).map((e) => ({
      path: e.path,
      type: e.type,
    }));
  } else {
    const tree = await repoTree(info.fullName, branch);
    truncated = tree.truncated;
    entries = tree.entries;
  }

  const files = entries
    .filter((e) => e.type === "file")
    .map((e) => e.path)
    .filter((p) => !dirC || p === dirC || p.startsWith(dirC + "/"))
    .filter((p) => {
      const rel = dirC ? p.slice(dirC.length + 1) : p;
      return rel.split("/").length <= depth;
    })
    .sort();

  return {
    repo: info.fullName,
    branch,
    path: dirC,
    files,
    count: files.length,
    truncated,
  };
}

async function cmdCat(
  repo: string,
  path: string,
  o: Opts = { _: [], json: false },
): Promise<ReadResult> {
  const info = await resolveRepo(repo);
  const branch = o.branch ?? info.defaultBranch;
  const text = await readRaw(info.fullName, path, branch);
  if (text.includes("\u0000")) {
    throw new GitHubError(`"${path}" looks like a binary file`);
  }
  return {
    repo: info.fullName,
    path,
    branch,
    url: `https://github.com/${info.fullName}/blob/${branch}/${path}`,
    total_lines: text.split("\n").length,
    content: text, // full text — human output is capped below; --json is not
    truncated: false,
  };
}

async function cmdFind(
  repo: string,
  pattern: string,
  o: Opts = { _: [], json: false },
): Promise<FindResult> {
  const info = await resolveRepo(repo);
  const branch = o.branch ?? info.defaultBranch;
  const { entries, truncated } = await repoTree(info.fullName, branch);
  const needle = pattern.toLowerCase();
  const matches = entries
    .filter((e) => e.type === "file" && e.path.toLowerCase().includes(needle))
    .map((e) => e.path)
    .sort()
    .slice(0, MAX_FIND);
  return {
    repo: info.fullName,
    branch,
    pattern,
    matches,
    count: matches.length,
    truncated,
  };
}

async function cmdGrep(
  repo: string,
  query: string,
  o: Opts = { _: [], json: false },
): Promise<GrepResult> {
  const info = await resolveRepo(repo);

  // Prefer `gh search code` — it uses GitHub's better (Blackbird-backed) index
  // and is more complete than the legacy REST code search. If gh ran
  // successfully (even with zero matches), trust it. Only fall back to REST
  // when gh actually fails (uninstalled, unauthenticated, or errored).
  const gh = await grepViaGh(info, query, o);
  if (!gh.failed) return gh.result;

  const rest = await grepViaRest(info, query, o);
  if (rest) return rest;

  throw new GitHubError(
    `no code matches for "${query}" in ${info.fullName} ` +
      `(or search unavailable — is gh authenticated / GITHUB_TOKEN set?)`,
  );
}

// Search via the `gh` CLI. Returns { result } on success (even zero matches —
// that's a real answer), or { failed: true } when gh is unusable so the
// caller can fall back to the legacy REST index.
async function grepViaGh(
  info: { fullName: string; defaultBranch: string },
  query: string,
  o: Opts,
): Promise<{ result: GrepResult; failed: boolean }> {
  const fail = (): { result: GrepResult; failed: boolean } => ({
    result: {
      repo: info.fullName,
      query,
      count: 0,
      engine: "rest",
      matches: [],
    },
    failed: true,
  });
  const args = ["search", "code"];
  args.push(query);
  if (o.path) args.push(`path:"${o.path}"`); // scope to a directory
  args.push(
    "--repo",
    info.fullName,
    "--json",
    "path,textMatches,url",
    "--limit",
    "30",
  );
  let output: Deno.CommandOutput;
  try {
    const cmd = new Deno.Command("gh", {
      args,
      stdout: "piped",
      stderr: "piped",
      env: { ...Deno.env.toObject(), GH_PAGER: "" },
    });
    output = await cmd.output();
  } catch {
    return fail(); // gh not installed / not spawnable
  }
  if (!output.success) return fail(); // unauthenticated, no access, rate-limited, error
  const out = new TextDecoder().decode(output.stdout);
  let items: {
    path: string;
    textMatches?: { fragment?: string }[];
    url?: string;
  }[];
  try {
    items = JSON.parse(out);
  } catch {
    return fail();
  }
  if (!Array.isArray(items)) return fail();
  return {
    failed: false,
    result: {
      repo: info.fullName,
      query,
      engine: "gh",
      count: items.length, // may be 0 — a valid "no matches" answer
      matches: items.map((it) => ({
        path: it.path,
        url: it.url ??
          `https://github.com/${info.fullName}/blob/${info.defaultBranch}/${it.path}`,
        snippet: it.textMatches?.[0]?.fragment ?? "",
      })),
    },
  };
}

// Search via the legacy REST code-search API (requires a token). Returns null
// when no token is available (so the caller can surface a clear error).
async function grepViaRest(
  info: { fullName: string; defaultBranch: string },
  query: string,
  o: Opts,
): Promise<GrepResult | null> {
  const t = token();
  if (!t) return null; // no token → caller raises a clear error
  const q = [
    `repo:${info.fullName}`,
    query,
    o.path ? `path:"${o.path}"` : "",
    o.branch ? `branch:${o.branch}` : "",
  ]
    .filter(Boolean)
    .join(" ");
  const res = await fetch(
    `https://api.github.com/search/code?q=${encodeURIComponent(q)}&per_page=30`,
    {
      headers: {
        "User-Agent": "rtfs",
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${t}`,
      },
    },
  );
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new GitHubError(
      `GitHub code search ${res.status}: ${body.slice(0, 300)}`,
      res.status,
    );
  }
  const data = (await res.json()) as {
    items?: {
      path: string;
      repository?: { default_branch?: string };
      text_matches?: { fragment?: string }[];
    }[];
  };
  const items = data.items ?? [];
  return {
    repo: info.fullName,
    query,
    engine: "rest",
    count: items.length,
    matches: items.map((it) => {
      const ref = it.repository?.default_branch ?? info.defaultBranch;
      return {
        path: it.path,
        url: `https://github.com/${info.fullName}/blob/${ref}/${it.path}`,
        snippet: it.text_matches?.[0]?.fragment ?? "",
      };
    }),
  };
}

async function cmdHead(
  repo: string,
  o: Opts = { _: [], json: false },
): Promise<HeadResult> {
  const info = await resolveRepo(repo);
  const branch = o.branch ?? info.defaultBranch;
  const text = await readReadme(info.fullName, branch);
  return { repo: info.fullName, branch, text, truncated: false };
}

// ---- arg parsing ---------------------------------------------------------

interface Opts {
  _: string[];
  json: boolean;
  branch?: string;
  depth?: number;
  start?: number;
  end?: number;
  path?: string;
  chars?: number;
}

function parse(rest: string[]): Opts {
  const out: Opts = { _: [], json: false };
  const num = (key: string, val: string, min = 0) => {
    const n = Number(val);
    if (!Number.isInteger(n) || n < min) {
      throw new GitHubError(
        `--${key} expects an integer >= ${min}, got "${val}"`,
      );
    }
    return n;
  };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--help" || a === "-h") {
      console.log(USAGE);
      Deno.exit(0);
    }
    if (a === "--json") {
      out.json = true;
      continue;
    }
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const val = rest[++i];
      if (val === undefined) {
        throw new GitHubError(`missing value for --${key}`);
      }
      switch (key) {
        case "branch":
          out.branch = val;
          break;
        case "depth":
          out.depth = num(key, val, 1);
          break;
        case "start":
          out.start = num(key, val, 1);
          break;
        case "end":
          out.end = num(key, val, 1);
          break;
        case "chars":
          out.chars = num(key, val, 1);
          break;
        case "path":
          out.path = val;
          break;
        default:
          throw new GitHubError(`unknown option --${key}`);
      }
      continue;
    }
    out._.push(a);
  }
  return out;
}

// ---- usage ---------------------------------------------------------------

const USAGE = `rtfs — read the fuckin' source (GitHub, from the shell)

usage:  rtfs <repo> <command> [args] [options]

  rtfs <repo> ls    [dir] [--depth N]             list file paths (flat, one/line)
  rtfs <repo> cat   <path> [--start N] [--end N]  read a file (raw)
  rtfs <repo> find  <pattern>                     find file paths by name
  rtfs <repo> grep  <query> [--path P]            full-text code search
  rtfs <repo> head                                fetch the README
  rtfs help                                       this help

command aliases (identical behavior):
  ls = list     cat = read     grep = code     head = readme

options:
  --branch <ref>    branch/tag/commit (default: repo's default branch)
  --chars <n>       max chars of human output (default ${DEFAULT_MAX_OUTPUT}); --json is never capped
  --json            print the raw result object (pipe to jq)
  --help, -h        help

repo = 'owner/name' or a GitHub URL.
stdout = pure data (pipe it); notes go to stderr.
grep (code search) requires GITHUB_TOKEN.

examples:
  rtfs denoland/deno ls --depth 100 | grep '\\.rs$' | awk -F/ '{print NF, $0}' | sort -rn | head -1
  rtfs ggml-org/llama.cpp grep reasoning_effort --path tools/server
  rtfs ggml-org/llama.cpp cat src/foo.cpp --json | jq -r .content | grep -n TODO`;

const ALIASES: Record<string, string> = {
  list: "list",
  ls: "list",
  read: "cat",
  cat: "cat",
  find: "find",
  code: "grep",
  grep: "grep",
  readme: "head",
  head: "head",
};

// ---- dispatch ------------------------------------------------------------

const [repo, cmd, ...rest] = Deno.args;

if (
  repo === undefined || repo === "" || repo === "help" ||
  cmd === undefined || cmd === "help" || cmd === "-h" || cmd === "--help"
) {
  console.log(USAGE);
  Deno.exit(repo === undefined ? 1 : 0);
}

try {
  const o = parse(rest);
  if (o.chars !== undefined) Deno.env.set("RTFS_MAX_CHARS", String(o.chars));
  const note = (s: string) => console.error(s);

  const emit = <T>(r: T, human: (r: T) => void) => {
    if (o.json) console.log(JSON.stringify(r, null, 2));
    else human(r);
  };

  switch (ALIASES[cmd]) {
    case "list":
      emit(await cmdList(repo, o._[0] ?? "", o), (r: ListResult) => {
        const [shown, extra] = capLines(r.files);
        for (const p of shown) console.log(p);
        if (extra > 0) {
          note(`… ${extra} more paths (narrow dir, lower --depth, or --chars)`);
        }
        if (r.truncated) {
          note("⚠ repo tree is very large; listing may be incomplete");
        }
        if (r.count === 0) note(`no files under /${r.path || ""} in ${r.repo}`);
      });
      break;
    case "cat": {
      if (o._[0] === undefined) throw new GitHubError(`cat needs a path`);
      const r = await cmdCat(repo, o._[0], o);
      emit(r, (r: ReadResult) => {
        const lines = r.content.split("\n");
        const s = Math.min(o.start ?? 1, lines.length);
        const e = Math.min(o.end ?? lines.length, lines.length);
        const [shown, extra] = capLines(lines.slice(s - 1, e));
        console.log(shown.join("\n"));
        if (extra > 0) {
          note(
            `note: capped at ${maxOutput()} chars — raise with --chars, or --start/--end`,
          );
        }
      });
      break;
    }
    case "find": {
      if (o._[0] === undefined) throw new GitHubError(`find needs a pattern`);
      emit(await cmdFind(repo, o._[0], o), (r: FindResult) => {
        for (const m of r.matches) console.log(m);
        if (r.truncated) {
          note("⚠ repo tree is very large; matches may be incomplete");
        }
        if (r.count === 0) {
          note(`no files matching "${r.pattern}" in ${r.repo}`);
        }
      });
      break;
    }
    case "grep": {
      if (o._[0] === undefined) throw new GitHubError(`grep needs a query`);
      emit(await cmdGrep(repo, o._[0], o), (r: GrepResult) => {
        for (const m of r.matches) {
          console.log(m.path);
          if (m.snippet) {
            for (const l of m.snippet.split("\n")) console.log("  " + l);
          }
        }
        if (r.engine === "rest") {
          note(
            `note: searched via the legacy GitHub API (gh CLI unavailable) — results may be incomplete; for the full index install/` +
              `login gh and retry`,
          );
        }
        if (r.count === 0) {
          note(`no code matches for "${r.query}" in ${r.repo}`);
        }
      });
      break;
    }
    case "head":
      emit(await cmdHead(repo, o), (r: HeadResult) => {
        const [shown, extra] = capLines(r.text.split("\n"));
        console.log(shown.join("\n"));
        if (extra > 0) {
          note(
            `note: README capped at ${maxOutput()} chars — raise with --chars`,
          );
        }
      });
      break;
    default:
      throw new GitHubError(`unknown command "${cmd}"`);
  }
} catch (e) {
  const msg = e instanceof GitHubError
    ? e.message
    : e instanceof Error
    ? e.message
    : String(e);
  console.error(`error: ${msg}`);
  Deno.exit(1);
}
