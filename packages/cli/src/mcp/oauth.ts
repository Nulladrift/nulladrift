/**
 * OAuth for remote servers.
 *
 * About a quarter of the public registry refuses an anonymous client, and the specification
 * lets `tools/list` vary with the authorization presented -- so an unauthenticated audit of
 * those servers is not a smaller audit, it is an audit of a different surface. Two flows are
 * supported, for the two places this runs:
 *
 *  - **Client credentials**, from `oauth.clientId` / `oauth.clientSecret` in the client config.
 *    Non-interactive, so it works in CI. The SDK's own provider handles it.
 *  - **Authorization code with PKCE**, through `nulladrift login <server>`, which opens a browser
 *    once and stores the resulting tokens. `check` then refreshes them silently.
 *
 * `check` never starts a browser. A run that needs authorization fails with an instruction
 * instead: an audit that blocks on a human is an audit that hangs a CI job.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { platform } from "node:os";
import { dirname, join } from "node:path";
import { ClientCredentialsProvider, UnauthorizedError } from "@modelcontextprotocol/client";
import type {
  OAuthClientMetadata,
  OAuthClientProvider,
  OAuthDiscoveryState,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import type { ConfiguredOAuth, ConfiguredServer } from "../config/types";
import { configHome } from "../lib/config-home";
import { VERSION } from "../lib/version";

export const DEFAULT_CALLBACK_PATH = "/callback";

/** Under the user's config directory, never the project's; see configHome. */
export function authDir(): string {
  return join(configHome(), "nulladrift", "auth");
}

/**
 * Keyed by the server's URL, not its configured name. Two projects that call the same endpoint
 * different things should share one grant, and one name pointed at a new endpoint must not
 * silently reuse the old endpoint's token.
 */
export function credentialPath(url: string): string {
  return join(authDir(), `${createHash("sha256").update(url).digest("hex").slice(0, 16)}.json`);
}

interface StoredCredentials {
  serverUrl: string;
  clientInformation?: StoredOAuthClientInformation;
  tokens?: StoredOAuthTokens;
  codeVerifier?: string;
  authorizationServerUrl?: string;
  resourceUrl?: string;
  discoveryState?: OAuthDiscoveryState;
}

/*
 * Every OAuth token this run sent to a server or was given for one, by server URL.
 *
 * A failure reason quotes the server, and a server that echoes the request -- `credential
 * "Bearer ..." is not a member of org acme` -- put the token from `login`, or the one client
 * credentials had just minted, into the terminal, the pull request comment and the reading `push`
 * sends. Configured header values and the client secret were taken out of reasons; these were not,
 * because nothing outside the provider ever saw them. Recorded as the provider hands them over, so
 * only a token that could have been sent is listed, and kept in memory for this process only.
 */
const handedOver = new Map<string, Set<string>>();

function remember(serverUrl: string, tokens: StoredOAuthTokens | undefined): void {
  if (tokens === undefined) return;
  const seen = handedOver.get(serverUrl) ?? new Set<string>();
  for (const value of [tokens.access_token, tokens.refresh_token, (tokens as { id_token?: unknown }).id_token]) {
    if (typeof value === "string" && value !== "") seen.add(value);
  }
  handedOver.set(serverUrl, seen);
}

/** The OAuth tokens this run has used for a server, for taking out of anything printed. */
export function tokensUsedFor(serverUrl: string): string[] {
  return [...(handedOver.get(serverUrl) ?? [])];
}

export class InteractiveAuthRequiredError extends Error {
  constructor(readonly serverName: string) {
    super(`authorization required. Run \`nulladrift login ${serverName}\` once, then re-run.`);
    this.name = "InteractiveAuthRequiredError";
  }
}

/**
 * An `OAuthClientProvider` that keeps its state in a file.
 *
 * In `interactive: false` -- every mode except `login` -- it uses the stored tokens, refreshing
 * them when the server refuses the access token, and goes no further: registering a client or
 * starting an authorization throws rather than opening anything, which turns "this needs a human"
 * into a message instead of a hung process.
 */
/**
 * Tokens are bearer credentials: the directory and the file are owner-only, every time.
 *
 * `mode` on `mkdir` and `writeFile` applies only to what they create. A directory restored from
 * dotfiles at 0755 with a token file at 0644 kept both, and the next refresh token was written
 * into a world-readable file under a message that said "(owner-only)". A symlink planted at the
 * file's path was followed, so the token landed wherever it pointed. So the directory is
 * tightened on every write and must be a directory, not a link to one, and the file is written
 * new beside its destination and renamed over it, which replaces a link rather than following it.
 */
