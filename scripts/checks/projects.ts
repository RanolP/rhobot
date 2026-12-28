// Checks: projects kept as notes, and what a thread owes them. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { join } from "node:path";
import { finish, tmp } from "../check-light.ts";

let passed = false;
try {
  // w3a. A project outlives its threads: only a tagged project note under projects/ is one, its next step is the first thing
  // not yet done under 다음, and a thread it links cannot end without being told what it owes the note (one that is done asks nothing).
  {
    const { projectDue, projects } = await import("../../src/memory/projects.ts");
    const { markdown } = await import("../../src/panel/whats-new.ts");
    const mem = new (await import("../../src/memory/okf.ts")).OkfMemory(join(tmp, "projects-mem"));
    assert.deepEqual(projects(mem), []);
    const put = (path: string, type: string, tags: string[], body: string) => mem.write(path, { type, title: path, tags }, body);
    put("projects/a/index.md", "project", ["status/active"], "## 다음\n\n- [x] old\n- [ ] ship **it** ([issue](https://x.test/1))\n\n## 스레드\n- [first](/threads/t1): built\n- [again](/threads/t1)");
    put("projects/a/notes.md", "wiki", ["status/active"], "[t](/threads/t3)");
    put("projects/b.md", "project", ["status/done"], "## 다음\n## 스레드\n- [last](/threads/t2)");
    put("projects/c.md", "project", ["idea"], "/threads/t3");
    assert.deepEqual(projects(mem).map((p) => [p.path, p.state, p.next, p.threads]), [["projects/a/index.md", "active", "ship it (issue)", ["t1"]], ["projects/b.md", "done", undefined, ["t2"]]]);
    assert.ok(markdown("- [first](/threads/t1): built [x](/status)").includes('<a href="/threads/t1">first</a>: built [x](/status)'));
    assert.match(projectDue(mem, "t1") ?? "", /projects\/a\/index\.md/);
    for (const id of ["t2", "t3"]) assert.equal(projectDue(mem, id), undefined);
  }
  passed = true;
} finally {
  await finish(passed);
}
