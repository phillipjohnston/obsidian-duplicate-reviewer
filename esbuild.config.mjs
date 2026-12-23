import esbuild from "esbuild";
import process from "process";
import builtins from "builtin-modules";

const prod = process.argv[2] === "production";

const context = await esbuild.context({
    entryPoints: ["src/main.ts"],
    bundle: true,
    external: ["obsidian", "electron", ...builtins],
    format: "cjs",
    target: "es2018",
    logLevel: "info",
    sourcemap: prod ? false : "inline",
    sourcesContent: !prod,
    treeShaking: true,
    outfile: "main.js",
});

if (prod) {
    try {
        await context.rebuild();
    } catch {
        process.exitCode = 1; // esbuild has already printed the errors
    }
    await context.dispose();
} else {
    await context.watch();
}