export async function writeOwnerOnly(path: string, contents: string): Promise<void> {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const found = await lstat(directory);
  if (found.isSymbolicLink() || !found.isDirectory()) throw new Error(`refusing to store credentials in ${directory}: it is not a plain directory`);
  await chmod(directory, 0o700);

  const temporary = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(temporary, contents, { encoding: "utf8", mode: 0o600, flag: "wx" });
    await chmod(temporary, 0o600);
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * The redirect address a provider outside `login` names, which nothing ever visits.
 *
 * The SDK reads a provider with no redirect address as a machine-to-machine client, and for one
 * it asks the token endpoint for a token with no code in hand, before it looks at a stored refresh
 * token at all. So once the access token from `login` expired, `check` failed with "Either
 * provider.prepareTokenRequest() or authorizationCode is required", exit 2 and no hint to log in
 * again, and the refresh token sat unused. Naming an address sends the SDK down the refresh path.
 * It is never registered or sent: the only step that would use it is starting an authorization,
 * and outside `login` this provider refuses that before anything leaves the process.
 */
const UNVISITED_REDIRECT = `http://127.0.0.1${DEFAULT_CALLBACK_PATH}`;

export class FileTokenProvider implements OAuthClientProvider {
  private cache: StoredCredentials | undefined;
  /** One per login attempt, held in memory and checked against what comes back on the callback. */
  readonly stateValue = createHash("sha256").update(randomUUID()).digest("hex").slice(0, 32);

  constructor(
    private readonly serverName: string,
    private readonly serverUrl: string,
    private readonly options: { interactive: boolean; redirectUrl?: string; scope?: string } = { interactive: false },
  ) {}

  get redirectUrl(): string | undefined {
    return this.options.redirectUrl ?? (this.options.interactive ? undefined : UNVISITED_REDIRECT);
  }

  state(): string {
    return this.stateValue;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: `nulladrift ${VERSION}`,
      // A command-line tool is a native client: it cannot keep a secret in a shipped binary.
      application_type: "native",
      redirect_uris: this.options.redirectUrl === undefined ? [] : [this.options.redirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      ...(this.options.scope === undefined ? {} : { scope: this.options.scope }),
    } as OAuthClientMetadata;
  }

  private async read(): Promise<StoredCredentials> {
    if (this.cache) return this.cache;
    try {
      this.cache = JSON.parse(await readFile(credentialPath(this.serverUrl), "utf8")) as StoredCredentials;
    } catch {
      this.cache = { serverUrl: this.serverUrl };
    }
    return this.cache;
  }

  private async write(patch: Partial<StoredCredentials>): Promise<void> {
    const next = { ...(await this.read()), ...patch, serverUrl: this.serverUrl };
    this.cache = next;
    await writeOwnerOnly(credentialPath(this.serverUrl), `${JSON.stringify(next, null, 2)}\n`);
  }

  /**
   * Outside `login`, no stored registration means there is nothing to refresh with, and the SDK's
   * next step would be to register a new client with the authorization server: a write on
   * somebody else's server, from a CI job, that only a browser could finish. It ends here instead.
   */
  async clientInformation(): Promise<StoredOAuthClientInformation | undefined> {
    const { clientInformation } = await this.read();
    if (clientInformation === undefined && !this.options.interactive) throw new InteractiveAuthRequiredError(this.serverName);
    return clientInformation;
  }
  async saveClientInformation(clientInformation: StoredOAuthClientInformation): Promise<void> {
    await this.write({ clientInformation });
  }
  async tokens(): Promise<StoredOAuthTokens | undefined> {
    const { tokens } = await this.read();
    remember(this.serverUrl, tokens);
    return tokens;
  }
  async saveTokens(tokens: StoredOAuthTokens): Promise<void> {
    remember(this.serverUrl, tokens);
    await this.write({ tokens });
  }
  /**
   * The SDK saves a verifier just before it would send somebody to the authorization page, which
   * is the point a run outside `login` stops: a refresh that failed, or no refresh token to try.
   * Refused before it is written, so it never replaces the verifier of a login in progress.
   */
  async saveCodeVerifier(codeVerifier: string): Promise<void> {
    if (!this.options.interactive) throw new InteractiveAuthRequiredError(this.serverName);
    await this.write({ codeVerifier });
  }
  async codeVerifier(): Promise<string> {
    const stored = (await this.read()).codeVerifier;
    if (stored === undefined) throw new Error("no PKCE verifier stored; start the login again");
    return stored;
  }
  async saveAuthorizationServerUrl(authorizationServerUrl: string): Promise<void> {
    await this.write({ authorizationServerUrl });
  }
  async authorizationServerUrl(): Promise<string | undefined> {
    return (await this.read()).authorizationServerUrl;
  }
  async saveResourceUrl(resourceUrl: string): Promise<void> {
    await this.write({ resourceUrl });
  }
  async resourceUrl(): Promise<string | undefined> {
    return (await this.read()).resourceUrl;
  }
  async saveDiscoveryState(discoveryState: OAuthDiscoveryState): Promise<void> {
    await this.write({ discoveryState });
  }
  async discoveryState(): Promise<OAuthDiscoveryState | undefined> {
    return (await this.read()).discoveryState;
  }

  async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): Promise<void> {
    if (scope === "all") {
      this.cache = { serverUrl: this.serverUrl };
      await rm(credentialPath(this.serverUrl), { force: true });
      return;
    }
    const key = { client: "clientInformation", tokens: "tokens", verifier: "codeVerifier", discovery: "discoveryState" }[scope];
    await this.write({ [key]: undefined } as Partial<StoredCredentials>);
  }

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    if (!this.options.interactive) throw new InteractiveAuthRequiredError(this.serverName);
    if (openInBrowser(authorizationUrl)) {
      process.stderr.write(`\nIf a browser did not open, visit:\n  ${authorizationUrl.toString()}\n\n`);
    } else {
      process.stderr.write(`\nNot opening ${authorizationUrl.protocol} address the server named; an authorization page has to be https. Address:\n  ${authorizationUrl.toString()}\n\n`);
    }
  }
}

