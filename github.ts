// GitHub API + repo helpers for rtfs-mcp.
// No local state, no config files: the token comes from the GITHUB_TOKEN env var.

const API = "https://api.github.com";
const RAW = "https://raw.githubusercontent.com";

export function token(): string | undefined {
  return Deno.env.get("GITHUB_TOKEN") ?? Deno.env.get("GITHUB_PAT");
}

export class GitHubError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = "GitHubError";
  }
}

export interface RepoInfo {
  fullName: string;
  defaultBranch: string;
  description: string | null;
  sizeKb: number;
  isPrivate: boolean;
}

export interface TreeEntry {
  path: string;
  type: "file" | "dir";
}

// Minimal shapes of the GitHub API responses we consume (untyped at the boundary).
interface RepoResponse {
  full_name: string;
  default_branch: string;
  description: string | null;
  size?: number;
  private?: boolean;
}

interface ContentEntry {
  name: string;
  type: "file" | "dir" | "symlink";
}

interface ContentFile extends ContentEntry {
  encoding?: string;
  content?: string;
}

interface CommitResponse {
  commit?: { tree?: { sha: string } };
}

interface TreeResponse {
  tree?: { path: string; type: string }[];
  truncated?: boolean;
}

function baseHeaders(
  accept = "application/vnd.github+json",
): Record<string, string> {
  const h: Record<string, string> = {
    "User-Agent": "rtfs-mcp",
    Accept: accept,
  };
  const t = token();
  if (t) h.Authorization = `Bearer ${t}`;
  return h;
}

/** Accept 'owner/name' or a GitHub URL; return owner + name. */
export function parseRepo(input: string): { owner: string; name: string } {
  let s = input.trim();
  // A leading segment containing a dot is a host (github.com/..., www....), not an owner
  const isUrl = /^https?:\/\//i.test(s) || /^www\./i.test(s) ||
    /^\S+\.\S+\//.test(s);
  if (isUrl) {
    s = s.replace(/^https?:\/\//i, "").replace(/^www\./i, "").replace(
      /^[^/]+\//,
      "",
    );
  }
  // Drop trailing path (/tree/..., /blob/..., .git, trailing slashes)
  const clean = s.replace(/\.git(\/.*)?$/i, "").replace(/\/+$/, "");
  const m = clean.match(/^([^/]+)\/([^/]+)(?:\/|$)/);
  if (!m) {
    throw new GitHubError(
      `cannot parse repo "${input}" — expected "owner/repo" or a GitHub URL`,
    );
  }
  return { owner: m[1], name: m[2] };
}

const repoCache = new Map<string, RepoInfo>();

/** Resolve a repo input to owner/name + default branch (cached). */
export async function resolveRepo(input: string): Promise<RepoInfo> {
  const { owner, name } = parseRepo(input);
  const key = `${owner}/${name}`.toLowerCase();
  const hit = repoCache.get(key);
  if (hit) return hit;
  const r = await ghFetch<RepoResponse>(`/repos/${owner}/${name}`);
  const info: RepoInfo = {
    fullName: r.full_name,
    defaultBranch: r.default_branch,
    description: r.description ?? null,
    sizeKb: r.size ?? 0,
    isPrivate: !!r.private,
  };
  repoCache.set(key, info);
  return info;
}

/** GitHub REST API GET with rate-limit-aware errors. */
export async function ghFetch<T = unknown>(
  path: string,
  accept?: string,
): Promise<T> {
  const url = path.startsWith("http") ? path : `${API}${path}`;
  let res: Response;
  try {
    res = await fetch(url, { headers: baseHeaders(accept) });
  } catch (e) {
    throw new GitHubError(`network error fetching ${path}: ${String(e)}`);
  }
  if (!res.ok) {
    let msg = `GitHub API ${res.status} on ${path}`;
    if (res.status === 404) {
      msg +=
        " — not found (wrong repo/branch/path, or a private repo that needs GITHUB_TOKEN)";
    } else if (res.status === 403 || res.status === 429) {
      const reset = res.headers.get("X-RateLimit-Reset");
      const when = reset
        ? new Date(Number(reset) * 1000).toISOString()
        : "soon";
      msg += ` — rate limited (resets ${when}${
        token() ? "" : "; set GITHUB_TOKEN for a 5000 req/hr limit"
      })`;
    }
    throw new GitHubError(msg, res.status);
  }
  return (await res.json()) as T;
}

