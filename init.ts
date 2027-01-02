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
  let WorkspaceSvc = null
  try {
    WorkspaceSvc = ctx.GetService("Workspace")
  } catch {}
  let SessionsSvc = null
  try {
    SessionsSvc = ctx.GetService("Sessions")
  } catch {}
  const changed = ctx.CreateSignal()
  const cache = new Map() // src -> { id, error, pending, catError }

  // Folio favorites via Folio's HTTP API (so Folio itself updates its
  // state/UI), keyed by the UUID in the media filename:
  //   GET  /api/media/<id>            -> { ..., favorite: bool }
  //   PUT  /api/media/<id>/favorite   -> { ..., favorite: bool }
  //        header X-Folio: 1, body {"favorite": bool}
  // Base URL is discovered from ~/.folio/server.json.
  const favCache = new Map() // src -> boolean
  const favPending = new Set()
  const favBaseCache = new Map() // home -> base url
  function folioInfo(src) {
    const m = src.match(/^(.+)\/\.folio\/media\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.[A-Za-z0-9]+$/i)
    return m ? { home: m[1], id: m[2] } : null
  }
  async function folioBase(info) {
    if (favBaseCache.has(info.home)) return favBaseCache.get(info.home)
    let base = "http://127.0.0.1:17530"
    try {
      const out = await Process.RunAsync({
        program: "cat",
        args: [`${info.home}/.folio/server.json`],
        timeout: 10,
      })
      const m = String(out.stdout || "").match(/"url"\s*:\s*"([^"]+)"/)
      if (m) base = m[1]
    } catch {}
    favBaseCache.set(info.home, base)
    return base
  }
  async function favRequest(info, method, path, body) {
    const base = await folioBase(info)
    const args = ["-s", "-X", method, `${base}${path}`]
    if (body) args.push("-H", "Content-Type: application/json", "-H", "X-Folio: 1", "-d", JSON.stringify(body))
    const out = await Process.RunAsync({ program: "/usr/bin/curl", args, timeout: 10 })
    if (!out.ok) throw new Error(String(out.stderr || out.error || "curl failed").trim())
    const m = String(out.stdout || "").match(/"favorite"\s*:\s*(true|false)/)
    if (!m) throw new Error(`unexpected Folio response for ${path}`)
    return m[1] === "true"
  }
  function ensureFavState(src, info) {
    if (!info || favCache.has(src) || favPending.has(src)) return
    favPending.add(src)
    void (async () => {
      try {
        favCache.set(src, await favRequest(info, "GET", `/api/media/${info.id}`))
      } catch (err) {
        ConsoleSvc.Error(`small-images: favorite query failed for ${src}: ${err}`)
      } finally {
        favPending.delete(src)
        changed.Fire()
      }
    })()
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
                  [ui.icon("image-off", { size: 24, color: "text-weak" })],
                ),
                ui.text(item.label, { size: 10, color: "text-weak" }, { w: width, maxLines: 1, fadeOut: true, help: item.label }),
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
                    help: item.label,
                  },
                  ui.text(item.label, { size: 10, color: "text-weak" }, { w: width, maxLines: 1, fadeOut: true, help: item.label }),
                )
              : ui.box({
                  w: width,
                  h: height,
                  fill: "surface-2",
                  border: "border-weak",
                  radius: 8,
                })
            const isLocal = !/^(https?:|data:)/i.test(item.src)
            // Preview button only for files inside the workspace: no
            // copying, and outside-workspace files get no button.
            let insidePath = null
            if (isLocal && WorkspaceSvc && typeof WorkspaceSvc.OpenFile === "function") {
              if (!item.src.startsWith("/")) {
                insidePath = item.src
              } else {
                try {
                  const session =
                    (props.sessionId && SessionsSvc?.Get?.(props.sessionId)) || SessionsSvc?.Routed?.()
                  const dir = session?.directory
                  if (dir && typeof WorkspaceSvc.Relative === "function") {
                    insidePath = WorkspaceSvc.Relative(item.src, dir)
                  }
                } catch {}
              }
            }
            const framed = [imageNode]
            if (insidePath) {
              framed.push(
                ui.box(
                  {
                    pin: { top: 6, right: 6 },
                    fill: "surface-1",
                    border: "border-weak",
                    radius: 8,
                    revealOnHover: true,
                  },
                  [
                    ui.iconButton({
                      icon: "open-preview",
                      size: "small",
                      label: `Open ${item.label} in file preview`,
                      help: "Open in file preview",
                      onPress: view.Handler(() => {
                        try {
                          if (props.sessionId) WorkspaceSvc.OpenFile(props.sessionId, insidePath, { preview: true })
                        } catch (err) {
                          ConsoleSvc.Error(`small-images: OpenFile failed for ${item.src}: ${err}`)
                        }
                      }),
                    }),
                  ],
                ),
              )
            }
            // Outside-workspace Folio files: favorite (star) button instead
              // of the workspace preview button.
            const folio = !insidePath && isLocal ? folioInfo(item.src) : null
            if (folio) {
              ensureFavState(item.src, folio)
              framed.push(
                ui.box(
                  {
                    pin: { top: 6, right: 6 },
                    fill: "surface-1",
                    border: "border-weak",
                    radius: 8,
                    revealOnHover: true,
                  },
                  [
                    ui.iconButton({
                      icon: favCache.get(item.src) === true ? "favorite-filled" : "favorite",
                      size: "small",
                      ...(favCache.get(item.src) === true ? { color: ui.hex("#FFC400") } : {}),
                      pressed: favCache.get(item.src) === true,
                      label:
                        favCache.get(item.src) === true
                          ? `Unfavorite ${item.label} in Folio`
                          : `Favorite ${item.label} in Folio`,
                      help: favCache.get(item.src) === true ? "Unfavorite in Folio" : "Favorite in Folio",
                      onPress: view.Handler(async () => {
                        try {
                          const next = !(favCache.get(item.src) === true)
                          favCache.set(
                            item.src,
                            await favRequest(folio, "PUT", `/api/media/${folio.id}/favorite`, { favorite: next }),
                          )
                        } catch (err) {
                          ConsoleSvc.Error(`small-images: favorite toggle failed for ${item.src}: ${err}`)
                        }
                        changed.Fire()
                      }),
                    }),
                  ],
                ),
              )
            }
            return ui.col({ gap: 4 }, [
              ui.box({ w: width, h: height, radius: 8, hoverGroup: true }, framed),
              ui.text(item.label, { size: 10, color: "text-weak" }, { w: width, maxLines: 1, fadeOut: true, help: item.label }),
            ])
          }),
        ),
      )
    },
  })
})
