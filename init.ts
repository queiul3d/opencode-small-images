import plugin from "@opencode/plugin"
import ui from "@opencode/ui"

// ```images block: one image per line (plain path/URL or ![alt](src)).
// Thumbnails render side by side in a wrapping row.
// Optional first line: `# width=160` sets the thumbnail width in points.
// Absolute local paths are read via Process (cat -> bytes -> FromEncoded)
// because Images.Load/LoadWorkspace confine files to the active workspace.
const DEFAULT_WIDTH = 160

function parse(code) {
  let width = DEFAULT_WIDTH
  const items = []
  for (const raw of String(code).split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    const directive = line.match(/^#\s*width\s*=\s*(\d+)/i)
    if (directive) {
      width = Math.max(80, Math.min(600, Number(directive[1])))
      continue
    }
    if (line.startsWith("#")) continue
    const md = line.match(/^!\[([^\]]*)\]\((.+)\)$/)
    if (md) items.push({ label: md[1] || md[2], src: md[2].trim() })
    else items.push({ label: line, src: line })
  }
  return { width, items }
}

export default plugin.defineWindow((ctx) => {
  const Images = ctx.GetService("Images")
  const Process = ctx.GetService("Process")
  const ConsoleSvc = ctx.GetService("Console")
  const Server = ctx.GetService("Server")
  const changed = ctx.CreateSignal()
  const cache = new Map() // src -> { id, error, pending, catError }

  // Chunked base64 decode with yields between slices so no single frame
  // slice blows the host's 250ms budget.
  async function decodeBase64(data) {
    const bin = atob(data)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i += 8192) {
      const end = Math.min(i + 8192, bin.length)
      for (let j = i; j < end; j++) bytes[j] = bin.charCodeAt(j)
      if (end < bin.length && typeof task !== "undefined" && typeof task.wait === "function") {
        await task.wait(0)
      }
    }
    return bytes
  }

  async function rpcRead(src) {
    const unwrap = (res) => (res.ok ? (res.json?.output?.data ?? res.json?.data ?? null) : null)
    try {
      const data = unwrap(await Server.RequestAsync("POST", "/api/rpc/small-images/read", { input: { path: src } }))
      if (data) return data
    } catch {}
    if (typeof Server.RpcAsync === "function") {
      try {
        return unwrap(await Server.RpcAsync("small-images", "read", { path: src }))
      } catch {}
    }
    return null
  }

  async function rpcStage(src) {
    try {
      const res = await Server.RequestAsync("POST", "/api/rpc/small-images/stage", { input: { path: src } })
      return res.ok ? (res.json?.output?.rel ?? res.json?.rel ?? null) : null
    } catch {
      return null
    }
  }

  async function loadAbsolute(entry, src) {
    // Fastest path: stage a copy inside the workspace, then native
    // LoadWorkspace (host reads off disk + decodes off-thread, id is
    // returned immediately so the tile renders without a JS byte decode).
    const rel = await rpcStage(src)
    if (rel) {
      const id = Images.LoadWorkspace(rel, { maxSize: 1024 })
      if (id) {
        entry.id = id
        entry.pending = false
        changed.Fire()
        return
      }
      ConsoleSvc.Error(`small-images: staged LoadWorkspace failed for ${rel}; falling back`)
    }
    const data = await rpcRead(src).catch(() => null)
    if (data) {
      try {
        entry.id = Images.FromEncoded(await decodeBase64(data))
      } catch (err) {
        ConsoleSvc.Error(`small-images: decode failed for ${src}: ${err}; falling back to cat`)
      }
      if (entry.id) {
        entry.pending = false
        changed.Fire()
        return
      }
    } else {
      ConsoleSvc.Error(`small-images: rpc read unavailable for ${src}; falling back to cat`)
    }
    try {
      const out = await Process.RunAsync({
        program: "cat",
        args: [src],
        encoding: "bytes",
        timeout: 15,
      })
      if (out.ok && out.stdoutBytes) {
        entry.id = Images.FromEncoded(out.stdoutBytes)
        if (!entry.id) entry.error = "could not decode image"
      } else {
        entry.catError = String(out.stderr || out.error || "could not read file").trim()
        ConsoleSvc.Error(`small-images: cat failed for ${src}: ${entry.catError}; trying server load`)
        entry.id = Images.Load(src, { maxSize: 1024 })
      }
    } catch (err) {
      entry.catError = String(err)
      ConsoleSvc.Error(`small-images: Process failed for ${src}: ${entry.catError}; trying server load`)
      try {
        entry.id = Images.Load(src, { maxSize: 1024 })
      } catch (loadErr) {
        entry.error = `${entry.catError} (server load also failed: ${loadErr})`
      }
    }
    entry.pending = false
    changed.Fire()
  }

  function entryFor(src) {
    if (cache.has(src)) return cache.get(src)
    let entry
    if (/^(https?:|data:)/i.test(src)) {
      entry = { id: Images.Load(src, { maxSize: 1024 }), error: null, pending: false }
    } else if (src.startsWith("/")) {
      entry = { id: null, error: null, pending: true, catError: null }
      void loadAbsolute(entry, src)
    } else {
      const id = Images.LoadWorkspace(src, { maxSize: 1024 })
      entry = { id, error: id ? null : "unavailable in workspace", pending: false }
    }
    cache.set(src, entry)
    return entry
  }

  ctx.AddCodeBlock({
    id: "images",
    languages: ["images"],
    render: (view, props) => {
      const { width, items } = parse(props.code)
      if (!items.length) return null

      const loaded = items.map((item) => {
        const entry = entryFor(item.src)
        const state = entry.id ? Images.State(entry.id) : null
        const status = entry.error ? "failed" : state ? state.status : "loading"
        const error =
          entry.error ??
          (status === "failed" && entry.catError
            ? `${entry.catError} (server load: ${state?.error ?? "failed"})`
            : state?.error ?? null)
        return { ...item, entry, state, status, error }
      })
      const memoKey = `${width}|${changed.Version()}|${loaded
        .map((i) => `${i.src}:${i.status}:${i.state?.width ?? ""}x${i.state?.height ?? ""}`)
        .join(",")}`

      const heightOf = (item) => {
        const st = item.state
        return item.status === "loaded" && st?.width
          ? Math.max(60, Math.min(480, Math.round((width * (st.height ?? width)) / st.width)))
          : null
      }
      // Failed/loading tiles match their loaded neighbours; default box otherwise.
      const siblingHeight = loaded.map(heightOf).find((h) => h != null) ?? 170

      return view.Memo("images", memoKey, () =>
        ui.row(
          { gap: 10, wrap: true },
          loaded.map((item) => {
            if (item.status === "failed") {
              return ui.col({ gap: 4 }, [
                ui.box(
                  {
                    w: width,
                    h: siblingHeight,
                    fill: "surface-2",
                    border: "border-weak",
                    radius: 8,
                    center: true,
                  },
                  [ui.icon("image-off", { size: 32, color: "text-weak" })],
                ),
                ui.text(item.label, { size: 12, color: "text-weak" }),
              ])
            }
            const height = heightOf(item) ?? siblingHeight
            // ui.image throws without an image or src, so while an absolute
            // path is still loading via Process (no id yet) show a box instead.
            const imageNode = item.entry.id
              ? ui.image(
                  {
                    image: item.entry.id,
                    w: width,
                    h: height,
                    fit: "contain",
                    radius: 8,
                    preview: true,
                    label: item.label,
                  },
                  ui.text(item.label, { size: 12, color: "text-weak" }),
                )
              : ui.box({
                  w: width,
                  h: height,
                  fill: "surface-2",
                  border: "border-weak",
                  radius: 8,
                })
            return ui.col({ gap: 4 }, [
              imageNode,
              ui.text(item.label, { size: 12, color: "text-weak" }),
            ])
          }),
        ),
      )
    },
  })
})
