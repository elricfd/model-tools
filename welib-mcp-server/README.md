# WeLib MCP Server

MCP server for looking up academic papers by DOI, title or keyword, checking OpenAlex for free legal copies first, and falling back to WeLib's `/scidb/<doi>` endpoint.

Replaces `sci-hub-mcp-server` (Sci-Hub mirrors returned captchas or failed to resolve when checked on 2026-12-25) and avoids `iosifache/annas-mcp` (locked to the shut-down `annas-archive.{gl,pk,gd}` hosts and Anna's secret-key auth).

## When it is used

Only when a request needs the full text of a specific paper and no free copy opens. Two gates:

1. **jev decides.** The server sends every client its instructions on connect: ask `jev_decide` first, with options `welib`, `open` and `none`.
2. **The server checks.** Every search queries OpenAlex for a free legal copy first (only the DOI is sent). If one exists, it returns `source: "open access"` without contacting WeLib. If OpenAlex cannot be reached, WeLib is not contacted either. `open_copy_failed=true` is for a free copy that did not open.

## Known limits (checked 2026-12-25)

- Only `https://welib.gl/scidb/<doi>` is queried. `welib.gl/search`, `welib.gl/md5/<hash>` and `welib.org` hit captchas or Cloudflare checks.
- `welib.gl/dyn/api/fast_download.json` returns `500`, so there is no Anna-style API or book search.
- If `/scidb/<doi>` starts redirecting to `/verify_captcha`, the tool returns `status: "captcha_required"`.
- WeLib is a third-party closed fork whose HTML markup and signed CDN links can change without notice.

## Setup

From the model-tools root, run `node setup.mjs --only welib,mcp,agent-mcp`.

### Environment variables

- `WELIB_BASE_URL`: WeLib origin (default `https://welib.gl`). Must be `https`.
- `WELIB_DOWNLOAD_DIR`: directory PDFs are saved into (default `~/Downloads/welib`). `download_welib_pdf` requires a `.pdf` suffix, stays inside this directory and refuses to overwrite existing files.
- `WELIB_INSECURE_TLS`: set to `1` to skip TLS verification if a certificate chain is broken. Off by default.

## MCP Tools

1. `search_welib_by_doi`: Check OpenAlex for a free copy, else WeLib `/scidb/<doi>`.
2. `search_welib_by_title`: Find the DOI via Crossref, then run the same lookup.
3. `search_welib_by_keyword`: Search Crossref by keyword (1..10 candidates) and check each DOI.
4. `download_welib_pdf`: Download a direct HTTPS `pdf_url` returned by the search tools.
5. `get_paper_metadata`: Title, authors and year from Crossref. Never contacts WeLib.

## Tests

- Offline: `welib-mcp-server/.venv/bin/python -B welib-mcp-server/test_welib.py` (Windows: `.venv\Scripts\python.exe`)
- Live Jev gate check: `node welib-mcp-server/test_jev_gate.mjs`
