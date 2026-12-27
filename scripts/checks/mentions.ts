// Checks: mentions and markup in a message's text. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { formatText } from "../../src/panel/format.ts";
import { finish } from "../check-light.ts";

let passed = false;
try {
    // Regression caught: an @owner/repo mention is not found or not shown as a chip, a plain a/b or an e-mail is taken for one, or the chat script no longer parses.
    {
      const { repoMentions, chipMentions } = await import("../../src/panel/mentions.ts");
      assert.deepEqual(repoMentions("see @acme/rhobot. and @Acme/rhobot, and/or me@x.io/y"), [{ kind: "github-repo", repo: "acme/rhobot" }]);
      assert.equal(
        chipMentions("hi @a/b."),
        `hi <a class="mention" data-repo="a/b" href="https://github.com/a/b" target="_blank" rel="noopener noreferrer" title="GitHub repo a/b">@a/b</a>.`,
      );
      // #<id> mentions of threads: found once each; not a heading, an HTML entity, a URL fragment, or a longer hex run.
      const { threadMentions } = await import("../../src/panel/mentions.ts");
      assert.deepEqual(threadMentions("debug #0a1b2c3d, again #0a1b2c3d and (#abcdef01)"), [{ kind: "thread", id: "0a1b2c3d" }, { kind: "thread", id: "abcdef01" }]);
      assert.deepEqual(threadMentions("## heading &#12345678; x/#0a1b2c3d a#0a1b2c3d #0a1b2c3dff #0a1b2c3"), []);
      assert.equal(chipMentions("see #0a1b2c3d."), `see <a class="mention" data-thread="0a1b2c3d" href="/threads/0a1b2c3d" title="Open the mentioned thread">#0a1b2c3d</a>.`);
      const html = formatText("look at @o/r <x>", "user");
      assert.ok(html.includes(`<a class="mention" data-repo="o/r" href="https://github.com/o/r"`) && html.includes("&lt;x&gt;"), html);
      // The thread's own Telegram-HTML message renders its tags, keeps anything else escaped and closes what it left open.
      const outHtml = formatText(`<b>배포</b>됐어 <code>a&amp;b</code> &lt;b&gt; <script>x</script> <a href="https://x.io/?a=1&amp;b=2">l</a> <i>open`, "telegram");
      assert.ok(outHtml.includes("<b>배포</b>됐어 <code>a&amp;b</code> &lt;b&gt; &lt;script&gt;x&lt;/script&gt; <a href=\"https://x.io/?a=1&amp;b=2\" target=\"_blank\" rel=\"noreferrer\">l</a> <i>open</i>"), outHtml);
    }
  passed = true;
} finally {
  await finish(passed);
}
