# rtfs

Read the fuckin' source. A tiny CLI to pull files, list, find, and search from
any public GitHub repo — straight from the shell. No server, no MCP, no
account. It hits the public GitHub API (`api.github.com`) and prints **pure
data to stdout** so you can pipe it.

```
denoland/deno ls --depth 100 | grep '\.rs$' | awk -F/ '{print NF, $0}' | sort -rn | head -1
# src/ops/fs/read_file.rs        (whatever the deepest one is)

ggml-org/llama.cpp grep reasoning_effort --path tools/server
ggml-org/llama.cpp cat src/llama.cpp --start 1200 --end 1300
```

## Why

When you need to read another project's source, `gh` isn't built for it and the
GitHub web UI is slow. `rtfs` is a handful of commands that behave like the
unix tools you'd expect — `ls`, `cat`, `find`, `grep` — but pointed at a remote
repo.

## Install

Needs [Deno](https://deno.com) (`curl -fsSL https://deno.land/install.sh | sh`).
Then either:

```sh
# run it in place
deno run --allow-net --allow-env --allow-read /path/to/rtfs-mcp/cli.ts <repo> ls

# or symlink it onto your PATH
ln -s /path/to/rtfs-mcp/rtfs ~/.local/bin/rtfs
```

## Usage

```
rtfs <repo> <command> [args] [options]

  rtfs <repo> ls    [dir] [--depth N]             list file paths (flat, one/line)
  rtfs <repo> cat   <path> [--start N] [--end N]  read a file (raw)
  rtfs <repo> find  <pattern>                     find file paths by name
  rtfs <repo> grep  <query> [--path P]            full-text code search (gh, then REST)
  rtfs <repo> head                                fetch the README
  rtfs help                                       this help
```

Command aliases (identical behavior): `ls`=`list`, `cat`=`read`, `grep`=`code`,
`head`=`readme`.

### Options

| flag | meaning |
| --- | --- |
| `--branch <ref>` | branch/tag/commit (default: the repo's default branch) |
| `--depth <n>`    | how deep `ls` goes (default 1) |
| `--start`/`--end` | line range for `cat` |
| `--path <P>`     | restrict `grep` to a subpath |
| `--chars <n>`    | max chars of *human* output (default 10,000) |
| `--json`         | print the raw result object (pipe to `jq`) — **never capped** |
| `-h`, `--help`   | help |

### Conventions

- **stdout is pure data.** One item per line. Notes and warnings go to **stderr**,
  so `rtfs … | grep …` is safe.
- `cat` prints **raw** file content (no line numbers) — pipe it to `grep -n` if
  you want them.
- `ls` prints **full paths** (pipe-able), not a tree.
- Human output is capped at `--chars` (default 10k, ~2–3k tokens) so a huge
  `cat`/`ls` can't eat an agent's context window. `--json` is unlimited — reading
  JSON raw is on you. Raise the cap with `--chars` when you want more.

### Examples

```sh
# deepest .rs file in deno
rtfs denoland/deno ls --depth 100 | grep '\.rs$' | awk -F/ '{print NF, $0}' | sort -rn | head -1

# find where a symbol lives, then read around it
rtfs ggml-org/llama.cpp grep reasoning_effort --path tools/server
rtfs ggml-org/llama.cpp cat src/server/server.cpp --start 500 --end 560

# locate a file by name, then read it as JSON
rtfs denoland/deno find cli
rtfs denoland/deno cat cli/main.ts --json | jq -r .content | grep -n 'TODO'

# any branch or tag
rtfs ggml-org/llama.cpp cat CMakeLists.txt --branch b1.35
```

## Notes

- `ls --depth 1` uses the cheap contents API (1 request); deeper listings fetch
  the full repo tree (2 requests) and are filtered locally.
- `grep` (code search) needs auth. It **prefers the `gh` CLI** (`gh search code`),
  which uses GitHub's better, more complete index; if `gh` is missing or fails it
  falls back to the legacy REST code-search API (needs `GITHUB_TOKEN`) and prints
  a note that results may be incomplete. `ls`/`cat`/`find`/`head` work
  unauthenticated (rate-limited to ~60/hr/IP).
- Auth: `gh auth login`, and/or `GITHUB_TOKEN` in your environment or a `.env`

## How it works

Three files: `github.ts` (a ~180-line GitHub API client), `cli.ts` (arg parsing,
the 5 commands, and formatting), and the `rtfs` wrapper. That's it.
