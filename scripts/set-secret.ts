// Stores (or overwrites) one secret in the platform secure store, asked on the TTY with hidden input.
// Run: node scripts/set-secret.ts <name>   e.g. telegram-bot-token
import { SECRET_NAMES, keyringStore, normalizeSecret, ttyAsk } from "../src/config/secrets.ts";

const names: string[] = Object.values(SECRET_NAMES);
const name = process.argv[2];
// Besides the built-in names, any name works: settings.json mcpServers reference secrets as { "secret": "<name>" }.
if (!name || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
  console.error(`usage: node scripts/set-secret.ts <name>\nbuilt-in names: ${names.join(", ")}; or the name of a secret an mcpServers entry references`);
  process.exit(1);
}
const ask = ttyAsk();
if (!ask) throw new Error("no terminal to ask on: run this in a terminal");
const value = normalizeSecret(await ask(name));
if (!value) throw new Error(`secret "${name}" was left empty`);
await keyringStore().set(name, value);
console.error(`stored ${name}`);
