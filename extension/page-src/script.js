// In-page functions run in the page's main world: run_script's fallback (script.js) and download's page fetch (download.js)

// runScript fallback body: indirect eval in the page's main world (subject to the page's own CSP).
// Top-level await/return are SyntaxErrors for eval: retry as an awaited expression, then as an async
// function body (there the value comes from `return`, since eval can't report a body's last expression)
export async function pageEval(c) {
  const run = async src => { const v = await (0, eval)(src); return { ok: true, s: JSON.stringify(v) ?? 'undefined', t: typeof v }; };
  try { return await run(c); }
  catch (err) {
    if (err instanceof SyntaxError && /await|return/.test(err.message)) {
      for (const src of [`(async () => (${c}\n))()`, `(async () => {\n${c}\n})()`]) {
        try { return await run(src); }
        catch (e2) { if (!(e2 instanceof SyntaxError)) return { ok: false, err: String(e2) }; }
      }
    }
    return { ok: false, err: String(err) };
  }
}

// download, page mode (run_script's path, so it runs in the page's main world): fetch url with the page's cookies and
// answer its status, MIME type, final URL, Content-Disposition and the body as base64; max: the byte limit; an HTTP
// error answers the start of a text body instead; a fetch that throws (CORS, network) answers fetchError
export async function pageDownload(url, max) {
  try {
    const r = await fetch(url, { credentials: 'include' });
    const mime = (r.headers.get('content-type') || '').split(';')[0].trim();
    const head = { status: r.status, mime, url: r.url || url, disposition: r.headers.get('content-disposition') };
    if (r.status >= 400) return { ...head, bodyStart: /^text\/|json|xml/.test(mime) ? (await r.text()).slice(0, 300) : '' };
    const len = Number(r.headers.get('content-length'));
    if (len > max) return { ...head, tooBig: len };
    const blob = await r.blob();
    if (blob.size > max) return { ...head, tooBig: blob.size };
    const data = await new Promise((res, rej) => {
      const fr = new FileReader();
      fr.onload = () => res(String(fr.result));
      fr.onerror = () => rej(fr.error);
      fr.readAsDataURL(blob);
    });
    return { ...head, bytes: blob.size, b64: data.slice(data.indexOf(',') + 1) };
  } catch (e) {
    return { fetchError: String(e) };
  }
}
