import { CommandError } from "./errors.js";

export const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function requireStackId(raw: string | undefined, usage: string): string {
  const id = raw?.trim() ?? "";
  if (!id || !UUID_RE.test(id)) {
    throw new CommandError(usage);
  }
  return id;
}
