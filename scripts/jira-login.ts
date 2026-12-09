// Fallback for the control panel's Jira login (src/jira/login.ts does the same in the host): opens the browser to authorize rhobot against Atlassian (DCR + PKCE) and stores the tokens in the keychain.
// `pnpm jira-login`; add `--force` to register a new client and choose the site again.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { keyringStore } from "../src/config/secrets.ts";
import { JiraAuth } from "../src/jira/auth.ts";
import { JiraMcp } from "../src/jira/mcp.ts";

const openBrowser = (url: string) => {
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
  spawn(command, [url], { stdio: "ignore", detached: true }).on("error", () => undefined).unref();
};

const auth = new JiraAuth({ store: keyringStore() });
const force = process.argv.includes("--force");
const creds = await auth.login({ openBrowser, force, log: (message) => console.error(message) });
// The site is chosen here, once: with several accessible sites the user picks one.
const sites = await new JiraMcp({ auth }).sites();
if (sites.length === 0) throw new Error("this login can reach no Atlassian site");
let site = sites[0]!;
if (sites.length > 1) {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const answer = await rl.question(sites.map((s, i) => `  ${i + 1}. ${s.url}\n`).join("") + "Which site? ");
  rl.close();
  const picked = sites[Number(answer) - 1];
  if (!picked) throw new Error(`no site numbered "${answer}"`);
  site = picked;
}
await auth.save({ ...(await auth.credentials() ?? creds), cloud_id: site.id });
console.error(`jira: logged in to ${site.url}`);
