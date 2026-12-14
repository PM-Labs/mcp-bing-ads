#!/usr/bin/env node

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { readFileSync, existsSync, createWriteStream } from "fs";
import { join, dirname } from "path";
import { pipeline } from "stream/promises";
import { createGunzip } from "zlib";
import { tmpdir } from "os";
import {
  BingAdsAuthError,
  BingAdsRateLimitError,
  BingAdsServiceError,
  classifyError,
  validateCredentials,
} from "./errors.js";
import { tools } from "./tools.js";
import {
  readSavedRefreshToken,
  writeSavedRefreshToken,
  refreshTokenCandidates,
  exchangeWithFallback,
} from "./refreshTokenSource.js";
import { filterTools, assertWriteAllowed, isWriteEnabled } from "./writeGate.js";
import { withResilience, safeResponse, logger } from "./resilience.js";
import { extractAccountInfoArray, mapAccountInfo, filterAccounts, type MappedAccount } from "./accountsFilter.js";
import {
  extractConversionGoalsArray, mapConversionGoals, extractGoalWarnings, buildConversionColumns,
  buildAddGoalBody, buildUpdateGoalBody, extractCreatedGoalId, extractGoalWriteErrors,
  type ConversionGoalSummary, type GoalWarning, type RawConversionGoal, type CreateGoalInput, type UpdateGoalInput,
} from "./conversionGoals.js";
import { extractUetTagsArray, mapUetTags, buildAddUetTagBody, extractCreatedUetTag, findTagByName, type UetTagSummary, type CreatedUetTag } from "./uetTags.js";
import { decidePollOutcome } from "./reportPoll.js";
import v8 from "v8";

// CLI package info
const __cliPkg = JSON.parse(readFileSync(join(dirname(new URL(import.meta.url).pathname), "..", "package.json"), "utf-8"));

// Log build fingerprint at startup
try {
  const __buildInfoDir = dirname(new URL(import.meta.url).pathname);
  const buildInfo = JSON.parse(readFileSync(join(__buildInfoDir, "build-info.json"), "utf-8"));
  console.error(`[build] SHA: ${buildInfo.sha} (${buildInfo.builtAt})`);
} catch {
  console.error(`[build] ${__cliPkg.name}@${__cliPkg.version} (dev mode)`);
}

// Version safety: warn if running a deprecated or dangerously old version
const __minimumSafeVersion = "1.0.5"; // minimum version with input sanitization
const __semverLt = (a: string, b: string) => { const pa = a.split(".").map(Number), pb = b.split(".").map(Number); for (let i = 0; i < 3; i++) { if ((pa[i] || 0) < (pb[i] || 0)) return true; if ((pa[i] || 0) > (pb[i] || 0)) return false; } return false; };
if (__semverLt(__cliPkg.version, __minimumSafeVersion)) {
  console.error(`[WARNING] Running deprecated version ${__cliPkg.version}. Minimum safe version is ${__minimumSafeVersion}. Please upgrade.`);
}

// CLI flags
if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.error(`${__cliPkg.name} v${__cliPkg.version}\n`);
  console.error(`Usage: ${__cliPkg.name} [options]\n`);
  console.error("MCP server communicating via stdio. Configure in your .mcp.json.\n");
  console.error("Options:");
  console.error("  --help, -h       Show this help message");
  console.error("  --version, -v    Show version number");
  console.error(`\nDocumentation: https://github.com/mharnett/mcp-bing-ads`);
  process.exit(0);
}
if (process.argv.includes("--version") || process.argv.includes("-v")) {
  console.error(__cliPkg.version);
  process.exit(0);
}

// Startup: detect npx vs direct node
if (process.argv[1]?.includes('.npm/_npx')) {
  console.error("[startup] Running via npx -- first run may be slow due to package resolution");
}

// Startup: check heap size
const heapLimit = v8.getHeapStatistics().heap_size_limit;
if (heapLimit < 256 * 1024 * 1024) {
  console.error(`[startup] WARNING: Heap limit is ${Math.round(heapLimit / 1024 / 1024)}MB`);
}

// ============================================
// ENV VAR TRIMMING
// ============================================

