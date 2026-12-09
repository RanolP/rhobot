import type { SecretStore } from "../config/secrets.ts";
import { SECRET_NAMES } from "../config/secrets.ts";
import type { Endpoints, McpCredentials } from "../mcp/oauth.ts";
import { CALLBACK_PORT, McpOAuth, McpOAuthError } from "../mcp/oauth.ts";

export { CALLBACK_PORT };
export type { Endpoints };

/** Atlassian's MCP endpoint. The CLI this was ported from used /v1/mcp, which is deprecated. */
export const MCP_URL = "https://mcp.atlassian.com/v2/mcp";
export const PROTOCOL_VERSION = "2025-06-18";
/** What rhobot asks for out of the scopes the resource advertises: Jira, the identity calls, and a refresh token. */
const WANTED_SCOPE = (scope: string) => scope.includes(":jira:") || ["read:me", "read:account", "offline_access"].includes(scope);
/** Cloudflare fronts the MCP hosts and refuses the default fetch agent in some cases; any named agent gets through. */
export const USER_AGENT = "rhobot-jira";

export class JiraError extends McpOAuthError {}

/** Everything the keychain holds for Jira, as one JSON secret: never in settings. */
export type Credentials = McpCredentials & { cloud_id?: string };

/** The generic MCP OAuth client with Atlassian's endpoint, scopes and keychain entry. */
export class JiraAuth extends McpOAuth<Credentials> {
  constructor(options: { store: SecretStore; mcpUrl?: string; fetch?: typeof fetch; now?: () => number }) {
    super({
      store: options.store,
      mcpUrl: options.mcpUrl ?? MCP_URL,
      secretName: SECRET_NAMES.jiraCredentials,
      clientName: "rhobot-jira",
      userAgent: USER_AGENT,
      label: "Jira",
      loginHint: "log in from the control panel (Jira section)",
      wantedScope: WANTED_SCOPE,
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.now ? { now: options.now } : {}),
    });
  }
}
