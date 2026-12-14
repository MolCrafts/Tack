/**
 * GitHub credentials: an App (JWT → per-installation token, cached until five
 * minutes before expiry) or a fixed token (PAT, `gh auth token`) for
 * development. Secrets are fetched through `resolveSecret` on every refresh,
 * never cached beyond the token's own lifetime.
 */
import { createSign } from "node:crypto";

/** The GitHub secrets the bot needs, by role. */
export type SecretName = "token" | "appId" | "privateKey" | "webhookSecret";
export type SecretResolver = (name: SecretName) => Promise<string | undefined>;

export interface GitHubAuth {
  token(repo: string): Promise<string>;
  /** Login of the authenticated principal for commits ("<slug>[bot]" for an App). */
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

export class AppAuth implements GitHubAuth {
  readonly kind = "app" as const;
  private readonly installations = new Map<string, number>();
  private readonly tokens = new Map<number, { token: string; expiresAt: number }>();

  constructor(
    private readonly apiUrl: string,
    private readonly resolveSecret: SecretResolver,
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
      headers: { Authorization: `Bearer ${await this.jwt()}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "tack-superagent" },
    });
    if (!response.ok) throw new Error(`GitHub App ${method} ${path}: ${response.status} ${await response.text()}`);
    return response.json();
  }

  /** Every repository of every installation of this App. */
  async repositories(): Promise<string[]> {
    const installations = (await this.appRequest("GET", "/app/installations?per_page=100")) as { id: number }[];
    const out: string[] = [];
    for (const installation of installations) {
      const token = await this.installationToken(installation.id);
      for (let page = 1; page <= 10; page++) {
        const response = await this.fetchImpl(`${this.apiUrl}/installation/repositories?per_page=100&page=${page}`, {
          headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "tack-superagent" },
        });
        if (!response.ok) throw new Error(`GitHub GET /installation/repositories: ${response.status} ${await response.text()}`);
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
    const cached = this.tokens.get(installation);
    if (cached !== undefined && cached.expiresAt - Date.now() > 5 * 60_000) return cached.token;
    const minted = (await this.appRequest("POST", `/app/installations/${installation}/access_tokens`)) as { token: string; expires_at: string };
    this.tokens.set(installation, { token: minted.token, expiresAt: Date.parse(minted.expires_at) });
    return minted.token;
  }

  async token(repo: string): Promise<string> {
    let installation = this.installations.get(repo);
    if (installation === undefined) {
      const found = (await this.appRequest("GET", `/repos/${repo}/installation`)) as { id: number };
      installation = found.id;
      this.installations.set(repo, installation);
    }
    return this.installationToken(installation);
  }
}