const envTrimmed = (key: string): string => (process.env[key] || "").trim().replace(/^["']|["']$/g, "");

// ============================================
// CONFIGURATION
// ============================================

interface ClientConfig {
  customer_id: string;
  account_id: string;
  name: string;
  folder: string;
}

interface OAuthConfig {
  client_id: string;
  client_secret?: string;
  token_url: string;
  scope: string;
}

interface Config {
  oauth: OAuthConfig;
  clients: Record<string, ClientConfig>;
}

// Form-encode that preserves ~ (RFC 3986 unreserved, but URLSearchParams encodes it as %7E).
// Azure rejects %7E in client_secret — must stay as literal ~.
function formEncode(params: Record<string, string>): string {
  return Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== "")
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v).replace(/%7E/gi, "~")}`)
    .join("&");
}

function loadConfig(): Config {
  const configPath = join(dirname(new URL(import.meta.url).pathname), "..", "config.json");
  if (existsSync(configPath)) {
    return JSON.parse(readFileSync(configPath, "utf-8"));
  }
  // Env-var fallback: build config from environment when config.json is absent.
  // BING_ADS_CUSTOMER_ID is required (manager/root account). BING_ADS_ACCOUNT_ID
  // is optional — omit it for manager-account mode where each tool call supplies
  // its own account_id via the resolveClient() dynamic fallback.
  const customerId = (process.env.BING_ADS_CUSTOMER_ID || "").trim();
  if (!customerId) {
    throw new Error(
      `config.json not found and BING_ADS_CUSTOMER_ID env var is not set. ` +
      `Create config.json from config.example.json, or set BING_ADS_CUSTOMER_ID.`,
    );
  }
  const accountId = (process.env.BING_ADS_ACCOUNT_ID || "").trim();
  const clients: Record<string, ClientConfig> = accountId
    ? { default: { customer_id: customerId, account_id: accountId, name: "Primary Account", folder: "/" } }
    : {};
  return {
    oauth: {
      client_id: (process.env.BING_ADS_CLIENT_ID || "").trim(),
      client_secret: (process.env.BING_ADS_CLIENT_SECRET || "").trim() || undefined,
      token_url: (process.env.BING_ADS_TOKEN_URL || "https://login.microsoftonline.com/common/oauth2/v2.0/token").trim(),
      scope: "https://ads.microsoft.com/msads.manage offline_access",
    },
    clients,
  };
}

function getClientFromWorkingDir(config: Config, cwd: string): ClientConfig | null {
  for (const [key, client] of Object.entries(config.clients)) {
    if (cwd.startsWith(client.folder) || cwd.includes(key)) {
      return client;
    }
  }
  return null;
}

// ============================================
// MICROSOFT ADVERTISING API CLIENT
// ============================================

const CAMPAIGN_MGMT_BASE = "https://campaign.api.bingads.microsoft.com/CampaignManagement/v13";
const REPORTING_BASE = "https://reporting.api.bingads.microsoft.com/Reporting/v13";
const CUSTOMER_MGMT_BASE = "https://clientcenter.api.bingads.microsoft.com/CustomerManagement/v13";

class BingAdsManager {
  private config: Config;
  private accessToken: string | null = null;
  private tokenExpiry: number = 0;
  private developerToken: string;
  private refreshToken: string;
  private envRefreshToken: string;

  constructor(config: Config) {
    this.config = config;

    // Validate credentials at startup — fail fast
    const creds = validateCredentials();
    if (!creds.valid) {
      const msg = `[STARTUP ERROR] Missing required credentials: ${creds.missing.join(", ")}. ` +
        `Set these environment variables before starting the server.`;
      console.error(msg);
      throw new BingAdsAuthError(msg);
    }
    console.error("[startup] Credentials validated: all required env vars present");

    this.developerToken = envTrimmed("BING_ADS_DEVELOPER_TOKEN");
    // Start from the token the server last wrote back (the newest), not the env var: the env
    // var is frozen when the container is created and expires about 90 days later. The env
    // value stays as a fallback (see refreshTokenSource.ts).
    this.envRefreshToken = envTrimmed("BING_ADS_REFRESH_TOKEN");
    const savedRefreshToken = readSavedRefreshToken(process.env.BING_ADS_TOKEN_PATH);
    this.refreshToken = savedRefreshToken || this.envRefreshToken;
    console.error(`[startup] Refresh token source: ${savedRefreshToken ? "saved token file" : "environment variable"}`);

    // Allow env vars to override config for OAuth
    if (process.env.BING_ADS_CLIENT_ID) {
      this.config.oauth.client_id = envTrimmed("BING_ADS_CLIENT_ID");
    }
    if (process.env.BING_ADS_CLIENT_SECRET) {
      this.config.oauth.client_secret = envTrimmed("BING_ADS_CLIENT_SECRET");
    }
  }

  private async getAccessToken(): Promise<string> {
    if (this.accessToken && Date.now() < this.tokenExpiry) {
      return this.accessToken;
    }

    // Use formEncode (not URLSearchParams) to preserve ~ in client_secret.
    // URLSearchParams encodes ~ as %7E; Azure rejects this during validation.
    const exchange = async (refreshToken: string): Promise<any> => {
      const paramMap: Record<string, string> = {
        grant_type: "refresh_token",
        client_id: this.config.oauth.client_id,
        refresh_token: refreshToken,
        scope: this.config.oauth.scope,
      };
      // Only include client_secret for confidential clients; public clients must omit it
      if (this.config.oauth.client_secret) {
        paramMap["client_secret"] = this.config.oauth.client_secret;
      }

      const resp = await fetch(this.config.oauth.token_url, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: formEncode(paramMap),
      });

      if (!resp.ok) {
        const text = await resp.text();
        const error = new Error(`OAuth token refresh failed: ${resp.status} ${text}`);
        throw classifyError(error);
      }

      return resp.json();
    };

    // Current token first. If Microsoft rejects the grant, try the saved file again (another
    // session may have saved a newer token, or the file was mid-write when this session
    // started), then the start-up env token (e.g. someone signed in again and put a
    // brand-new token in the env file).
    const { result: data, used } = await exchangeWithFallback(
      refreshTokenCandidates(
        this.refreshToken,
        readSavedRefreshToken(process.env.BING_ADS_TOKEN_PATH),
        this.envRefreshToken,
      ),
      exchange,
      (err) => String((err as Error)?.message || err).includes("invalid_grant"),
    );
    if (used !== this.refreshToken) {
      console.error("[token] Current refresh token was rejected; a fallback token worked");
      this.refreshToken = used;
    }

    this.accessToken = data.access_token;
    this.tokenExpiry = Date.now() + (data.expires_in - 60) * 1000;

    // Persist rotated refresh token to volume-mounted env file so the next session starts from it.
    // Set BING_ADS_TOKEN_PATH to the path of the env file (e.g. /run/secrets/bing-ads.env).
    if (typeof data.refresh_token === "string" && data.refresh_token && data.refresh_token !== this.refreshToken) {
      this.refreshToken = data.refresh_token;
      const tokenPath = process.env.BING_ADS_TOKEN_PATH;
      if (tokenPath) {
        try {
          writeSavedRefreshToken(tokenPath, data.refresh_token);
          console.error("[token] Rotated refresh token persisted to", tokenPath);
        } catch (err) {
          console.error("[token] WARNING: Failed to persist rotated refresh token:", err);
        }
      } else {
        console.error("[token] Rotated refresh token received but BING_ADS_TOKEN_PATH not set. Token used for this session only.");
      }
    }

    return this.accessToken!;
  }

  private getHeaders(client: ClientConfig): Record<string, string> {
    return {
      "Authorization": "", // Filled in by caller
      "DeveloperToken": this.developerToken,
      "CustomerId": client.customer_id,
      "CustomerAccountId": client.account_id,
      "Content-Type": "application/json",
    };
  }

  // `retry: false` is for creates: a call that timed out client-side may still have succeeded,
  // and a blind retry would then create a duplicate (UET tags cannot be deleted).
  private async apiCall(
    url: string,
    body: any,
    client: ClientConfig,
    operationName: string = "apiCall",
    options: { method?: "POST" | "PUT"; retry?: boolean } = {},
  ): Promise<any> {
    const attempt = async () => {
      const token = await this.getAccessToken();
      const headers = this.getHeaders(client);
      headers["Authorization"] = `Bearer ${token}`;

      const resp = await fetch(url, {
        method: options.method ?? "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });

      if (!resp.ok) {
        const text = await resp.text();
        const error = new Error(`Bing Ads API error: ${resp.status} ${text}`);
        (error as any).status = resp.status;
        throw classifyError(error);
      }

      return await resp.json();
    };
    return options.retry === false ? attempt() : withResilience(attempt, operationName);
  }

  private async customerApiCall(url: string, body: any, operationName: string): Promise<any> {
    return withResilience(async () => {
      const token = await this.getAccessToken();
      const headers: Record<string, string> = {
        "Authorization": `Bearer ${token}`,
        "DeveloperToken": this.developerToken,
        "Content-Type": "application/json",
      };

      const resp = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });

      if (!resp.ok) {
        const text = await resp.text();
        const error = new Error(`Bing Ads API error: ${resp.status} ${text}`);
        (error as any).status = resp.status;
        throw classifyError(error);
      }

      return await resp.json();
    }, operationName);
  }

  async listAccounts(nameFilter?: string, accountId?: string): Promise<{ accounts: MappedAccount[]; was_truncated: boolean }> {
    const customerId = envTrimmed("BING_ADS_CUSTOMER_ID");
    const url = `${CUSTOMER_MGMT_BASE}/AccountsInfo/Query`;
    const body = { CustomerId: customerId, OnlyParentAccounts: false };
    const response = await this.customerApiCall(url, body, "CustomerManagement.GetAccountsInfo");
    const raw = extractAccountInfoArray(response);
    const mapped = mapAccountInfo(raw);
    const filtered = filterAccounts(mapped, { nameFilter, accountId });
    const safe = safeResponse({ accounts: filtered }, "listAccounts") as { accounts: MappedAccount[]; truncated?: boolean };
    return { accounts: safe.accounts, was_truncated: !!safe.truncated };
  }

  private getClientForAccountId(accountId: string): ClientConfig | null {
    for (const client of Object.values(this.config.clients)) {
      if (client.account_id === accountId) {
        return client;
      }
    }
    return null;
  }

  // ============================================
  // CAMPAIGN MANAGEMENT
  // ============================================

  async listCampaigns(client: ClientConfig): Promise<any> {
    const url = `${CAMPAIGN_MGMT_BASE}/Campaigns/QueryByAccountId`;
    const body = {
      AccountId: client.account_id,
      CampaignType: "Search",
    };
    return await this.apiCall(url, body, client, "listCampaigns");
  }

  async listAdGroups(client: ClientConfig, campaignId: string): Promise<any> {
    const url = `${CAMPAIGN_MGMT_BASE}/AdGroups/QueryByCampaignId`;
    const body = {
      CampaignId: campaignId,
    };
    return await this.apiCall(url, body, client, "listAdGroups");
  }

  private async fetchGoalsRaw(client: ClientConfig): Promise<{ raw: RawConversionGoal[]; warnings: GoalWarning[] }> {
    const url = `${CAMPAIGN_MGMT_BASE}/ConversionGoals/QueryByIds`;
    const body = {
      ConversionGoalTypes: "AppDownload,AppInstall,Duration,Event,OfflineConversion,PagesViewedPerVisit,Url",
      // GoalCategory is only returned when asked for.
      ReturnAdditionalFields: "GoalCategory",
    };
    const response = await this.apiCall(url, body, client, "listConversionGoals");
    return { raw: extractConversionGoalsArray(response), warnings: extractGoalWarnings(response) };
  }

  async listConversionGoals(client: ClientConfig): Promise<{ goals: ConversionGoalSummary[]; warnings: GoalWarning[] }> {
    const { raw, warnings } = await this.fetchGoalsRaw(client);
    return { goals: mapConversionGoals(raw), warnings };
  }

  // ============================================
  // UET TAGS + CONVERSION GOAL WRITES
  // ============================================

  async listUetTags(client: ClientConfig): Promise<{ tags: UetTagSummary[] }> {
    const response = await this.apiCall(`${CAMPAIGN_MGMT_BASE}/UetTags/QueryByIds`, { TagIds: null }, client, "listUetTags");
    return { tags: mapUetTags(extractUetTagsArray(response)) };
  }

  async createUetTag(client: ClientConfig, name: string, description?: string): Promise<{ created: CreatedUetTag; read_back: UetTagSummary | null; warning?: string }> {
    const body = buildAddUetTagBody(name, description);
    // Tags can never be deleted, so refuse a same-name tag (a re-run after a lost response would otherwise duplicate it).
    const existing = findTagByName((await this.listUetTags(client)).tags, body.UetTags[0].Name);
    if (existing) {
      throw new Error(`A UET tag named "${body.UetTags[0].Name}" already exists (id ${existing.id}). Use it, or pick a different name -- tags cannot be deleted.`);
    }
    const response = await this.apiCall(`${CAMPAIGN_MGMT_BASE}/UetTags`, body, client, "createUetTag", { retry: false });
    const created = extractCreatedUetTag(response);
    // The tag exists now: if the read-back fails, still return its id and script rather than an error that invites a retry.
    try {
      const { tags } = await this.listUetTags(client);
      return { created, read_back: tags.find((t) => t.id === created.id) ?? null };
    } catch (err) {
      return { created, read_back: null, warning: `Tag ${created.id} was created, but reading it back failed (${(err as Error).message}). Do not create it again; check bing_ads_list_uet_tags.` };
    }
  }

  async createConversionGoal(client: ClientConfig, input: CreateGoalInput): Promise<{ goal_id: string; read_back: ConversionGoalSummary | null; warning?: string }> {
    const body = buildAddGoalBody(input);
    const { tags } = await this.listUetTags(client);
    const tagId = String((body.ConversionGoals[0] as any).TagId);
    if (!tags.some((t) => t.id === tagId)) {
      throw new Error(`tag_id ${tagId} is not a UET tag this account can use. Run bing_ads_list_uet_tags to see the valid IDs.`);
    }
    const response = await this.apiCall(`${CAMPAIGN_MGMT_BASE}/ConversionGoals`, body, client, "createConversionGoal", { retry: false });
    const goalId = extractCreatedGoalId(response);
    try {
      const { goals } = await this.listConversionGoals(client);
      return { goal_id: goalId, read_back: goals.find((g) => g.id === goalId) ?? null };
    } catch (err) {
      return { goal_id: goalId, read_back: null, warning: `Goal ${goalId} was created, but reading it back failed (${(err as Error).message}). Do not create it again; check bing_ads_list_conversion_goals.` };
    }
  }

  async updateConversionGoal(client: ClientConfig, goalId: string, patch: UpdateGoalInput): Promise<{ goal_id: string; read_back: ConversionGoalSummary | null; warning?: string }> {
    goalId = goalId === undefined || goalId === null ? "" : String(goalId).trim();
    if (!/^\d+$/.test(goalId)) throw new Error("goal_id must be a numeric conversion goal ID");
    const { raw } = await this.fetchGoalsRaw(client);
    const existing = raw.find((g) => String(g.Id) === goalId);
    if (!existing) throw new Error(`No conversion goal ${goalId} on this account (deleted goals are not listed). Run bing_ads_list_conversion_goals.`);
    const body = buildUpdateGoalBody(existing, patch);
    const response = await this.apiCall(`${CAMPAIGN_MGMT_BASE}/ConversionGoals`, body, client, "updateConversionGoal", { method: "PUT" });
    const errors = extractGoalWriteErrors(response);
    if (errors.length > 0) throw new Error("Microsoft rejected the update: " + errors.join("; "));
    try {
      const { goals } = await this.listConversionGoals(client);
      return { goal_id: goalId, read_back: goals.find((g) => g.id === goalId) ?? null };
    } catch (err) {
      return { goal_id: goalId, read_back: null, warning: `Goal ${goalId} was updated, but reading it back failed (${(err as Error).message}).` };
    }
  }

  // ============================================
  // REPORTING
  // ============================================

  private async submitReport(client: ClientConfig, reportRequest: any): Promise<string> {
    const url = `${REPORTING_BASE}/GenerateReport/Submit`;
    const result = await this.apiCall(url, { ReportRequest: reportRequest }, client, "submitReport");
    return result.ReportRequestId;
  }

  private async pollReport(client: ClientConfig, requestId: string): Promise<{ status: string; url?: string }> {
    const url = `${REPORTING_BASE}/GenerateReport/Poll`;
    const result = await this.apiCall(url, { ReportRequestId: requestId }, client, "pollReport");
    return {
      status: result.ReportRequestStatus.Status,
      url: result.ReportRequestStatus.ReportDownloadUrl || undefined,
    };
  }

  private async downloadAndParseCsv(downloadUrl: string): Promise<any[]> {
    const resp = await fetch(downloadUrl, {
      signal: AbortSignal.timeout(60_000),
    });
    if (!resp.ok) {
      throw new Error(`Failed to download report: ${resp.status}`);
    }

    // The response is a ZIP file containing a CSV
    const buffer = await resp.arrayBuffer();
    const uint8 = new Uint8Array(buffer);

    // Parse ZIP to find CSV content
    // ZIP files have local file headers starting with PK\x03\x04
    const csvContent = await this.extractCsvFromZip(uint8);
    return this.parseCsv(csvContent);
  }

  private async extractCsvFromZip(zipData: Uint8Array): Promise<string> {
    // Simple ZIP extraction - find local file header and extract deflated data
    // ZIP local file header: PK\x03\x04
    const decoder = new TextDecoder();

    // Use Node's built-in zlib with a simple approach
    // The Bing Ads report ZIP typically has one file
    const { Readable } = await import("stream");
    const { createInflateRaw } = await import("zlib");

    // Find the local file header
    let offset = 0;
    if (zipData[0] !== 0x50 || zipData[1] !== 0x4B || zipData[2] !== 0x03 || zipData[3] !== 0x04) {
      // Not a ZIP, might be plain text or gzip
      return decoder.decode(zipData);
    }

    // Parse local file header
    const view = new DataView(zipData.buffer, zipData.byteOffset, zipData.byteLength);
    const compressionMethod = view.getUint16(8, true);
    const compressedSize = view.getUint32(18, true);
    const fileNameLength = view.getUint16(26, true);
    const extraFieldLength = view.getUint16(28, true);
    const dataOffset = 30 + fileNameLength + extraFieldLength;

    const compressedData = zipData.slice(dataOffset, dataOffset + compressedSize);

    if (compressionMethod === 0) {
      // Stored (no compression)
      return decoder.decode(compressedData);
    } else if (compressionMethod === 8) {
      // Deflate
      return new Promise((resolve, reject) => {
        const inflate = createInflateRaw();
        const chunks: Buffer[] = [];
        inflate.on("data", (chunk: Buffer) => chunks.push(chunk));
        inflate.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
        inflate.on("error", reject);
        inflate.write(Buffer.from(compressedData));
        inflate.end();
      });
    }

    throw new Error(`Unsupported ZIP compression method: ${compressionMethod}`);
  }

  private parseCsv(csvContent: string): any[] {
    const lines = csvContent.split("\n").map(l => l.trim()).filter(l => l.length > 0);

    // Skip Bing report header lines (lines starting with "Report Name:", "Report Time:", etc.)
    // and the footer line (starting with "@" or "©")
    let headerIdx = -1;
    let dataEndIdx = lines.length;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      // The column header row is the first line that looks like CSV with quoted column names
      // and doesn't start with "Report " or "Time Zone" etc.
      if (line.startsWith('"Report ') || line.startsWith('"Time Zone') ||
          line.startsWith('"Last Completed') || line.startsWith('"Potential') ||
          line.startsWith('"Rows:') || line.startsWith('"Report Filter')) {
        continue;
      }
      if (line.startsWith('"@') || line.startsWith('"©')) {
        dataEndIdx = i;
        continue;
      }
      if (headerIdx === -1) {
        headerIdx = i;
      }
    }

    if (headerIdx === -1) {
      return [];
    }

    const headers = this.parseCsvLine(lines[headerIdx]);
    const rows: any[] = [];

    for (let i = headerIdx + 1; i < dataEndIdx; i++) {
      const line = lines[i];
      if (line.startsWith('"@') || line.startsWith('"©') || line.length === 0) continue;

      const values = this.parseCsvLine(line);
      const row: any = {};
      for (let j = 0; j < headers.length; j++) {
        const key = headers[j];
        let val: any = values[j] || "";
        // Convert numeric-looking values
        if (/^-?\d+(\.\d+)?$/.test(val)) {
          val = parseFloat(val);
        }
        row[key] = val;
      }
      rows.push(row);
    }

    return rows;
  }

  // Handles escaped quote (double quote "") inside quoted fields, e.g. '"Campaign ""A, B"""'
  private parseCsvLine(line: string): string[] {
    const fields: string[] = [];
    let current = "";
    let inQuotes = false;

    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (inQuotes) {
        if (ch === '"') {
          if (i + 1 < line.length && line[i + 1] === '"') {
            // Handle double quote escape: "" -> "
            current += '"';
            i++;
          } else {
            inQuotes = false;
          }
        } else {
          current += ch;
        }
      } else {
        if (ch === '"') {
          inQuotes = true;
        } else if (ch === ",") {
          fields.push(current);
          current = "";
        } else {
          current += ch;
        }
      }
    }
    fields.push(current);
    return fields;
  }

  async waitForReport(client: ClientConfig, requestId: string, maxWaitMs: number = 120000): Promise<any[]> {
    const start = Date.now();
    const pollInterval = 2000;

    while (Date.now() - start < maxWaitMs) {
      const result = await this.pollReport(client, requestId);
      const decision = decidePollOutcome(result.status, result.url);

      if (decision.action === "download") {
        return await this.downloadAndParseCsv(decision.url);
      }
      if (decision.action === "empty") {
        return [];
      }
      if (decision.action === "error") {
        throw new Error("Report generation failed");
      }

      // Wait before polling again
      await new Promise(resolve => setTimeout(resolve, pollInterval));
    }

    throw new Error(`Report timed out after ${maxWaitMs}ms`);
  }

  // ============================================
  // REPORT METHODS
  // ============================================

  async getCampaignPerformance(client: ClientConfig, options: {
    startDate: string; // YYYY-MM-DD
    endDate: string;
  }): Promise<any[]> {
    const [startYear, startMonth, startDay] = options.startDate.split("-").map(Number);
    const [endYear, endMonth, endDay] = options.endDate.split("-").map(Number);

    const reportRequest = {
      Type: "CampaignPerformanceReportRequest",
      ReportName: "Campaign Performance",
      Format: "Csv",
      FormatVersion: "2.0",
      ExcludeColumnHeaders: false,
      ExcludeReportFooter: true,
      ExcludeReportHeader: true,
      ReturnOnlyCompleteData: false,
      Aggregation: "Summary",
      Columns: [
        "AccountId",
        "CampaignId",
        "CampaignName",
        "CampaignStatus",
        "Impressions",
        "Clicks",
        "Ctr",
        "AverageCpc",
        "Spend",
        "ConversionsQualified",
        "ConversionRate",
        "CostPerConversion",
        "Revenue",
      ],
      Scope: {
        AccountIds: [parseInt(client.account_id)],
      },
      Time: {
        CustomDateRangeStart: { Year: startYear, Month: startMonth, Day: startDay },
        CustomDateRangeEnd: { Year: endYear, Month: endMonth, Day: endDay },
        ReportTimeZone: "PacificTimeUSCanadaTijuana",
      },
    };

    const requestId = await this.submitReport(client, reportRequest);
    return await this.waitForReport(client, requestId);
  }

  async getKeywordPerformance(client: ClientConfig, options: {
    startDate: string;
    endDate: string;
    campaignIds?: string[];
  }): Promise<any[]> {
    const [startYear, startMonth, startDay] = options.startDate.split("-").map(Number);
    const [endYear, endMonth, endDay] = options.endDate.split("-").map(Number);

    const scope: any = {
      AccountIds: [parseInt(client.account_id)],
    };
    if (options.campaignIds && options.campaignIds.length > 0) {
      scope.Campaigns = options.campaignIds.map(id => ({
        AccountId: parseInt(client.account_id),
        CampaignId: parseInt(id),
      }));
    }

    const reportRequest = {
      Type: "KeywordPerformanceReportRequest",
      ReportName: "Keyword Performance",
      Format: "Csv",
      FormatVersion: "2.0",
      ExcludeColumnHeaders: false,
      ExcludeReportFooter: true,
      ExcludeReportHeader: true,
      ReturnOnlyCompleteData: false,
      Aggregation: "Summary",
      Columns: [
        "AccountId",
        "CampaignId",
        "CampaignName",
        "AdGroupId",
        "AdGroupName",
        "KeywordId",
        "Keyword",
        "KeywordStatus",
        "BidMatchType",
        "Impressions",
        "Clicks",
        "Ctr",
        "AverageCpc",
        "Spend",
        "QualityScore",
        "ConversionsQualified",
        "ConversionRate",
        "CostPerConversion",
        "Revenue",
      ],
      Scope: scope,
      Time: {
        CustomDateRangeStart: { Year: startYear, Month: startMonth, Day: startDay },
        CustomDateRangeEnd: { Year: endYear, Month: endMonth, Day: endDay },
        ReportTimeZone: "PacificTimeUSCanadaTijuana",
      },
      Sort: [{ SortColumn: "Spend", SortOrder: "Descending" }],
    };

    const requestId = await this.submitReport(client, reportRequest);
    return await this.waitForReport(client, requestId);
  }

  async getSearchTermReport(client: ClientConfig, options: {
    startDate: string;
    endDate: string;
    campaignIds?: string[];
  }): Promise<any[]> {
    const [startYear, startMonth, startDay] = options.startDate.split("-").map(Number);
    const [endYear, endMonth, endDay] = options.endDate.split("-").map(Number);

    const scope: any = {
      AccountIds: [parseInt(client.account_id)],
    };
    if (options.campaignIds && options.campaignIds.length > 0) {
      scope.Campaigns = options.campaignIds.map(id => ({
        AccountId: parseInt(client.account_id),
        CampaignId: parseInt(id),
      }));
    }

    const reportRequest = {
      Type: "SearchQueryPerformanceReportRequest",
      ReportName: "Search Term Report",
      Format: "Csv",
      FormatVersion: "2.0",
      ExcludeColumnHeaders: false,
      ExcludeReportFooter: true,
      ExcludeReportHeader: true,
      ReturnOnlyCompleteData: false,
      Aggregation: "Summary",
      Columns: [
        "AccountId",
        "CampaignId",
        "CampaignName",
        "AdGroupId",
        "AdGroupName",
        "KeywordId",
        "Keyword",
        "SearchQuery",
        "Impressions",
        "Clicks",
        "Ctr",
        "AverageCpc",
        "Spend",
        "ConversionsQualified",
        "ConversionRate",
        "CostPerConversion",
        "Revenue",
      ],
      Scope: scope,
      Time: {
        CustomDateRangeStart: { Year: startYear, Month: startMonth, Day: startDay },
        CustomDateRangeEnd: { Year: endYear, Month: endMonth, Day: endDay },
        ReportTimeZone: "PacificTimeUSCanadaTijuana",
      },
      Sort: [{ SortColumn: "Impressions", SortOrder: "Descending" }],
    };

    const requestId = await this.submitReport(client, reportRequest);
    return await this.waitForReport(client, requestId);
  }

  async getConversionPerformance(client: ClientConfig, options: {
    startDate: string;
    endDate: string;
    campaignIds?: string[];
    byGoal: boolean;
  }): Promise<any[]> {
    const [startYear, startMonth, startDay] = options.startDate.split("-").map(Number);
    const [endYear, endMonth, endDay] = options.endDate.split("-").map(Number);

    const scope: any = {
      AccountIds: [parseInt(client.account_id)],
    };
    if (options.campaignIds && options.campaignIds.length > 0) {
      scope.Campaigns = options.campaignIds.map(id => ({
        AccountId: parseInt(client.account_id),
        CampaignId: parseInt(id),
      }));
    }

    const reportRequest = {
      Type: "ConversionPerformanceReportRequest",
      ReportName: "Conversion Performance",
      Format: "Csv",
      FormatVersion: "2.0",
      ExcludeColumnHeaders: false,
      ExcludeReportFooter: true,
      ExcludeReportHeader: true,
      ReturnOnlyCompleteData: false,
      Aggregation: "Summary",
      Columns: buildConversionColumns(options.byGoal),
      Scope: scope,
      Time: {
        CustomDateRangeStart: { Year: startYear, Month: startMonth, Day: startDay },
        CustomDateRangeEnd: { Year: endYear, Month: endMonth, Day: endDay },
        ReportTimeZone: "PacificTimeUSCanadaTijuana",
      },
    };

    const requestId = await this.submitReport(client, reportRequest);
    return await this.waitForReport(client, requestId);
  }

  // ============================================
  // WRITE OPERATIONS
  // ============================================

  async pauseKeywords(client: ClientConfig, adGroupId: string, keywordIds: string[]): Promise<any> {
    const url = `${CAMPAIGN_MGMT_BASE}/Keywords/UpdateKeywords`;
    const keywords = keywordIds.map(id => ({
      Id: parseInt(id),
      Status: "Paused",
    }));
    const body = {
      AdGroupId: adGroupId,
      Keywords: keywords,
    };
    return await this.apiCall(url, body, client, "pauseKeywords");
  }

  async listSharedEntities(client: ClientConfig, entityType: string = "NegativeKeywordList"): Promise<any> {
    const url = `${CAMPAIGN_MGMT_BASE}/SharedEntities/Query`;
    const body = {
      SharedEntityType: entityType,
    };
    return await this.apiCall(url, body, client, "listSharedEntities");
  }

  async addSharedNegatives(client: ClientConfig, sharedListId: string, keywords: Array<{ text: string; match_type?: string }>): Promise<any> {
    const url = `${CAMPAIGN_MGMT_BASE}/SharedListItems/Add`;
    const listItems = keywords.map(kw => ({
      Type: "NegativeKeyword",
      Text: kw.text,
      MatchType: kw.match_type || "Phrase",
    }));
    const body = {
      SharedList: {
        Id: parseInt(sharedListId),
        Type: "NegativeKeywordList",
      },
      ListItems: listItems,
    };
    return await this.apiCall(url, body, client, "addSharedNegatives");
  }

  async updateCampaignBudget(client: ClientConfig, campaignId: string, dailyBudget: number): Promise<any> {
    const url = `${CAMPAIGN_MGMT_BASE}/Campaigns/Update`;
    const body = {
      AccountId: client.account_id,
      Campaigns: [{
        Id: parseInt(campaignId),
        DailyBudget: dailyBudget,
        BudgetType: "DailyBudgetStandard",
      }],
    };
    return await this.apiCall(url, body, client, "updateCampaignBudget");
  }

  getConfig(): Config {
    return this.config;
  }
}

// ============================================
// MCP SERVER
// ============================================

const config = loadConfig();
const adsManager = new BingAdsManager(config);

const server = new Server(
  {
    name: __cliPkg.name,
    version: __cliPkg.version,
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

// Handle list tools
server.setRequestHandler(ListToolsRequestSchema, async () => {
  return { tools: filterTools(tools) };
});

// Handle tool calls
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  try {
    assertWriteAllowed(name);
    // Resolve client from account_id. For Manager accounts: if account_id isn't
    // in config, fall back to a dynamic ClientConfig using the Manager's customer_id.
    // This allows any sub-account to be queried without pre-configuring each one.
    const managerCustomerId = envTrimmed("BING_ADS_CUSTOMER_ID") || Object.values(config.clients)[0]?.customer_id || "";
    const resolveClient = (accountId?: string): ClientConfig => {
      if (accountId) {
        for (const client of Object.values(config.clients)) {
          if (client.account_id === accountId) return client;
        }
        // Manager account fallback: use Manager customer_id with the requested account_id.
        if (managerCustomerId) {
          return { customer_id: managerCustomerId, account_id: accountId, name: `Account ${accountId}`, folder: "/" };
        }
        throw new Error(`No client found for account_id ${accountId}`);
      }
      // Default to first client
      const clients = Object.values(config.clients);
      if (clients.length === 0) throw new Error("No clients configured");
      return clients[0];
    };

    switch (name) {
      case "bing_ads_get_client_context": {
        const cwd = args?.working_directory as string;
        const client = getClientFromWorkingDir(config, cwd);
        if (!client) {
          return {
            content: [{
              type: "text",
              text: JSON.stringify({
                error: "No client found for working directory",
                working_directory: cwd,
                available_clients: Object.entries(config.clients).map(([k, v]) => ({
                  key: k,
                  name: v.name,
                  folder: v.folder,
                })),
              }, null, 2),
            }],
          };
        }
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              client_name: client.name,
              customer_id: client.customer_id,
              account_id: client.account_id,
              folder: client.folder,
            }, null, 2),
          }],
        };
      }

      case "bing_ads_list_campaigns": {
        const client = resolveClient(args?.account_id as string);
        const result = await adsManager.listCampaigns(client);
        return {
          content: [{
            type: "text",
            text: JSON.stringify(safeResponse(result, "listCampaigns"), null, 2),
          }],
        };
      }

      case "bing_ads_get_campaign_performance": {
        // Future date validation
        const today_cp = new Date().toISOString().slice(0, 10);
        if (args?.start_date && (args.start_date as string) > today_cp) {
          return { content: [{ type: "text", text: JSON.stringify(safeResponse({ error: `start_date "${args.start_date}" is in the future. Reports only cover historical data.` }, "getCampaignPerformance"), null, 2) }] };
        }
        const client = resolveClient(args?.account_id as string);
        const result = await adsManager.getCampaignPerformance(client, {
          startDate: args?.start_date as string,
          endDate: args?.end_date as string,
        });
        return {
          content: [{
            type: "text",
            text: JSON.stringify(safeResponse(result, "getCampaignPerformance"), null, 2),
          }],
        };
      }

      case "bing_ads_list_ad_groups": {
        const client = resolveClient(args?.account_id as string);
        const campaignId = args?.campaign_id as string;
        const result = await adsManager.listAdGroups(client, campaignId);
        return {
          content: [{
            type: "text",
            text: JSON.stringify(safeResponse(result, "listAdGroups"), null, 2),
          }],
        };
      }

      case "bing_ads_keyword_performance": {
        // Future date validation
        const today_bkp = new Date().toISOString().slice(0, 10);
        if (args?.start_date && (args.start_date as string) > today_bkp) {
          return { content: [{ type: "text", text: JSON.stringify(safeResponse({ error: `start_date "${args.start_date}" is in the future. Reports only cover historical data.` }, "keywordPerformance"), null, 2) }] };
        }
        const client = resolveClient(args?.account_id as string);
        const result = await adsManager.getKeywordPerformance(client, {
          startDate: args?.start_date as string,
          endDate: args?.end_date as string,
          campaignIds: args?.campaign_ids as string[],
        });
        return {
          content: [{
            type: "text",
            text: JSON.stringify(safeResponse(result, "keywordPerformance"), null, 2),
          }],
        };
      }

      case "bing_ads_search_term_report": {
        // Future date validation
        const today_bstr = new Date().toISOString().slice(0, 10);
        if (args?.start_date && (args.start_date as string) > today_bstr) {
          return { content: [{ type: "text", text: JSON.stringify(safeResponse({ error: `start_date "${args.start_date}" is in the future. Reports only cover historical data.` }, "searchTermReport"), null, 2) }] };
        }
        const client = resolveClient(args?.account_id as string);
        const result = await adsManager.getSearchTermReport(client, {
          startDate: args?.start_date as string,
          endDate: args?.end_date as string,
          campaignIds: args?.campaign_ids as string[],
        });
        return {
          content: [{
            type: "text",
            text: JSON.stringify(safeResponse(result, "searchTermReport"), null, 2),
          }],
        };
      }

      case "bing_ads_pause_keywords": {
        const client = resolveClient(args?.account_id as string);
        const result = await adsManager.pauseKeywords(
          client,
          args?.ad_group_id as string,
          args?.keyword_ids as string[],
        );
        return {
          content: [{
            type: "text",
            text: JSON.stringify(result, null, 2),
          }],
        };
      }

      case "bing_ads_list_shared_entities": {
        const client = resolveClient(args?.account_id as string);
        const result = await adsManager.listSharedEntities(
          client,
          (args?.entity_type as string) || "NegativeKeywordList",
        );
        return {
          content: [{
            type: "text",
            text: JSON.stringify(result, null, 2),
          }],
        };
      }

      case "bing_ads_add_shared_negatives": {
        const client = resolveClient(args?.account_id as string);
        const result = await adsManager.addSharedNegatives(
          client,
          args?.shared_list_id as string,
          args?.keywords as Array<{ text: string; match_type?: string }>,
        );
        return {
          content: [{
            type: "text",
            text: JSON.stringify(result, null, 2),
          }],
        };
      }

      case "bing_ads_update_campaign_budget": {
        const client = resolveClient(args?.account_id as string);
        const result = await adsManager.updateCampaignBudget(
          client,
          args?.campaign_id as string,
          args?.daily_budget as number,
        );
        return {
          content: [{
            type: "text",
            text: JSON.stringify(result, null, 2),
          }],
        };
      }

      case "bing_ads_list_accounts": {
        const result = await adsManager.listAccounts(
          args?.name_filter as string | undefined,
          args?.account_id as string | undefined,
        );
        return {
          content: [{
            type: "text",
            text: JSON.stringify(result, null, 2),
          }],
        };
      }

      case "bing_ads_list_conversion_goals": {
        const client = resolveClient(args?.account_id as string);
        const result = await adsManager.listConversionGoals(client);
        return {
          content: [{
            type: "text",
            text: JSON.stringify(safeResponse(result, "listConversionGoals"), null, 2),
          }],
        };
      }

      case "bing_ads_list_uet_tags": {
        const client = resolveClient(args?.account_id as string);
        const result = await adsManager.listUetTags(client);
        return {
          content: [{
            type: "text",
            text: JSON.stringify(safeResponse(result, "listUetTags"), null, 2),
          }],
        };
      }

      case "bing_ads_create_uet_tag": {
        const client = resolveClient(args?.account_id as string);
        const result = await adsManager.createUetTag(client, args?.name as string, args?.description as string | undefined);
        return {
          content: [{
            type: "text",
            text: JSON.stringify(result, null, 2),
          }],
        };
      }

      case "bing_ads_create_conversion_goal": {
        const client = resolveClient(args?.account_id as string);
        const { account_id: _acct, ...goalArgs } = (args ?? {}) as Record<string, unknown>;
        const result = await adsManager.createConversionGoal(client, goalArgs as unknown as CreateGoalInput);
        return {
          content: [{
            type: "text",
            text: JSON.stringify(result, null, 2),
          }],
        };
      }

      case "bing_ads_update_conversion_goal": {
        const client = resolveClient(args?.account_id as string);
        const { account_id: _acct, goal_id, ...patch } = (args ?? {}) as Record<string, unknown>;
        const result = await adsManager.updateConversionGoal(client, goal_id as string, patch as UpdateGoalInput);
        return {
          content: [{
            type: "text",
            text: JSON.stringify(result, null, 2),
          }],
        };
      }

      case "bing_ads_conversion_performance": {
        const today_cvp = new Date().toISOString().slice(0, 10);
        if (args?.start_date && (args.start_date as string) > today_cvp) {
          return { content: [{ type: "text", text: JSON.stringify(safeResponse({ error: `start_date "${args.start_date}" is in the future. Reports only cover historical data.` }, "getConversionPerformance"), null, 2) }] };
        }
        if (args?.start_date && args?.end_date && (args.end_date as string) < (args.start_date as string)) {
          return { content: [{ type: "text", text: JSON.stringify(safeResponse({ error: `end_date "${args.end_date}" is before start_date "${args.start_date}".` }, "getConversionPerformance"), null, 2) }] };
        }
        const client = resolveClient(args?.account_id as string);
        const result = await adsManager.getConversionPerformance(client, {
          startDate: args?.start_date as string,
          endDate: args?.end_date as string,
          campaignIds: args?.campaign_ids as string[],
          byGoal: (args?.by_goal as boolean) ?? false,
        });
        return {
          content: [{
            type: "text",
            text: JSON.stringify(safeResponse(result, "getConversionPerformance"), null, 2),
          }],
        };
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  } catch (rawError: any) {
    const error = classifyError(rawError);
    logger.error({ error_type: error.name, message: error.message }, "Tool call failed");

    const response: Record<string, unknown> = {
      error: true,
      error_type: error.name,
      message: error.message,
      server: __cliPkg.name,
    };

    if (error instanceof BingAdsAuthError) {
      response.action_required = "Re-authenticate: refresh token may be expired. Update BING_ADS_REFRESH_TOKEN in the env file and restart the server.";
    } else if (error instanceof BingAdsRateLimitError) {
      response.retry_after_ms = error.retryAfterMs;
      response.action_required = `Rate limited. Retry after ${Math.ceil(error.retryAfterMs / 1000)} seconds.`;
    } else if (error instanceof BingAdsServiceError) {
      response.action_required = "Bing Ads API server error. This is transient — retry in a few minutes.";
    } else {
      response.details = rawError.stack;
    }

    // Size-limit error responses through safeResponse to prevent oversized payloads
    const safeErrorResponse = safeResponse(response, "error");
    return {
      isError: true,
      content: [{
        type: "text",
        text: JSON.stringify(safeErrorResponse, null, 2),
      }],
    };
  }
});

// Start server
async function main() {
  // Startup health check: verify OAuth token refresh works
  try {
    const mgr = new BingAdsManager(config);
    await (mgr as any).getAccessToken();
    console.error("[startup] Auth verified: OAuth token refresh succeeded");
  } catch (err: any) {
    console.error(`[STARTUP WARNING] Auth check FAILED: ${err.message}`);
    console.error(`[STARTUP WARNING] MCP will start but ALL API calls will fail until auth is fixed.`);
  }

  const writeMode = isWriteEnabled();
  console.error(
    `[startup] Write mode: ${writeMode ? "ENABLED (mutating tools exposed)" : "DISABLED (read-only; set BING_ADS_MCP_WRITE=true to enable writes)"}`,
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[startup] MCP Bing Ads server running");
}

process.on("SIGTERM", () => {
  console.error("[shutdown] SIGTERM received, exiting");
  process.exit(0);
});

process.on("SIGINT", () => {
  console.error("[shutdown] SIGINT received, exiting");
  process.exit(0);
});

process.on("SIGPIPE", () => {
  // Client disconnected -- expected during shutdown
});

process.on("unhandledRejection", (reason) => {
  console.error("[error] Unhandled promise rejection:", reason);
});

main().catch(console.error);
