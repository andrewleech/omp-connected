import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const installer = resolve(import.meta.dir, "../../install.sh");
let root: string;
let home: string;
let commands: string;
let fixture: string;
let log: string;

function executable(name: string, content: string) {
  const path = join(commands, name);
  writeFileSync(path, `#!/bin/bash\nset -eu\n${content}\n`);
  chmodSync(path, 0o755);
}

function bundle(version: string) {
  const stage = join(root, "stage");
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(join(stage, "omp-connected/extension/bin"), { recursive: true });
  mkdirSync(join(stage, "omp-connected/hub/deploy"), { recursive: true });
  writeFileSync(join(stage, "omp-connected/VERSION"), `${version}\n`);
  for (const name of ["ompc", "ompc-send", "ompc-transfer-helper"]) {
    writeFileSync(join(stage, "omp-connected/extension/bin", name), `#!/bin/sh\n# ${version}\n`);
  }
  writeFileSync(join(stage, "omp-connected/hub/deploy/omp-hub.service"), `[Service]\n# ${version}\n`);
  const archive = join(fixture, "omp-connected.tar.gz");
  const result = Bun.spawnSync(["/usr/bin/tar", "-czf", archive, "-C", stage, "omp-connected"]);
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  const hash = createHash("sha256").update(readFileSync(archive)).digest("hex");
  writeFileSync(join(fixture, "SHA256SUMS"), `${hash}  omp-connected.tar.gz\n`);
}

function install(args: string[], extra: Record<string, string> = {}) {
  return Bun.spawnSync(["/bin/bash", installer, ...args], {
    env: { HOME: home, PATH: commands, FIXTURE: fixture, CALL_LOG: log, ...extra },
    stdout: "pipe",
    stderr: "pipe",
  });
}

function success(result: ReturnType<typeof install>) {
  expect({ code: result.exitCode, stderr: result.stderr.toString() }).toEqual({ code: 0, stderr: "" });
}