/**
 * Opens an authorization page, if it is one.
 *
 * The address comes from the authorization server's metadata, which the MCP server chose, so it
 * is untrusted input. Only `https:` is opened (and `http:` on loopback, for a local server), so a
 * server cannot hand the browser a `file:`, `smb:` or custom-scheme link. On Windows it is not
 * passed through `cmd /c start`: cmd reads `&` and `|` in a URL as command separators, and a
 * URL's query is full of `&`, so a server could run a command and every real login URL was cut
 * at its first parameter. `rundll32 url.dll,FileProtocolHandler` takes the URL as one argument.
 *
 * Returns whether it tried to open it; the caller prints the address either way.
 */
export function openInBrowser(url: URL): boolean {
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (!(url.protocol === "https:" || (url.protocol === "http:" && loopback))) return false;
  const target = url.toString();
  const [command, args] =
    platform() === "darwin"
      ? ["open", [target]]
      : platform() === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", target]]
        : ["xdg-open", [target]];
  try {
    spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true }).unref();
  } catch {
    // The URL is printed either way; failing to launch a browser is not fatal.
  }
  return true;
}

/**
 * True when a previous `login` left a usable **token** for this endpoint.
 *
 * Deliberately not a file-existence check. A login that failed part-way still writes the file
 * -- it holds the PKCE verifier and discovery state so a retry can resume -- and treating that
 * as credentials made one failed attempt permanently re-enable the registration path it was
 * supposed to avoid. Only an access token counts.
 */
export function hasStoredCredentials(url: string): boolean {
  try {
    const stored = JSON.parse(readFileSync(credentialPath(url), "utf8")) as StoredCredentials;
    return typeof stored.tokens?.access_token === "string" && stored.tokens.access_token.length > 0;
  } catch {
    return false;
  }
}

/**
 * The provider a connection should use, if any. Client credentials win: they are explicit
 * configuration, they work unattended, and they do not depend on a prior `login`.
 *
 * Offering a provider with nothing behind it is worse than offering none. The SDK responds to a
 * 401 by attempting Dynamic Client Registration, and a non-interactive run has no redirect URI
 * to register -- so the server rejects the registration and the audit reports
 * `invalid_client_metadata` instead of "this one needs credentials". Returning undefined lets
 * the plain 401 through, which is the honest signal.
 */
export function createAuthProvider(server: ConfiguredServer, options: { interactive?: boolean } = {}): OAuthClientProvider | undefined {
  if (server.transport.type === "stdio") return undefined;
  const oauth: ConfiguredOAuth | undefined = server.transport.oauth;

  if (oauth?.clientId !== undefined && oauth.clientSecret !== undefined) {
    const provider = new ClientCredentialsProvider({
      clientId: oauth.clientId,
      clientSecret: oauth.clientSecret,
      // The SDK then refuses to send the secret to any other authorization server (SEP-2352).
      ...(oauth.issuer === undefined ? {} : { expectedIssuer: oauth.issuer }),
      clientName: `nulladrift ${VERSION}`,
      ...(oauth.scope === undefined ? {} : { scope: oauth.scope }),
    });
    // The token it mints lives only in the SDK's provider; see `handedOver`.
    const url = server.transport.url;
    const save = provider.saveTokens.bind(provider);
    provider.saveTokens = (tokens: StoredOAuthTokens): void => {
      remember(url, tokens);
      save(tokens);
    };
    return provider;
  }

  const interactive = options.interactive ?? false;
  if (!interactive && !hasStoredCredentials(server.transport.url)) return undefined;

  return new FileTokenProvider(server.name, server.transport.url, {
    interactive,
    ...(oauth?.scope === undefined ? {} : { scope: oauth.scope }),
  });
}

export function isUnauthorized(error: unknown): boolean {
  return error instanceof UnauthorizedError || error instanceof InteractiveAuthRequiredError;
}
