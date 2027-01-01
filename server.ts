import { Plugin } from "@opencode/plugin"
import { copyFile, mkdir, readFile, stat } from "node:fs/promises"
import { basename, join } from "node:path"
import { SmallImages } from "./rpc.ts"

// Server part: reads image files in-process so the GUI half does not need
// to spawn `cat` per image (the slow path). Paths are local to this machine.
export default Plugin.define({
  id: "small-images",
  async setup(ctx) {
    try {
      await ctx.rpc.register(SmallImages, {
        stage: async (input, context) => {
          try {
            const dir = ctx.location?.directory
            if (!dir) return context.error("not_found", "no workspace directory", { path: input.path })
            const srcStat = await stat(input.path)
            const cacheDir = join(dir, ".small-images-cache")
            await mkdir(cacheDir, { recursive: true })
            const name = `${basename(input.path).replace(/[^A-Za-z0-9._-]/g, "_")}.${srcStat.size}`
            const dest = join(cacheDir, name)
            let needsCopy = true
            try {
              needsCopy = (await stat(dest)).size !== srcStat.size
            } catch {}
            if (needsCopy) await copyFile(input.path, dest)
            return { rel: `.small-images-cache/${name}` }
          } catch (err) {
            return context.error("not_found", String(err), { path: input.path })
          }
        },
        read: async (input, context) => {
          try {
            const buf = await readFile(input.path)
            return { data: Buffer.from(buf).toString("base64") }
          } catch (err) {
            return context.error("not_found", String(err), { path: input.path })
          }
        },
      })
    } catch (err) {
      console.error(`small-images: rpc register failed: ${err}`)
    }
  },
})
