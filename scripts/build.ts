import { build } from "esbuild"
import { mkdir, copyFile } from "node:fs/promises"

await mkdir("dist", { recursive: true })
await Promise.all([
  build({
    entryPoints: {
      main: "src/desktop/main.ts",
      preload: "src/desktop/preload.ts",
      worker: "src/core/worker.ts",
    },
    bundle: true,
    platform: "node",
    format: "cjs",
    external: ["electron"],
    target: "node24",
    outdir: "dist",
    outExtension: { ".js": ".cjs" },
    legalComments: "eof",
  }),
  build({
    entryPoints: ["src/ui/index.tsx"],
    bundle: true,
    platform: "browser",
    target: "chrome140",
    outfile: "dist/ui.js",
    loader: { ".woff2": "file" },
    jsx: "automatic",
    minify: true,
  }),
  copyFile("licenses/Obscura-LICENSE", "dist/Obscura-LICENSE"),
  copyFile("licenses/Obscura-NOTICE", "dist/Obscura-NOTICE"),
  copyFile("src/ui/index.html", "dist/index.html"),
  copyFile("src/ui/icon.png", "dist/icon.png"),
  copyFile("node_modules/@fontsource-variable/pretendard/LICENSE", "dist/Pretendard-LICENSE"),
])
