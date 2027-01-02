import path from "node:path";

export function patternFromRoot(pattern: string, prefix: string): string | null {
  if (!pattern || pattern.includes("\0") || path.posix.isAbsolute(pattern)) return null;
  const joined = path.posix.normalize(path.posix.join(prefix, pattern));
  if (joined === ".." || joined.startsWith("../")) return null;
  if (joined === "." || joined === "./") return "**";
  if (joined.endsWith("/")) return `${joined}**`;
  return /(^|\/)\.\.?$/.test(pattern) ? `${joined}/**` : joined;
}

export type FetchPattern = { fromRoot: string; hiddenFrom: number | null };

export function fetchPattern(typed: string, prefix: string): FetchPattern | null {
  const fromRoot = patternFromRoot(typed, prefix);
  if (fromRoot === null) return null;
  const above = path.posix.normalize(typed).split("/").filter((name) => name === "..").length;
  const start = prefix.split("/").filter(Boolean).length - above;
  const own = fromRoot.split("/").slice(start);
  const broad = /^[*?]/.test(own.join("/")) && !own.some((name) => name.startsWith("."));
  return { fromRoot, hiddenFrom: broad ? start : null };
}

export function isHidden(filePath: string, from: number): boolean {
  return filePath.split("/").slice(from).some((name) => name.startsWith("."));
}

function segmentSource(segment: string): string {
  return segment
    .replace(/\*+/g, "*")
    .replace(/[\\^$.|+()[\]{}/]/g, "\\$&")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]");
}

export function patternMatcher(pattern: string): (filePath: string) => boolean {
  const segments = pattern.split("/").filter((segment, i, all) => segment !== "**" || all[i - 1] !== "**");
  const source = segments
    .map((segment, i) => {
      const last = i === segments.length - 1;
      if (segment === "**") return last ? ".+" : "(?:[^/]+/)*";
      return `${segmentSource(segment)}${last ? "" : "/"}`;
    })
    .join("");
  const expression = new RegExp(`^${source}$`, "su");
  return (filePath) => expression.test(filePath);
}
