function parseLinkTarget(link) {
  let raw = String(link?.raw ?? "").trim();
  let line = typeof link?.line === "number" && link.line > 0 ? link.line : null;
  if (!raw) return { pathText: "", line };

  if (/^file:\/\//i.test(raw)) {
    const anchor = /#L(\d+)(?:-L?\d+)?$/i.exec(raw);
    if (anchor) {
      if (!line) line = Number(anchor[1]) || null;
      raw = raw.slice(0, anchor.index);
    } else {
      const coord = /:(\d+)(?::\d+)?(?:-\d+(?::\d+)?)?$/.exec(raw);
      if (coord) {
        if (!line) line = Number(coord[1]) || null;
        raw = raw.slice(0, coord.index);
      }
    }
    raw = raw.replace(/^file:\/\/wsl\.localhost\/[^/]+/i, "");
    raw = raw.replace(/^file:\/\/localhost/i, "");
    raw = raw.replace(/^file:\/\//i, "");
    try {
      raw = decodeURIComponent(raw);
    } catch {}
    if (/^\/[A-Za-z]:[\\/]/.test(raw)) raw = raw.slice(1);
    return { pathText: raw, line };
  }

  // Strip coordinate/anchor suffix from plain text links (e.g. foo.ts:42, foo.ts#L10-L20).
  const anchor = /#L(\d+)(?:-L?\d+)?$/i.exec(raw);
  if (anchor) {
    if (!line) line = Number(anchor[1]) || null;
    raw = raw.slice(0, anchor.index);
  } else {
    const coord = /:(\d+)(?::\d+)?(?:-\d+(?::\d+)?)?$/.exec(raw);
    if (coord) {
      if (!line) line = Number(coord[1]) || null;
      raw = raw.slice(0, coord.index);
    }
  }
  return { pathText: raw, line };
}

export async function handleLink(click) {
  const link = click?.link;
  if (!link || link.kind !== "file") return "pass";

  const { pathText, line } = parseLinkTarget(link);
  const candidate = link.path || pathText;
  if (!candidate) return "pass";

  return openTerminalPath({ candidate, linkPath: link.path, line, source: click?.source ?? {} });
}
