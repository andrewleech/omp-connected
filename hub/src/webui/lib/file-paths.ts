// Pure path and formatting helpers for the Files inspector tab. Paths are
// POSIX: relative to the session root ("" is the root itself), or absolute /
// `~/` for files elsewhere on the host.

import type { FileEntry } from "./session-api";

/** Drops empty and "." segments and trailing slashes; keeps a leading slash. */
export function normalisePath(path: string): string {
  const relative = path
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".")
    .join("/");
  return path.startsWith("/") ? `/${relative}` : relative;
}

export function joinPath(dir: string, name: string): string {
  const base = normalisePath(dir);
  return base ? `${base.replace(/\/$/, "")}/${name}` : name;
}

/** Whether a `sessionPath` result lies outside the session folder. */
export function isHostPath(path: string): boolean {
  return /^(\/|~(\/|$)|\.\.(\/|$))/.test(path);
}

/**
 * `path` as the Files tab addresses it: relative when it is inside `cwd`,
 * absolute when it is elsewhere. `~/` paths are left for the host to expand.
 */
export function sessionPath(path: string, cwd: string): string {
  const clean = normalisePath(path);
  if (!cwd || clean === "~" || clean.startsWith("~/")) return clean;
  const segments: string[] = [];
  const full = clean.startsWith("/") ? clean : `${cwd}/${clean}`;
  for (const segment of full.split("/")) {
    if (segment === "..") segments.pop();
    else if (segment && segment !== ".") segments.push(segment);
  }
  const absolute = `/${segments.join("/")}`;
  const root = normalisePath(cwd);
  if (absolute === root) return "";
  const prefix = `${root.replace(/\/$/, "")}/`;
  return absolute.startsWith(prefix) ? absolute.slice(prefix.length) : absolute;
}

export interface Crumb {
  label: string;
  path: string;
}

/**
 * Breadcrumb trail from the root, which is labelled with the cwd basename
 * (or "/" for a filesystem-root cwd, "root" when the cwd is unknown). An
 * absolute `path` is trailed from the filesystem root instead.
 */
export function breadcrumbs(cwd: string | undefined, path: string): Crumb[] {
  const absolute = path.startsWith("/");
  const rootLabel = absolute
    ? "/"
    : cwd === undefined || cwd === ""
      ? "root"
      : (cwd.split("/").filter(Boolean).pop() ?? "/");
  let current = absolute ? "/" : "";
  const trail: Crumb[] = [{ label: rootLabel, path: current }];
  for (const segment of normalisePath(path).split("/").filter(Boolean)) {
    current = joinPath(current, segment);
    trail.push({ label: segment, path: current });
  }
  return trail;
}

export function absolutePath(cwd: string, path: string): string {
  const relative = normalisePath(path);
  if (!relative) return cwd;
  if (relative.startsWith("/") || relative.startsWith("~/")) return relative;
  return `${cwd.replace(/\/+$/, "")}/${relative}`;
}

export function isPreviewableImage(name: string): boolean {
  return /\.(png|jpe?g|gif|webp|svg)$/i.test(name);
}

/** What a listing row opens: a directory, a downloadable file, or nothing. */
export function entryTarget(entry: FileEntry): "dir" | "file" | null {
  if (entry.type === "dir" || entry.type === "file") return entry.type;
  if (entry.type === "symlink") return entry.target ?? null;
  return null;
}

/** Why `name` cannot be a new folder in the current directory, or null. */
export function folderNameError(name: string): string | null {
  if (name.trim() === "") return "Folder name is empty";
  if (name === "." || name === "..") return `"${name}" is not a folder name`;
  if (name.includes("/")) return "Folder name cannot contain /";
  if (name.includes("\0")) return "Folder name cannot contain NUL";
  return null;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}
