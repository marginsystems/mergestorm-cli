import type { Config } from "./config.js";
import { cliVersion } from "./version.js";

export const MERGESTORM_CLIENT_HEADER = "x-mergestorm-client";

let defaultClientHeader: string | null = null;

export function setDefaultClientHeader(value: string | null): void {
  const trimmed = value?.trim() ?? "";
  defaultClientHeader = trimmed ? trimmed : null;
}

export function resolveClientHeader(cfg: Pick<Config, "client"> = {}): string {
  const fromConfig = cfg.client?.trim();
  if (fromConfig) return fromConfig;
  if (defaultClientHeader) return defaultClientHeader;
  return `mergestorm-cli/${cliVersion()}`;
}
