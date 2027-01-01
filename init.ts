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

      // Incomplete final row (aspect sum below target): render at the
      // target height, left-aligned, instead of stretching to full width
      // (which makes a lone/empty tile below enormously tall).
      const tileFor = ({ item, aspect }, fixed, pct) => {
        const tileW = Math.round(aspect * width)
        const boxProps = fixed
          ? { w: tileW, h: width, help: item.label }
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
              fixed
                ? {
                    image: item.entry.id,
                    w: tileW,
                    h: width,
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
          fixed ? { gap: 4 } : { gap: 4, w: `${pct}%` },
          [
            framed,
            ui.text(item.label, { size: 12, color: "text-weak" }, {
              w: fixed ? tileW : "full",
              maxLines: 1,
              fadeOut: true,
              help: item.label,
            }),
          ],
        )
      }

      return view.Memo("images", memoKey, () =>
        ui.frame(
          { direction: "col", gap: 4, w: "full" },
          rows.map((r, idx) => {
            const partial = idx === rows.length - 1 && r.sum < targetSum
            return ui.frame(
              { direction: "row", w: "full", gap: 4 },
              r.tiles.map((t) => tileFor(t, partial, (t.aspect / r.sum) * 100)),
            )
          }),
        ),
      )
    },
  })
})
