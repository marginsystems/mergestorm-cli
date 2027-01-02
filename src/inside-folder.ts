import path from "node:path";

type PathRules = Pick<typeof path, "isAbsolute" | "relative" | "sep">;

export function isInsideFolder(folder: string, target: string, paths: PathRules = path): boolean {
  const relative = paths.relative(folder, target);
  return !paths.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${paths.sep}`);
}
