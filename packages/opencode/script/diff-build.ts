// testagent_change - new file
// Avoid a Bun 1.4.5 Windows bundler crash in diff's ESM entry.
import { createRequire } from "node:module"

export const diff = {
  name: "diff-cjs",
  setup(build: Bun.PluginBuilder) {
    build.onResolve({ filter: /^diff$/ }, (args) => ({ path: createRequire(args.importer).resolve("diff") }))
  },
}
