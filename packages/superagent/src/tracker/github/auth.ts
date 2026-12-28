/**
 * GitHub credentials: an App (JWT → per-installation token, cached until five
 * minutes before expiry) or a fixed token for development reads and Git.
 * Secrets are fetched through `resolveSecret` on every refresh,
 * never cached beyond the token's own lifetime.
 */
import { createSign } from "node:crypto";
import { githubError } from "./error.js";

const REQUEST_TIMEOUT_MS = 30_000;

/** The GitHub secrets the bot needs, by role. */
export type SecretName = "token" | "appId" | "privateKey" | "webhookSecret";
export type SecretResolver = (name: SecretName) => Promise<string | undefined>;

export interface GitHubAuth {
  token(repo: string): Promise<string>;
  readonly kind: "app" | "token";
}

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

export function appJwt(appId: string, privateKeyPem: string, now = Date.now()): string {
  const iat = Math.floor(now / 1000) - 60;
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64url(JSON.stringify({ iat, exp: iat + 540, iss: appId }));
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${payload}`);
  return `${header}.${payload}.${base64url(signer.sign(privateKeyPem))}`;
}

export class TokenAuth implements GitHubAuth {
  readonly kind = "token" as const;
  constructor(private readonly resolveSecret: SecretResolver) {}
  async token(): Promise<string> {
    const value = await this.resolveSecret("token");
    if (!value) throw new Error("no GitHub token: set github.tokenFile, or `tack auth set SUPERAGENT_GITHUB_TOKEN`");
    return value;
  }
}

interface Installation {
  id: number;
  app_slug: string;
}

export class AppAuth implements GitHubAuth {
  readonly kind = "app" as const;
  private readonly installations = new Map<string, number>();
  private readonly tokens = new Map<number, { token: string; expiresAt: number }>();

  constructor(
    private readonly apiUrl: string,
    private readonly resolveSecret: SecretResolver,
    readonly botLogin: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async jwt(): Promise<string> {
    const appId = await this.resolveSecret("appId");
    const key = await this.resolveSecret("privateKey");
    if (!appId || !key) throw new Error("auth: app needs github.appId and github.privateKeyFile (or `tack auth set SUPERAGENT_GITHUB_APP_ID` / `SUPERAGENT_GITHUB_PRIVATE_KEY`)");
    // Credentials stored on one line keep their newlines escaped.
    return appJwt(appId, key.includes("\\n") ? key.replaceAll("\\n", "\n") : key);
  }

  private async appRequest(method: string, path: string): Promise<unknown> {
    const response = await this.fetchImpl(`${this.apiUrl}${path}`, {
      method,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: { Authorization: `Bearer ${await this.jwt()}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "tack-superagent" },
    });
    if (!response.ok) throw githubError(`GitHub App ${method} ${path}`, response, await response.text());
    return response.json();
  }

  private verifyInstallation(installation: Installation): number {
    if (!Number.isSafeInteger(installation?.id) || installation.id < 1 ||
        !installation.app_slug || `${installation.app_slug}[bot]`.toLowerCase() !== this.botLogin.toLowerCase()) {
      throw new Error(`Expected a GitHub App installation for ${this.botLogin}. Check github.appId, botLogin and repository access.`);
    }
    return installation.id;
  }

  /** Every repository of every installation of this App. */
  async repositories(): Promise<string[]> {
    const installations = (await this.appRequest("GET", "/app/installations?per_page=100")) as Installation[];
    const out: string[] = [];
    for (const installation of installations) {
      const token = await this.installationToken(this.verifyInstallation(installation));
      for (let page = 1; page <= 10; page++) {
        const response = await this.fetchImpl(`${this.apiUrl}/installation/repositories?per_page=100&page=${page}`, {
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "tack-superagent" },
        });
        if (!response.ok) throw githubError("GitHub GET /installation/repositories", response, await response.text());
        const batch = ((await response.json()) as { repositories: { full_name: string }[] }).repositories;
        for (const repo of batch) {
          out.push(repo.full_name);
          this.installations.set(repo.full_name, installation.id);
        }
        if (batch.length < 100) break;
      }
    }
    return out;
  }

  private async installationToken(installation: number): Promise<string> {
    const cached = this.cachedToken(installation);
    if (cached) return cached;
    const minted = (await this.appRequest("POST", `/app/installations/${installation}/access_tokens`)) as { token: string; expires_at: string };
    const expiresAt = Date.parse(minted.expires_at);
    if (!minted.token || !(expiresAt > Date.now())) throw new Error("GitHub did not return a valid installation token");
    this.tokens.set(installation, { token: minted.token, expiresAt });
    return minted.token;
  }

  private cachedToken(installation: number): string | undefined {
    const cached = this.tokens.get(installation);
    return cached && cached.expiresAt - Date.now() > 5 * 60_000 ? cached.token : undefined;
  }

  async token(repo: string): Promise<string> {
    const known = this.installations.get(repo);
    const cached = known === undefined ? undefined : this.cachedToken(known);
    if (cached) return cached;
    // A transfer or reinstall may have changed the repository's installation.
    const installation = this.verifyInstallation((await this.appRequest("GET", `/repos/${repo}/installation`)) as Installation);
    this.installations.set(repo, installation);
    return this.installationToken(installation);
  }
}