/** Encode a repo-relative path for a GitHub URL (per-segment). */
export function encodePath(p: string): string {
  return p.replace(/^\/+/, "").split("/").map(encodeURIComponent).join("/");
}

/** One directory level via the contents API. Throws if the path is a file. */
export async function listDir(
  repo: string,
  dirPath: string,
  branch: string,
): Promise<TreeEntry[]> {
  const p = dirPath.replace(/^\/+/, "");
  const pathPart = p ? `/${encodePath(p)}` : "";
  const data = await ghFetch<ContentEntry[] | ContentFile>(
    `/repos/${repo}/contents${pathPart}?ref=${encodeURIComponent(branch)}`,
  );
  if (!Array.isArray(data)) {
    throw new GitHubError(
      `"${dirPath}" is a file (or symlink), not a directory — use read-file`,
      400,
    );
  }
  return data.map((d): TreeEntry => ({
    path: p ? `${p}/${d.name}` : d.name,
    type: d.type === "dir" ? "dir" : "file",
  }));
}

/**
 * Full recursive tree (2 API calls: commit → tree).
 * Note: GitHub truncates trees >100k entries — `truncated` will be true.
 */
export async function repoTree(
  repo: string,
  branch: string,
): Promise<{ entries: TreeEntry[]; truncated: boolean }> {
  const commit = await ghFetch<CommitResponse>(
    `/repos/${repo}/commits/${encodeURIComponent(branch)}`,
  );
  const treeSha: string | undefined = commit?.commit?.tree?.sha;
  if (!treeSha) {
    throw new GitHubError(`could not resolve tree for ${repo}@${branch}`);
  }
  const tree = await ghFetch<TreeResponse>(
    `/repos/${repo}/git/trees/${treeSha}?recursive=1`,
  );
  const entries: TreeEntry[] = (tree.tree ?? [])
    .filter((t) => t.type === "blob" || t.type === "tree")
    .map((t) => ({
      path: t.path,
      type: t.type === "tree" ? ("dir" as const) : ("file" as const),
    }));
  return { entries, truncated: !!tree.truncated };
}

/**
 * Read a file's text. Tries raw.githubusercontent first (fast, no 1 MB cap);
 * falls back to the contents API (needed for private repos with a token).
 */
export async function readRaw(
  repo: string,
  filePath: string,
  branch: string,
): Promise<string> {
  const url = `${RAW}/${repo}/${branch}/${encodePath(filePath)}`;
  let res: Response;
  try {
    res = await fetch(url, { headers: { "User-Agent": "rtfs-mcp" } });
  } catch (e) {
    throw new GitHubError(`network error reading ${filePath}: ${String(e)}`);
  }
  if (res.ok) {
    return await res.text();
  }
  if (res.status !== 403 && res.status !== 404) {
    throw new GitHubError(
      `failed to read ${filePath}: HTTP ${res.status}`,
      res.status,
    );
  }
  // raw CDN can't serve private repos — fall back to the API
  const p = filePath.replace(/^\/+/, "");
  const data = await ghFetch<ContentEntry[] | ContentFile>(
    `/repos/${repo}/contents/${encodePath(p)}?ref=${
      encodeURIComponent(branch)
    }`,
  );
  if (
    Array.isArray(data) || data.type !== "file" ||
    data.encoding !== "base64" || data.content === undefined
  ) {
    throw new GitHubError(
      `file not found: ${filePath} in ${repo} @ ${branch} — use list-files or search-files to find the right path`,
      404,
    );
  }
  return new TextDecoder().decode(
    Uint8Array.from(atob(data.content), (c) => c.charCodeAt(0)),
  );
}

/** Fetch a repo's README as raw text (auto-picks default branch + filename). */
export async function readReadme(
  repo: string,
  branch?: string,
): Promise<string> {
  const ref = branch ? `?ref=${encodeURIComponent(branch)}` : "";
  const res = await fetch(`${API}/repos/${repo}/readme${ref}`, {
    headers: baseHeaders("application/vnd.github.raw+json"),
  });
  if (res.status === 404) {
    throw new GitHubError(`no README found in ${repo}`, 404);
  }
  if (!res.ok) {
    throw new GitHubError(
      `failed to fetch README of ${repo}: HTTP ${res.status}`,
      res.status,
    );
  }
  return await res.text();
}
