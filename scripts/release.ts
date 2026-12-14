#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";

const pkgUrl = new URL("../package.json", import.meta.url);
const pkg = JSON.parse(readFileSync(pkgUrl, "utf8")) as {
  version: string;
  [key: string]: unknown;
};

function parse(version: string): [number, number, number] {
  const match = version.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) throw new Error(`Invalid version: ${version}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

const arg = (process.argv[2] ?? "patch").replace(/^v/, "");
let next: string;
if (/^\d+\.\d+\.\d+$/.test(arg)) {
  next = arg;
} else {
  const [major, minor, patch] = parse(pkg.version);
  if (arg === "major") next = `${major + 1}.0.0`;
  else if (arg === "minor") next = `${major}.${minor + 1}.0`;
  else if (arg === "patch") next = `${major}.${minor}.${patch + 1}`;
  else throw new Error("Usage: bun run release [patch|minor|major|x.y.z]");
}

pkg.version = next;
writeFileSync(pkgUrl, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
console.log(
  `Bumped ${pkg.version === next ? "package" : "version"} to v${next}`,
);

function run(args: string[]): void {
  const result = Bun.spawnSync(["git", ...args], {
    cwd: new URL("..", import.meta.url).pathname,
    stdout: "inherit",
    stderr: "inherit",
  });
  if (result.exitCode !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed with code ${result.exitCode}`,
    );
  }
}

run(["add", "package.json"]);
run(["commit", "-m", `Release v${next}`]);
run(["tag", "-a", `v${next}`, "-m", `v${next}`]);
run(["push"]);
run(["push", "--tags"]);
console.log(`Released v${next}`);
