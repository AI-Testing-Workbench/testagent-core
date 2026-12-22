import { afterEach, expect, test } from "bun:test"
import { $ } from "bun"
import fs from "fs/promises"
import path from "path"
import { Effect } from "effect"
import { Snapshot } from "../../src/snapshot"
import { Instance } from "../../src/project/instance"
import { WithInstance } from "../../src/project/with-instance"
import { Global } from "@opencode-ai/core/global"
import { Hash } from "@opencode-ai/core/util/hash"
import { disposeAllInstances, provideInstance, tmpdir } from "../fixture/fixture"

afterEach(async () => {
  await disposeAllInstances()
})

test("retains cloud sandbox snapshots and restores normal cleanup locally", async () => {
  await using tmp = await tmpdir({ git: true, config: { snapshot: true } })
  const previous = process.env.TESTAGENT_CLOUD_MODE
  process.env.TESTAGENT_CLOUD_MODE = "1"
  try {
    await WithInstance.provide({
      directory: tmp.path,
      fn: async () => {
        const run = <A>(body: (snapshot: Snapshot.Interface) => Effect.Effect<A>) =>
          Effect.runPromise(
            Effect.gen(function* () {
              return yield* body(yield* Snapshot.Service)
            }).pipe(provideInstance(tmp.path), Effect.provide(Snapshot.defaultLayer)),
          )
        await fs.writeFile(path.join(tmp.path, "test.txt"), "retained")
        const hash = await run((snapshot) => snapshot.track())
        expect(hash).toBeTruthy()
        await fs.writeFile(path.join(tmp.path, "test.txt"), "newer")
        expect(await run((snapshot) => snapshot.track())).not.toBe(hash)
        const dir = path.join(Global.Path.data, "snapshot", Instance.project.id, Hash.fast(Instance.worktree))
        expect((await $`git --git-dir=${dir} config --local --get gc.auto`.text()).trim()).toBe("0")
        const object = path.join(dir, "objects", hash!.slice(0, 2), hash!.slice(2))
        const old = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000)
        const objects = path.join(dir, "objects")
        for (const folder of await fs.readdir(objects, { withFileTypes: true })) {
          if (!folder.isDirectory() || folder.name.length !== 2) continue
          for (const name of await fs.readdir(path.join(objects, folder.name))) {
            await fs.utimes(path.join(objects, folder.name, name), old, old)
          }
        }
        await run((snapshot) => snapshot.cleanup())
        expect(
          await fs
            .stat(object)
            .then(() => true)
            .catch(() => false),
        ).toBe(true)
        expect((await $`git --git-dir=${dir} config --local --get gc.auto`.text()).trim()).toBe("0")
        delete process.env.TESTAGENT_CLOUD_MODE
        await run((snapshot) => snapshot.cleanup())
        expect((await $`git --git-dir=${dir} config --local --get gc.auto`.nothrow().quiet()).exitCode).toBe(1)
        expect((await $`git --git-dir=${dir} cat-file -e ${hash}`.nothrow().quiet()).exitCode).not.toBe(0)
      },
    })
  } finally {
    if (previous === undefined) delete process.env.TESTAGENT_CLOUD_MODE
    else process.env.TESTAGENT_CLOUD_MODE = previous
  }
}, 30000)
