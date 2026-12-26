# Paper Lookup MCP Servers (`welib` + `alphaxiv` + `pubmed`)

This folder holds the local paper lookup servers wired across Codex, OpenCode and Antigravity by `setup.mjs`:

- **`pubmed`** (`https://pubmed.mcp.claude.com/mcp`, remote): biomedical discovery, citations, metadata and PubMed Central full text.
- **`alphaxiv`** (`alphaxiv-mcp.mjs`, zero-dependency Node.js stdio bridge to `https://api.alphaxiv.org/mcp/v1/anonymous`): arXiv, bioRxiv, medRxiv and alphaXiv search, structured reports, page-level PDF queries, researcher lookup and linked GitHub repositories without sign-in. Set `ALPHAXIV_API_KEY` to switch to `/mcp/v1` with Bearer auth for personal library tools.
- **`welib`** (`welib_server.py`, Python FastMCP): last-resort full-text lookup and PDF download by DOI, title or keyword, checking open access first (arXiv DOI shortcut, OpenAlex, Europe PMC), then WeLib (`/scidb/<doi>`), then live Sci-Hub mirrors (`sci-hub.ee`, `sci-hub.al`, `sci-hub.mk`).

## When `welib` is used

Only when a request needs the full text of a specific paper and no free copy opens. Two gates:

1. **jev decides.** The server sends every client its instructions on connect: ask `jev_decide` first, with options `welib`, `open` and `none`.
2. **The server checks.** Every lookup checks OpenAlex (and Europe PMC / arXiv DOI) for a free legal copy first. If one exists, it returns `source: "open access"` without contacting WeLib or Sci-Hub. If OpenAlex cannot be reached, neither WeLib nor Sci-Hub is contacted. `open_copy_failed=true` is for a free copy that did not open.

## Known limits (checked 2026-12-26)

- WeLib: only `https://welib.gl/scidb/<doi>` is queried (`welib.gl/search`, `welib.gl/md5/<hash>` and `welib.org` hit captchas or Cloudflare checks; `/dyn/api/fast_download.json` returns `500`). Some post-2021 papers return IPFS gateway URLs (`w3s.link`) that may return `403`.
- Sci-Hub: covers primarily pre-2022 papers. `sci-hub.ee`, `sci-hub.al` and `sci-hub.mk` served direct `sci.bban.top` PDFs without captcha when checked; mirrors rotate and can add captchas at any time.
- alphaXiv anonymous mode exposes the 11 public research tools without sign-in; personal folders/notes require `ALPHAXIV_API_KEY`.

## Setup

From the model-tools root, run `node setup.mjs --only welib,mcp,agent-mcp,rules`.

### Environment variables

- `WELIB_BASE_URL`: WeLib origin (default `https://welib.gl`). Must be `https`.
- `WELIB_DOWNLOAD_DIR`: directory PDFs are saved into (default `~/Downloads/welib`). `download_welib_pdf` requires a `.pdf` suffix, stays inside this directory and refuses to overwrite existing files.
- `WELIB_INSECURE_TLS`: set to `1` to skip TLS verification if a certificate chain is broken. Off by default.
- `SCIHUB_MIRRORS`: comma-separated Sci-Hub fallback mirrors (default `sci-hub.ee,sci-hub.al,sci-hub.mk`). Set to `off` to disable Sci-Hub fallback.
- `ALPHAXIV_API_KEY`: optional alphaXiv Bearer token for `alphaxiv-mcp.mjs` (uses `/mcp/v1` instead of `/mcp/v1/anonymous`).

## Tests

- Offline (`welib`): `welib-mcp-server/.venv/bin/python -B welib-mcp-server/test_welib.py` (Windows: `.venv\Scripts\python.exe`)
- Offline (`alphaxiv`): `node welib-mcp-server/alphaxiv-mcp.mjs --selftest`
- Live Jev gate check: `node welib-mcp-server/test_jev_gate.mjs`
