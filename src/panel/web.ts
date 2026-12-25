import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { keyringStore, SECRET_NAMES } from "../config/secrets.ts";
import { hasPanelCookie, pagesBuild, servePages } from "./pages.ts";

// The panel's web process: an entrypoint of its own beside src/main.ts, launched by the supervisor, which sends it the page
// and bundle requests. It holds no state, so it is replaced in an instant and a change to the pages cuts no running turn.
const log = (message: string) => console.error(`${new Date().toISOString()} web: ${message}`);

const token = await keyringStore().get(SECRET_NAMES.panelToken);
// The main process makes the token on its first start; the supervisor starts this one again until it is there.
if (!token) throw new Error("no panel token in the keyring yet");
// Built before the port is told: a bundle that does not build never becomes the one served.
const build = await pagesBuild();

const server = createServer(async (req, res) => {
  const text = (status: number, body: string) => void res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }).end(body);
  try {
    const { pathname } = new URL(req.url ?? "/", "http://127.0.0.1");
    const { port } = server.address() as AddressInfo;
    // A rebinding page reaches 127.0.0.1 under its own hostname; only our own host names pass.
    if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host ?? "")) return text(403, "bad host");
    if (req.method === "GET" && pathname === "/healthz") return text(200, "ok");
    if (!hasPanelCookie(req, token)) return text(401, "unauthorized");
    if (!(await servePages(req, res, pathname, log))) text(404, "not found");
  } catch (error) {
    log(`${req.method} ${req.url}: ${error instanceof Error ? error.stack : String(error)}`);
    if (!res.headersSent) text(500, "error");
  }
});
await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));

const stop = () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2_000);
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
// The supervisor is gone (it holds the other end): nothing would send requests here again.
process.once("disconnect", stop);
process.send?.({ type: "active", port: (server.address() as AddressInfo).port, build });
