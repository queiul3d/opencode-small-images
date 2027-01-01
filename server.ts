import { Plugin } from "@opencode/plugin"
import { readFile } from "node:fs/promises"
import { SmallImages } from "./rpc.ts"

// Server part: reads image files in-process so the GUI half does not need
// to spawn `cat` per image (the slow path). Paths are local to this machine.
export default Plugin.define({
  id: "small-images",
  async setup(ctx) {
    try {
      await ctx.rpc.register(SmallImages, {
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
