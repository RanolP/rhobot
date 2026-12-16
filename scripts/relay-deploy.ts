// Deploys the relay (relay/) to the Cloudflare account wrangler is logged in to (or CLOUDFLARE_API_TOKEN), then:
// - makes the host key once and keeps it in the keychain (relay-host-key), handing it to the Worker as the HOST_KEY secret over stdin;
// - stores the workers.dev URL in the keychain (relay-url), where the running rhobot picks it up within a minute.
// Run from the repo root: node scripts/relay-deploy.ts
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { keyringStore } from "../src/config/secrets.ts";
import { RELAY_SECRETS } from "../src/relay/client.ts";
import { WRANGLER_SPEC } from "../src/relay/deploy.ts";

const relayDir = fileURLToPath(new URL("../relay", import.meta.url));
const store = keyringStore();

/** Runs wrangler in relay/; stdout is echoed and returned, stdin is the terminal unless input is given. */
const wrangler = (args: string[], input?: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const child = spawn("npx", ["--yes", WRANGLER_SPEC, ...args], { cwd: relayDir, stdio: [input === undefined ? "inherit" : "pipe", "pipe", "inherit"] });
    let out = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      process.stdout.write(chunk);
    });
    if (input !== undefined) child.stdin?.end(input);
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`wrangler ${args[0]} exited with ${code}`))));
  });

let key = await store.get(RELAY_SECRETS.hostKey);
if (!key) {
  key = randomBytes(32).toString("base64url");
  await store.set(RELAY_SECRETS.hostKey, key);
  console.error("made a new relay host key (keychain: relay-host-key)");
}

const deployed = await wrangler(["deploy"]);
const url = /https:\/\/[a-z0-9.-]+\.workers\.dev/i.exec(deployed)?.[0];
if (!url) throw new Error("no workers.dev URL in the deploy output: is the account's workers.dev subdomain set up (dashboard > Workers & Pages)?");

await wrangler(["secret", "put", "HOST_KEY"], key);
await store.set(RELAY_SECRETS.url, url);
console.error(`relay ready at ${url} (keychain: relay-url); rhobot connects within a minute`);
