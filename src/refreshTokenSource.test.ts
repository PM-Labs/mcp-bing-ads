import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  REFRESH_KEY,
  readSavedRefreshToken,
  writeSavedRefreshToken,
  refreshTokenCandidates,
  exchangeWithFallback,
} from "./refreshTokenSource.js";

// Builds one env-file line for the refresh key, the same shape the server writes back.
const savedLine = (value: string): string => [REFRESH_KEY, value].join("=");

describe("readSavedRefreshToken", () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bing-saved-"));
    path = join(dir, "saved.txt");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("returns the value the server last wrote back to the file", () => {
    writeFileSync(path, ["OTHER_SETTING=123", savedLine("alpha"), ""].join("\n"));

    expect(readSavedRefreshToken(path)).toBe("alpha");
  });

  it("strips surrounding quotes and whitespace, like the env reader does", () => {
    writeFileSync(path, savedLine('"bravo"') + "  \r\n");

    expect(readSavedRefreshToken(path)).toBe("bravo");
  });

  it("returns an empty string when the file has no line for the key", () => {
    writeFileSync(path, "OTHER_SETTING=123\n");

    expect(readSavedRefreshToken(path)).toBe("");
  });

  it("returns an empty string when the file does not exist", () => {
    expect(readSavedRefreshToken(join(dir, "missing.txt"))).toBe("");
  });

  it("returns an empty string when no path is configured", () => {
    expect(readSavedRefreshToken(undefined)).toBe("");
  });
});

describe("writeSavedRefreshToken", () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bing-saved-"));
    path = join(dir, "saved.txt");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("replaces the existing line and leaves the other lines alone", () => {
    writeFileSync(path, ["OTHER_SETTING=123", savedLine("old"), "LAST_SETTING=9", ""].join("\n"));

    writeSavedRefreshToken(path, "fresh");

    expect(readFileSync(path, "utf8")).toBe(
      ["OTHER_SETTING=123", savedLine("fresh"), "LAST_SETTING=9", ""].join("\n"),
    );
  });

  it("appends the line when the file has none", () => {
    writeFileSync(path, "OTHER_SETTING=123\n");

    writeSavedRefreshToken(path, "fresh");

    expect(readFileSync(path, "utf8")).toBe(["OTHER_SETTING=123", savedLine("fresh"), ""].join("\n"));
  });

  it("creates the file when it does not exist", () => {
    writeSavedRefreshToken(path, "fresh");

    expect(readSavedRefreshToken(path)).toBe("fresh");
  });

  it("saves a value containing dollar signs exactly, so it reads back unchanged", () => {
    const tricky = "M.abc$$def$&ghi$1jkl$$";
    writeFileSync(path, savedLine("old") + "\n");

    writeSavedRefreshToken(path, tricky);

    expect(readSavedRefreshToken(path)).toBe(tricky);
  });

  it("refuses a value containing a line break and leaves the file untouched", () => {
    const before = ["OTHER_SETTING=123", savedLine("old"), ""].join("\n");
    writeFileSync(path, before);

    expect(() => writeSavedRefreshToken(path, "fresh\nINJECTED_SETTING=1")).toThrow("not saved");
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  it("refuses an empty value and leaves the file untouched", () => {
    const before = savedLine("old") + "\n";
    writeFileSync(path, before);

    expect(() => writeSavedRefreshToken(path, "")).toThrow("not saved");
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  it("refuses a value that is not a string", () => {
    writeFileSync(path, savedLine("old") + "\n");

    expect(() => writeSavedRefreshToken(path, { nested: true } as unknown as string)).toThrow("not saved");
    expect(readSavedRefreshToken(path)).toBe("old");
  });
});

describe("refreshTokenCandidates", () => {
  it("puts the saved value ahead of the start-up env value", () => {
    expect(refreshTokenCandidates("saved", "env")).toEqual(["saved", "env"]);
  });

  it("lists a value once when the saved and env values are the same", () => {
    expect(refreshTokenCandidates("same", "same")).toEqual(["same"]);
  });

  it("uses the env value alone when nothing has been saved", () => {
    expect(refreshTokenCandidates("", "env")).toEqual(["env"]);
  });

  it("uses the saved value alone when the env value is empty", () => {
    expect(refreshTokenCandidates("saved", "")).toEqual(["saved"]);
  });

  it("keeps the order given: current, then re-read saved, then env", () => {
    expect(refreshTokenCandidates("current", "saved", "env")).toEqual(["current", "saved", "env"]);
  });

  it("drops repeats and blanks across all the values given", () => {
    expect(refreshTokenCandidates("same", "same", "", "env")).toEqual(["same", "env"]);
  });
});

describe("exchangeWithFallback", () => {
  const rejectedGrant = (err: unknown) => String((err as Error).message).includes("invalid_grant");

  it("uses the first candidate when Microsoft accepts it", async () => {
    const tried: string[] = [];
    const out = await exchangeWithFallback(
      ["saved", "env"],
      async (candidate) => {
        tried.push(candidate);
        return `access-for-${candidate}`;
      },
      rejectedGrant,
    );

    expect(out).toEqual({ result: "access-for-saved", used: "saved" });
    expect(tried).toEqual(["saved"]);
  });

  it("falls back to the next candidate when the first grant is rejected", async () => {
    const out = await exchangeWithFallback(
      ["saved", "env"],
      async (candidate) => {
        if (candidate === "saved") throw new Error("400 invalid_grant");
        return `access-for-${candidate}`;
      },
      rejectedGrant,
    );

    expect(out).toEqual({ result: "access-for-env", used: "env" });
  });

  it("throws the last error when every candidate is rejected", async () => {
    await expect(
      exchangeWithFallback(
        ["saved", "env"],
        async (candidate) => {
          throw new Error(`400 invalid_grant for ${candidate}`);
        },
        rejectedGrant,
      ),
    ).rejects.toThrow("invalid_grant for env");
  });

  it("does not try another candidate for an error that is not a rejected grant", async () => {
    const tried: string[] = [];
    await expect(
      exchangeWithFallback(
        ["saved", "env"],
        async (candidate) => {
          tried.push(candidate);
          throw new Error("network down");
        },
        rejectedGrant,
      ),
    ).rejects.toThrow("network down");
    expect(tried).toEqual(["saved"]);
  });

  it("throws a clear error when there is no candidate at all", async () => {
    await expect(
      exchangeWithFallback([], async () => "never", rejectedGrant),
    ).rejects.toThrow("No refresh token available");
  });
});
