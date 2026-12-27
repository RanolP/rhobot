// Checks: the browser of one job (src/browser/shell.ts) keeps two pages at once apart, reaches nothing, and is gone with its files when closed. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { openShell } from "../../src/browser/shell.ts";
import { finish } from "../check-light.ts";

let passed = false;
let reached = 0;
const site = createServer((_req, res) => { reached++; res.end("x"); });
await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
try {
  const shell = await openShell();
  try {
    const url = `http://127.0.0.1:${(site.address() as { port: number }).port}/`;
    const seen = await Promise.all([[300, 1], [200, 2]].map(async ([width, scale]) => {
      const page = await shell.newPage({ width: width!, height: 100, scale: scale! });
      await page.setContent(`<body style="margin:0"><div>${width}</div></body>`);
      const said = await page.evaluate(async (address: string) => [document.body.innerText, innerWidth, await fetch(address, { mode: "no-cors" }).then(() => "reached", () => "refused")], url);
      const { data } = await page.send("Page.captureScreenshot", { format: "png" });
      await assert.rejects(page.evaluate(() => { throw new Error("told"); }), /in the page: Error: told/);
      const png = Buffer.from(data, "base64");
      return [...said, png.readUInt32BE(16), png.readUInt32BE(20)];
    }));
    assert.deepEqual(seen, [["300", 300, "refused", 300, 100], ["200", 200, "refused", 400, 200]]);
    assert.equal(reached, 0);
    const page = await shell.newPage({ width: 100, height: 100 });
    const held = assert.rejects(page.evaluate(() => new Promise(() => {})), /the browser is closed/);
    await shell.close();
    await held;
    await assert.rejects(shell.newPage({ width: 100, height: 100 }), /the browser is closed/);
  } finally {
    await shell.close();
  }
  passed = true;
} finally {
  site.close();
  await finish(passed);
}