function calls() {
  return existsSync(log) ? readFileSync(log, "utf8") : "";
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ompc-install-test-"));
  home = join(root, "home");
  commands = join(root, "commands");
  fixture = join(root, "fixture");
  log = join(root, "calls");
  for (const dir of [home, commands, fixture]) mkdirSync(dir);
  // Restrict PATH so prerequisite tests cannot accidentally use host installations.
  for (const name of ["tar", "gzip", "sha256sum", "grep", "mkdir", "mktemp", "rm", "mv", "ln", "touch", "readlink", "dirname", "basename", "cp", "od", "tr"]) {
    symlinkSync(`/usr/bin/${name}`, join(commands, name));
  }
  executable("curl", 'printf "curl %s\\n" "$*" >> "$CALL_LOG"\nwhile [[ $# -gt 0 ]]; do\n  case "$1" in -o) output=$2; shift 2;; http*) url=$1; shift;; *) shift;; esac\ndone\ncp "$FIXTURE/${url##*/}" "$output"');
  executable("omp", 'printf "omp %s\\n" "$*" >> "$CALL_LOG"');
  executable("tmux", ":");
  executable("bun", ":");
  executable("systemctl", 'printf "systemctl %s\\n" "$*" >> "$CALL_LOG"');
  bundle("v1");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("release installer", () => {
  test("installs and updates the client from local release bundles", () => {
    const base = join(home, ".local/share/omp-connected");
    const bin = join(root, "custom-bin");
    success(install(["client"], { OMPC_BIN_DIR: bin, OMPC_VERSION: "v1" }));
    expect(readlinkSync(join(base, "current"))).toBe(join(base, "releases/v1"));
    for (const name of ["ompc", "ompc-send", "ompc-transfer-helper"]) {
      expect(readlinkSync(join(bin, name))).toBe(join(base, "current/extension/bin", name));
    }
    expect(calls()).toContain(`omp plugin link ${base}/current/extension`);
    expect(calls()).toContain("/download/v1/omp-connected.tar.gz");
    bundle("v2");
    success(install(["client"], { OMPC_BIN_DIR: bin, OMPC_VERSION: "v2" }));
    expect(readlinkSync(join(base, "current"))).toBe(join(base, "releases/v2"));
    expect(readFileSync(join(bin, "ompc"), "utf8")).toContain("v2");
  });

  test("finds the default Bun installation for the client outside PATH", () => {
    rmSync(join(commands, "bun"));
    const bunDir = join(home, ".bun/bin");
    mkdirSync(bunDir, { recursive: true });
    symlinkSync("/usr/bin/true", join(bunDir, "bun"));
    success(install(["client"]));
    expect(calls()).toContain("omp plugin link ");
  });

  test("installs and updates the hub without replacing its configuration", () => {
    const base = join(home, ".local/share/omp-connected");
    const env = join(home, ".config/omp-hub/omp-hub.env");
    const unit = join(home, ".config/systemd/user/omp-hub.service");
    success(install(["hub"]));
    expect(readFileSync(env, "utf8")).toContain("OMP_HUB_HOST_TOKEN=");
    expect(lstatSync(env).mode & 0o077).toBe(0);
    expect(readFileSync(unit, "utf8")).toContain("v1");
    writeFileSync(env, "custom configuration\n");
    bundle("v2");
    success(install(["hub"]));
    expect(readlinkSync(join(base, "current"))).toBe(join(base, "releases/v2"));
    expect(readFileSync(env, "utf8")).toBe("custom configuration\n");
    expect(readFileSync(unit, "utf8")).toContain("v2");
    expect(calls()).toContain("systemctl --user enable omp-hub.service");
    expect(calls()).toContain("systemctl --user restart omp-hub.service");
  });

  test("uninstall preserves configuration, state, unrelated executables and the other component", () => {
    const base = join(home, ".local/share/omp-connected");
    const bin = join(home, ".local/bin");
    const config = join(home, ".config/omp-connected");
    const state = join(home, ".local/state/omp-connected");
    success(install(["client"]));
    success(install(["hub"]));
    mkdirSync(config, { recursive: true });
    mkdirSync(state, { recursive: true });
    writeFileSync(join(config, "omp-host.env"), "host settings\n");
    writeFileSync(join(state, "data"), "state\n");
    mkdirSync(join(base, "fork/bin"), { recursive: true });
    writeFileSync(join(base, "fork/bin/omp"), "fork binary\n");
    writeFileSync(join(base, "user-data"), "unrelated data\n");
    rmSync(join(bin, "ompc-send"));
    writeFileSync(join(bin, "ompc-send"), "user executable\n");
    success(install(["uninstall", "client"]));
    expect(calls()).toContain("omp plugin uninstall omp-connected");
    expect(existsSync(join(bin, "ompc"))).toBe(false);
    expect(readFileSync(join(bin, "ompc-send"), "utf8")).toBe("user executable\n");
    expect(existsSync(join(base, "hub-installed"))).toBe(true);
    expect(existsSync(join(base, "current"))).toBe(true);
    success(install(["uninstall", "hub"]));
    expect(calls()).toContain("systemctl --user disable --now omp-hub.service");
    expect(existsSync(join(base, "current"))).toBe(false);
    expect(existsSync(join(base, "releases"))).toBe(false);
    expect(readFileSync(join(base, "fork/bin/omp"), "utf8")).toBe("fork binary\n");
    expect(readFileSync(join(base, "user-data"), "utf8")).toBe("unrelated data\n");
    expect(readFileSync(join(config, "omp-host.env"), "utf8")).toBe("host settings\n");
    expect(readFileSync(join(state, "data"), "utf8")).toBe("state\n");
    expect(existsSync(join(home, ".config/omp-hub/omp-hub.env"))).toBe(true);
  });

  test("client update restarts an installed hub on the shared bundle", () => {
    success(install(["hub"]));
    writeFileSync(log, "");
    bundle("v2");
    success(install(["client"]));
    expect(calls()).toContain("systemctl --user restart omp-hub.service");
  });

  test("keeps the installed client when plugin unlinking fails", () => {
    const base = join(home, ".local/share/omp-connected");
    success(install(["client"]));
    executable("omp", 'echo "unlink failed" >&2; exit 1');
    const result = install(["uninstall", "client"]);
    expect(result.exitCode).not.toBe(0);
    expect(existsSync(join(base, "client-installed"))).toBe(true);
    expect(existsSync(join(home, ".local/bin/ompc"))).toBe(true);
  });

  test("a failed update leaves the previously installed release active", () => {
    const base = join(home, ".local/share/omp-connected");
    success(install(["client"]));
    bundle("v2");
    writeFileSync(join(fixture, "SHA256SUMS"), `${"0".repeat(64)}  omp-connected.tar.gz\n`);
    const result = install(["client"]);
    expect(result.exitCode).not.toBe(0);
    expect(readlinkSync(join(base, "current"))).toBe(join(base, "releases/v1"));
    expect(readFileSync(join(home, ".local/bin/ompc"), "utf8")).toContain("v1");
  });

  test("rejects missing component prerequisites before downloading", () => {
    rmSync(join(commands, "tmux"));
    const client = install(["client"]);
    expect(client.exitCode).not.toBe(0);
    expect(client.stderr.toString()).toContain("tmux");
    expect(calls()).not.toContain("curl ");
    rmSync(join(commands, "bun"));
    const hub = install(["hub"]);
    expect(hub.exitCode).not.toBe(0);
    expect(hub.stderr.toString()).toContain("Bun");
    expect(calls()).not.toContain("curl ");
  });

  test("rejects invalid versions and corrupted or mismatched bundles", () => {
    const base = join(home, ".local/share/omp-connected");
    const invalid = install(["client"], { OMPC_VERSION: "../bad" });
    expect(invalid.exitCode).not.toBe(0);
    expect(calls()).not.toContain("curl ");
    const mismatch = install(["client"], { OMPC_VERSION: "v2" });
    expect(mismatch.exitCode).not.toBe(0);
    expect(existsSync(join(base, "current"))).toBe(false);
    writeFileSync(join(fixture, "SHA256SUMS"), `${"0".repeat(64)}  omp-connected.tar.gz\n`);
    const corrupt = install(["client"]);
    expect(corrupt.exitCode).not.toBe(0);
    expect(existsSync(join(base, "current"))).toBe(false);
  });
});
