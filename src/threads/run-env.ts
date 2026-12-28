import { accountSecret } from "../agents/agent-facts.ts";

/**
 * The token a run uses: the default one, or its agent's account's. A missing account token throws rather than falling back,
 * so work meant for one account never runs on another.
 */
export function tokenFor(options: { oauthToken: string; accountToken?: (account: string) => string | undefined }, account: string | undefined): string {
  if (account === undefined) return options.oauthToken;
  const token = options.accountToken?.(account);
  if (token === undefined || token === "") throw new Error(`Claude account "${account}" has no token (secret ${accountSecret(account)}): store one with secret_request`);
  return token;
}
