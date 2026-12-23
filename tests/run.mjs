// Bundles the tests against a stub of the Obsidian API and runs them with
// Node's built-in test runner. The bundle goes to a temporary directory.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import esbuild from "esbuild";

const testsDir = dirname(fileURLToPath(import.meta.url));
const outdir = mkdtempSync(join(tmpdir(), "duplicate-reviewer-tests-"));

try {
    await esbuild.build({
        entryPoints: readdirSync(testsDir)
            .filter((name) => name.endsWith(".test.ts"))
            .map((name) => join(testsDir, name)),
        bundle: true,
        platform: "node",
        format: "cjs",
        outdir,
        outExtension: { ".js": ".cjs" },
        alias: { obsidian: join(testsDir, "obsidian-stub.ts"), src: join(testsDir, "..", "src") },
        logLevel: "warning",
    });
    const files = readdirSync(outdir).map((name) => join(outdir, name));
    const result = spawnSync(process.execPath, ["--test", ...files], { stdio: "inherit" });
    process.exitCode = result.status ?? 1;
} finally {
    rmSync(outdir, { recursive: true, force: true });
}
