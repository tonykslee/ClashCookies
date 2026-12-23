import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(__dirname, "..");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|js|mjs|cjs)$/.test(name) ? [path] : [];
  });
}

describe("runtime dependencies", () => {
  it("lists only packages that shipped code imports", () => {
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const code = ["src", "scripts", "prisma"]
      .flatMap((dir) => sourceFiles(join(root, dir)))
      .map((file) => readFileSync(file, "utf8"))
      .join("\n");

    const unused = Object.keys(manifest.dependencies).filter((name) => {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return !new RegExp(`(from|require\\(|import\\(|import)\\s*["']${escaped}(/[^"']*)?["']`).test(code);
    });

    expect(unused).toEqual([]);
  });
});
