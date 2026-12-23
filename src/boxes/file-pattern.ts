import path from "node:path";

export function patternFromRoot(pattern: string, prefix: string): string | null {
  if (!pattern || pattern.includes("\0") || path.posix.isAbsolute(pattern)) return null;
  const joined = path.posix.normalize(path.posix.join(prefix, pattern));
  if (joined === ".." || joined.startsWith("../")) return null;
  if (joined === "." || joined === "./") return "**";
  if (joined.endsWith("/")) return `${joined}**`;
  return /(^|\/)\.\.?$/.test(pattern) ? `${joined}/**` : joined;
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
