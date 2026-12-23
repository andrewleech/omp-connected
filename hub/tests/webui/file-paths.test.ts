import { describe, expect, test } from "bun:test";
import {
  absolutePath,
  breadcrumbs,
  isHostPath,
  joinPath,
  sessionPath,
} from "../../src/webui/lib/file-paths";
import { resolveRelative } from "../../src/webui/lib/file-view";

const cwd = "/home/user/project";

describe("paths inside and outside the session folder", () => {
  test("are relative inside it and absolute elsewhere", () => {
    expect(sessionPath(`${cwd}/a/b.md`, cwd)).toBe("a/b.md");
    expect(sessionPath(`${cwd}/`, cwd)).toBe("");
    expect(sessionPath(`${cwd}-2/a`, cwd)).toBe(`${cwd}-2/a`);
    expect(sessionPath("../other/a", cwd)).toBe("/home/user/other/a");
    expect(sessionPath("/", cwd)).toBe("/");
    expect(sessionPath("~/a", cwd)).toBe("~/a");
    expect(sessionPath("/etc", "/")).toBe("etc");
    expect(isHostPath("/etc")).toBe(true);
    expect(isHostPath("..hidden")).toBe(false);
  });

  test("join, trail and copy from the filesystem root", () => {
    expect(joinPath("/", "etc")).toBe("/etc");
    expect(breadcrumbs(cwd, "/var/log").map((c) => c.path)).toEqual([
      "/",
      "/var",
      "/var/log",
    ]);
    expect(absolutePath(cwd, "/etc/hosts")).toBe("/etc/hosts");
    expect(resolveRelative("/tmp/docs", "../a.png")).toBe("/tmp/a.png");
  });
});
