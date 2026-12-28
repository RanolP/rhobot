// Checks: the Jira login, its tokens, and what is read and commented with them. Run alone: node scripts/checks/<file>.ts; all of them: node scripts/check.ts.
import assert from "node:assert/strict";
import { finish } from "../check-light.ts";

let passed = false;
try {
  // bl. Regression caught: the login sends no PKCE challenge or ignores the state, so a forged callback is accepted; or the tokens end up anywhere but the keychain secret.
  {
    const { JiraAuth } = await import("../../src/jira/auth.ts");
    const { JiraMcp } = await import("../../src/jira/mcp.ts");
    const { JiraReads, fieldValue, commentHead } = await import("../../src/jira/cards.ts");
    const { createHash } = await import("node:crypto");
    const secrets = new Map<string, string>();
    const store = { get: async (n: string) => secrets.get(n), set: async (n: string, v: string) => void secrets.set(n, v) };
    let clock = 1_000_000_000_000;
    const sent: { url: string; body: string }[] = [];
    let accepted = "tok1"; // the access token the fake MCP currently honours
    let tokenSeq = 1;
    let verifierSeen = "";
    let challengeSeen = "";
    const sites = [{ id: "cloud-1", url: "https://acme.atlassian.net" }];
    const issueRows = [{ key: "P-1", fields: { status: { name: "To Do" }, assignee: { displayName: "Ann" }, parent: null, summary: "First" } }];
    const fake = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const body = String(init?.body ?? "");
      sent.push({ url, body });
      const j = (status: number, value: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(value), { status, headers });
      if (url === "https://mcp.atlassian.com/v2/mcp") {
        if (body === "{}") return new Response("", { status: 401, headers: { "www-authenticate": 'Bearer resource_metadata="https://as.test/prm"' } });
        if ((init?.headers as Record<string, string>)["Authorization"] !== `Bearer ${accepted}`) return new Response("expired", { status: 401 });
        const rpc = JSON.parse(body);
        if (rpc.method === "initialize") return j(200, { jsonrpc: "2.0", id: 1, result: {} }, { "mcp-session-id": "sess" });
        if (rpc.method === "notifications/initialized") return new Response("", { status: 202 });
        const { name, arguments: args } = rpc.params;
        const reply = (value: unknown) => new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(value) }] } })}\n\n`, { status: 200 });
        if (name === "getAccessibleAtlassianResources") return reply(sites);
        if (name === "searchJiraIssuesUsingJql") return reply({ issues: issueRows, args });
        if (name === "listJiraIssueComments") return reply({ startAt: args.startAt, maxResults: 100, total: 1, isLast: true, comments: [{ id: "9", created: "2026-11-01T09:30:00.000+0900", updated: "2026-11-02T09:30:00.000+0900", author: { displayName: "Ann" }, body: "hi" }] });
        // v2 reads "fields" as custom field ids unless fieldsByKeys is true, and answers fields: {} otherwise.
        if (name === "getJiraIssue") return reply({ key: args.issueIdOrKey, fields: args.fieldsByKeys !== true ? {} : args.fields[0] === "description" ? { description: args.responseContentFormat === "html" ? '<p data-local-id="a1">hi</p>' : "hi" } : { summary: "S", labels: [], status: { name: "Done" } } });
        if (name === "addOrEditJiraIssueComment") return reply({ id: "5", created: "2026-11-03T09:30:00.000+0900", author: { displayName: "Bot" }, args });
      }
      if (url === "https://as.test/prm") return j(200, { resource: "https://mcp.atlassian.com/v2/mcp", authorization_servers: ["https://as.test"], scopes_supported: ["read:me", "offline_access", "read:jira:agent-interface", "read:confluence:agent-interface"] });
      if (url === "https://as.test/.well-known/oauth-authorization-server") return j(200, { registration_endpoint: "https://as.test/register", authorization_endpoint: "https://as.test/authorize", token_endpoint: "https://as.test/token" });
      if (url === "https://as.test/register") return j(201, { client_id: "cid" });
      if (url === "https://as.test/token") {
        const form = new URLSearchParams(body);
        if (form.get("grant_type") === "authorization_code") {
          verifierSeen = form.get("code_verifier") ?? "";
          if (form.get("code") !== "the-code") return j(400, { error: "invalid_grant" });
        } else assert.equal(form.get("refresh_token"), "ref1");
        tokenSeq++;
        accepted = `tok${tokenSeq}`;
        return j(200, { access_token: accepted, refresh_token: "ref1", expires_in: 3600, scope: "x" });
      }
      return j(404, {});
    }) as typeof fetch;
    const auth = new JiraAuth({ store, fetch: fake, now: () => clock });
    const open = (mutate: (u: URL) => void) => async (href: string) => {
      const u = new URL(href);
      challengeSeen = u.searchParams.get("code_challenge") ?? "";
      assert.equal(u.searchParams.get("code_challenge_method"), "S256");
      assert.equal(u.searchParams.get("client_id"), "cid");
      // Regression caught: v2's authorization server answers invalid_request to classic scopes (read:jira-work) or a missing resource.
      assert.equal(u.searchParams.get("scope"), "read:me offline_access read:jira:agent-interface");
      assert.equal(u.searchParams.get("resource"), "https://mcp.atlassian.com/v2/mcp");
      const cb = new URL(u.searchParams.get("redirect_uri") as string);
      cb.hostname = "127.0.0.1";
      cb.searchParams.set("code", "the-code");
      cb.searchParams.set("state", u.searchParams.get("state") as string);
      mutate(cb);
      await (await globalThis.fetch(cb)).text();
    };
    await assert.rejects(auth.login({ callbackPort: 0, openBrowser: open((cb) => cb.searchParams.set("state", "forged")) }), /state mismatch/);
    assert.equal(secrets.size, 0);
    const creds = await auth.login({ callbackPort: 0, force: true, openBrowser: open(() => undefined) });
    assert.equal(createHash("sha256").update(verifierSeen).digest("base64url"), challengeSeen);
    assert.deepEqual([...secrets.keys()], ["jira-credentials"]);
    assert.equal(creds.endpoints.token, "https://as.test/token");
    assert.equal(JSON.parse(secrets.get("jira-credentials") as string).refresh_token, "ref1");

    // bm. Regression caught: an expired access token is sent as is (every call 401s) or concurrent callers each burn the single-use refresh token.
    clock += 3600_000;
    const tokenCallsBefore = sent.filter((s) => s.url === "https://as.test/token").length;
    const [a1, a2] = await Promise.all([auth.accessToken(), auth.accessToken()]);
    assert.equal(a1, a2);
    assert.equal(sent.filter((s) => s.url === "https://as.test/token").length, tokenCallsBefore + 1);

    // bn. Regression caught: a 401 mid-session surfaces as an error instead of one refresh and retry; the lone site is not remembered; the search table loses columns.
    const mcp = new JiraMcp({ auth, fetch: fake });
    const reads = new JiraReads(mcp);
    accepted = "revoked-server-side"; // the stored token is now rejected, the refresh hands out a new one
    const table = await reads.search("project = P");
    assert.equal(table, ["KEY  STATUS  ASSIGNEE  PARENT  SUMMARY", "P-1  To Do   Ann       -       First", "", "1 cards"].join("\n"));
    assert.equal(JSON.parse(secrets.get("jira-credentials") as string).cloud_id, "cloud-1");
    await assert.rejects(reads.search("x", { max: 101 }), /max must be/);
    assert.match(await reads.info("P-2"), /^key\s+P-2\nsummary\s+S\nstatus\s+Done\n/);
    assert.equal(await reads.comments("P-1"), `${"─".repeat(72)}\n#0  Ann  2026-11-01 09:30  (edited)  id=9\nhi\n\n1 comments`);

    // Regression caught: overlapping requests share a JSON-RPC id, which the real server answers with one request's result for both (jira_show read a card's fields and description at once and lost the fields).
    const before = sent.length;
    await Promise.all([reads.info("P-2"), reads.show("P-1")]);
    const ids = sent.slice(before).map((s) => (JSON.parse(s.body) as { id: number }).id);
    assert.equal(ids.length, 2);
    assert.notEqual(ids[0], ids[1]);

    // bo. Regression caught: the description views lose the pointer attribute or the markdown read, or a comment post is not markdown through addOrEditJiraIssueComment.
    assert.equal(fieldValue(null), "-");
    assert.equal(fieldValue([{ name: "a" }, { value: "b" }]), "a,b");
    assert.equal(commentHead({ id: "1" }), "-  -  id=1");
    assert.equal(await reads.show("P-1"), "hi");
    assert.equal(await reads.show("P-1", undefined, "html"), '<p data-local-id="a1" ptr="/0">hi</p>');
    assert.equal(await reads.show("P-1", "/0", "html"), '<p data-local-id="a1" ptr="/0">hi</p>');
    await assert.rejects(reads.show("P-1", "/9", "html"), /does not resolve/);
    await assert.rejects(reads.show("P-1", "/0"), /html view only/);
    assert.equal(await reads.commentAdd("P-1", "**ok**"), "posted: Bot  2026-11-03 09:30  id=5");
    const posted = JSON.parse(sent.filter((s) => s.body.includes("addOrEditJiraIssueComment")).at(-1)?.body as string).params.arguments;
    assert.deepEqual([posted.commentBody, posted.contentFormat, posted.issueIdOrKey], ["**ok**", "markdown", "P-1"]);
  }
  passed = true;
} finally {
  await finish(passed);
}
