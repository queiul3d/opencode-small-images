import plugin from "@opencode/plugin"
import ui from "@opencode/ui"

// ```images block: one image per line (plain path/URL or ![alt](src)).
// Renders as justified rows: each row fills the pane width with tiles at
// one uniform height, widths proportional to aspect ratio.
// Optional first line: `# width=160` sets the target row height in points
// at a 640pt reference pane width (rows break at aspect-sum 640/width).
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
  const WindowsSvc = ctx.GetService("Windows")
  const LayoutSvc = ctx.GetService("Layout")
  const changed = ctx.CreateSignal()
  const cache = new Map() // src -> { id, error, pending, catError }
  // Serialize absolute-path loads: concurrent Process spawns collide.
  let loadChain = Promise.resolve()
  function enqueueAbsolute(entry, src) {
    loadChain = loadChain.then(() => loadAbsolute(entry, src)).catch(() => {})
    return loadChain
  }

  async function loadAbsolute(entry, src) {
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
      void enqueueAbsolute(entry, src)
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

      // Justified rows: tile widths grow in proportion to aspect ratio and
      // each tile box carries that aspect, so every tile in a row lands at
      // the same height and the row fills the pane width exactly (no
      // measured container width needed). `# width=N` sets the target row
      // height at a 640pt reference pane width: rows break once their
      // aspect sum reaches 640/N (default width 160 -> sum 4).
      const aspectOf = (item) => {
        const st = item.state
        return item.status === "loaded" && st?.width && st?.height ? st.width / st.height : null
      }
      const knownAspects = loaded.map(aspectOf).filter((a) => a != null).sort((a, b) => a - b)
      const defaultAspect = knownAspects.length
        ? knownAspects[Math.floor(knownAspects.length / 2)]
        : 1
      const targetSum = Math.max(1, 640 / width)
      const rows = []
      let row = []
      let sum = 0
      for (const item of loaded) {
        const aspect = aspectOf(item) ?? defaultAspect
        row.push({ item, aspect })
        sum += aspect
        if (sum >= targetSum || row.length >= 4) {
          rows.push({ tiles: row, sum })
          row = []
          sum = 0
        }
      }
      if (row.length) rows.push({ tiles: row, sum })

      // Definite pane width estimate: flex/percentage widths shrink-wrap
      // inside the code-block container, so justified rows are sized in
      // points from the window bounds (minus nav sidebar, file sidebar
      // when open, an open side region, and message padding).
      const paneWidth = (() => {
        try {
          const b = typeof WindowsSvc.ParentBounds === "function" ? WindowsSvc.ParentBounds() : null
          if (!b?.width) return null
          let w = b.width - 348
          try {
            const sb = typeof LayoutSvc.PanelSidebar === "function" ? LayoutSvc.PanelSidebar() : null
            if (sb?.opened && sb.width) w -= sb.width
          } catch {}
          try {
            if (typeof LayoutSvc.RegionOpen === "function" && LayoutSvc.RegionOpen()) w -= 360
          } catch {}
          return Math.max(320, Math.round(w))
        } catch {
          return null
        }
      })()

      // Incomplete final row (aspect sum below target): render at the
      // target height, left-aligned, instead of stretching to full width
      // (which makes a lone/empty tile below enormously tall).
      // dims=null falls back to percentage widths (no definite pane width).
      const tileFor = ({ item, aspect }, dims, pct) => {
        const tileW = dims ? dims.w : Math.round(aspect * width)
        const boxProps = dims
          ? { w: dims.w, h: dims.h, help: item.label }
          : { w: "full", aspect, help: item.label }
        let framed
        if (item.status === "failed") {
          framed = ui.box(
            {
              ...boxProps,
              fill: "surface-2",
              border: "border-weak",
              radius: 8,
              center: true,
            },
            [ui.icon("image-off", { size: 24, color: "text-weak" })],
          )
        } else if (item.entry.id) {
          framed = ui.box({ ...boxProps, radius: 8 }, [
            ui.image(
              dims
                ? {
                    image: item.entry.id,
                    w: dims.w,
                    h: dims.h,
                    fit: "contain",
                    radius: 8,
                    preview: true,
                    label: item.label,
                    help: item.label,
                  }
                : {
                    image: item.entry.id,
                    w: "full",
                    h: "full",
                    fit: "contain",
                    radius: 8,
                    preview: true,
                    label: item.label,
                    help: item.label,
                  },
              ui.text(item.label, { size: 12, color: "text-weak" }),
            ),
          ])
        } else {
          // Still loading via Process (no id yet): plain empty box.
          framed = ui.box({
            ...boxProps,
            fill: "surface-2",
            border: "border-weak",
            radius: 8,
          })
        }
        return ui.col(
          dims ? { gap: 4, w: dims.w } : { gap: 4, w: `${pct}%` },
          [
            framed,
            ui.text(item.label, { size: 12, color: "text-weak" }, {
              w: dims ? dims.w : "full",
              maxLines: 1,
              fadeOut: true,
              help: item.label,
            }),
          ],
        )
      }

      const memoKey2 = `${memoKey}|${paneWidth ?? ""}`
      return view.Memo("images", memoKey2, () =>
        ui.frame(
          { direction: "col", gap: 4, w: paneWidth ?? "full" },
          rows.map((r, idx) => {
            const partial = idx === rows.length - 1 && r.sum < targetSum
            const rowH = paneWidth ? (paneWidth - 4 * (r.tiles.length - 1)) / r.sum : null
            return ui.frame(
              { direction: "row", w: paneWidth ?? "full", gap: 4 },
              r.tiles.map((t) => {
                const dims = partial
                  ? { w: Math.round(t.aspect * width), h: width }
                  : rowH
                    ? { w: Math.max(1, Math.round(t.aspect * rowH)), h: Math.round(rowH) }
                    : null
                return tileFor(t, dims, (t.aspect / r.sum) * 100)
              }),
            )
          }),
        ),
      )
    },
  })
})
