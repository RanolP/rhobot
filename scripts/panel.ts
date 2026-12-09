// Opens the running host's panel in the default browser with the keychain token, which logs the browser in.
// Run: pnpm panel
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { defaultPaths } from "../src/config/paths.ts";
import { loadSettings } from "../src/config/settings.ts";
import { SECRET_NAMES, keyringStore } from "../src/config/secrets.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const settings = await loadSettings({ configDir: defaultPaths().configDir, defaultsDir: `${root}config` });
const token = await keyringStore().get(SECRET_NAMES.panelToken);
if (!token) throw new Error("no panel token in the keychain yet: start rhobot once, it creates one");
execFileSync("open", [`http://127.0.0.1:${settings.panel.port}/?token=${token}`]);
