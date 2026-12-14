// Where a session gets its refresh token from.
//
// Microsoft issues a new refresh token on every exchange, and each one has its own fixed
// lifetime (about 90 days). The server writes the newest one back to the file named by
// BING_ADS_TOKEN_PATH. Every session is a fresh child process, so it must START from that
// file: the BING_ADS_REFRESH_TOKEN env var is frozen when the container is created and is
// never updated. Starting from the env var alone is what took the server down on
// 12 Dec 2026, 90 days after the env copy was made.
import { existsSync, readFileSync, writeFileSync } from "fs";

export const REFRESH_KEY = "BING_ADS_REFRESH_TOKEN";

/** Reads the value last written back to the env file. Empty string if there is none. */
export function readSavedRefreshToken(tokenPath: string | undefined): string {
  if (!tokenPath) return "";
  try {
    if (!existsSync(tokenPath)) return "";
    const prefix = REFRESH_KEY + "=";
    const line = readFileSync(tokenPath, "utf8")
      .split(/\r?\n/)
      .find((l) => l.startsWith(prefix));
    if (!line) return "";
    return line.slice(prefix.length).trim().replace(/^["']|["']$/g, "");
  } catch {
    return "";
  }
}

/**
 * Writes the newest value back to the env file, replacing the existing line or adding one.
 * Line-based on purpose: a regex replacement string would rewrite "$$" and "$&" inside the
 * value. Writes in place (no rename), because the file is a single-file bind mount and a
 * rename would detach it from the host copy.
 */
export function writeSavedRefreshToken(tokenPath: string, value: string): void {
  // The file holds other settings too. A value with a line break would add lines to it.
  if (typeof value !== "string" || value === "" || /[\r\n]/.test(value)) {
    throw new Error("Refresh token not saved: the value is empty, not text, or contains a line break");
  }
  const prefix = REFRESH_KEY + "=";
  const newLine = prefix + value;
  const existing = existsSync(tokenPath) ? readFileSync(tokenPath, "utf8") : "";
  const lines = existing.split("\n");
  const at = lines.findIndex((l) => l.startsWith(prefix));
  let updated: string;
  if (at >= 0) {
    lines[at] = newLine;
    updated = lines.join("\n");
  } else {
    updated = existing.trimEnd() + (existing.trim() ? "\n" : "") + newLine + "\n";
  }
  writeFileSync(tokenPath, updated, "utf8");
}

/**
 * The tokens to try, in the order given, without blanks or repeats. Callers pass the newest
 * first: the current token, then the saved file re-read, then the start-up env value.
 */
export function refreshTokenCandidates(...values: string[]): string[] {
  return [...new Set(values.filter((v) => typeof v === "string" && v !== ""))];
}

/**
 * Tries each candidate in order. Moves on to the next one only when Microsoft rejects the
 * grant (expired or revoked); any other failure is thrown straight away.
 */
export async function exchangeWithFallback<T>(
  candidates: string[],
  exchange: (candidate: string) => Promise<T>,
  isRejectedGrant: (err: unknown) => boolean,
): Promise<{ result: T; used: string }> {
  if (candidates.length === 0) {
    throw new Error("No refresh token available");
  }
  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      return { result: await exchange(candidate), used: candidate };
    } catch (err) {
      lastError = err;
      if (!isRejectedGrant(err)) throw err;
    }
  }
  throw lastError;
}
