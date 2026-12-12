# Sci-Hub MCP Server

[![smithery badge](https://smithery.ai/badge/@JackKuo666/sci-hub-mcp-server)](https://smithery.ai/server/@JackKuo666/sci-hub-mcp-server)

🔍 Search Sci-Hub by DOI, title or keyword and save the PDF, from an MCP client.

An MCP server over Sci-Hub: article lookup by DOI, title or keyword, metadata, and PDF download.

## When it is used

Only when a request needs the full text of a specific paper and no free copy opens. Two gates:

1. **jev decides.** The server sends every client its instructions on connect: ask `jev_decide` first, with the options `scihub`, `open` and `none`. `node test_jev_gate.mjs` runs 15 sample requests through jev with that exact wording (15 of 15 on 2026-12-12).
2. **The server checks.** Every search asks OpenAlex for a free legal copy first (only the DOI is sent). If there is one it is returned with `source: "open access"` and Sci-Hub is not contacted. If OpenAlex cannot be reached, Sci-Hub is not contacted either. `open_copy_failed=true` is for a free copy that did not open.

Known limit, 2026-12-12: the Sci-Hub addresses in the pinned `scihub==0.0.1` package did not respond, so in practice only the free copies came back. Using Sci-Hub is also illegal in some countries.

## ✨ Core Features

- 🔎 Paper Search by DOI: Find papers using their Digital Object Identifier ✅
- 🔍 Paper Search by Title: Locate papers using their full or partial title ✅
- 🔑 Paper Search by Keyword: Discover papers related to specific research areas ✅
- 📊 Metadata Access: Retrieve detailed metadata for specific papers ✅
- 📄 PDF Download: Download full-text PDF content when available ✅

## 🚀 Quick Start

### Prerequisites

- Python 3.10+
- FastMCP library

### Installation

1. Clone the repository:
   ```
   git clone https://github.com/JackKuo666/Sci-Hub-MCP-Server.git
   cd Sci-Hub-MCP-Server
   ```

2. Install the required dependencies:
   ```
   pip install -r requirements.txt
   ```

## 📊 Usage

Start the MCP server:

```bash
python sci_hub_server.py
```

### Environment variables

- `SCIHUB_DOWNLOAD_DIR`: directory PDFs are saved into (default `~/Downloads/scihub`). `download_scihub_pdf` treats `output_path` as relative to it, requires a `.pdf` suffix, and refuses paths that leave it or overwrite an existing file.
- `SCIHUB_INSECURE_TLS`: set to `1` to skip TLS certificate verification. Off by default; only use it if a mirror's certificate chain is broken (some mirrors need intermediate certificates that requests cannot fetch).

## Usage with Claude Desktop

Add this configuration to your `claude_desktop_config.json`:

(Mac OS)

```json
{
  "mcpServers": {
    "scihub": {
      "command": "python",
      "args": ["-m", "sci_hub_server.py"]
      }
  }
}
```

(Windows version):

```json
{
  "mcpServers": {
    "scihub": {
      "command": "C:\\Users\\YOUR\\PATH\\miniconda3\\envs\\mcp_server\\python.exe",
      "args": [
        "D:\\code\\YOUR\\PATH\\Sci-Hub-MCP-Server\\sci_hub_server.py"
      ],
      "env": {},
      "disabled": false,
      "autoApprove": []
    }
  }
}
```

## 🛠 MCP Tools

The Sci-Hub MCP Server provides the following tools:

1. `search_scihub_by_doi`: Search for a paper on Sci-Hub using its DOI (Digital Object Identifier).
2. `search_scihub_by_title`: Search for a paper on Sci-Hub using its title.
3. `search_scihub_by_keyword`: Search for papers on Sci-Hub using a keyword.
4. `download_scihub_pdf`: Download a paper PDF from Sci-Hub.
5. `get_paper_metadata`: Title, authors and year from Crossref. Never contacts Sci-Hub.

### Searching Papers by DOI

You can ask the AI assistant to search for papers using DOI:
```
Can you search Sci-Hub for the paper with DOI 10.1038/nature09492?
```

### Searching Papers by Title

You can search for papers using their title:
```
Can you find the paper titled "Choosing Assessment Instruments for Posttraumatic Stress Disorder Screening and Outcome Research" on Sci-Hub?
```

### Searching Papers by Keyword

You can search for papers related to specific keywords:
```
Can you search Sci-Hub for recent papers about artificial intelligence in medicine?
```

### Downloading Papers

Once you have found a paper, you can download it:
```
Can you download the PDF for this paper to my_paper.pdf?
```

### Getting Paper Metadata

You can request metadata for a paper using its DOI:
```
Can you show me the metadata for the paper with DOI 10.1038/nature09492?
```

## 📁 Project Structure

- `sci_hub_server.py`: The main MCP server implementation using FastMCP
- `sci_hub_search.py`: Contains the logic for searching Sci-Hub and retrieving paper information

## 🔧 Dependencies

- Python 3.10+
- FastMCP
- requests
- bs4
- scihub

## 🤝 Contributing

Contributions are welcome! Please feel free to submit a Pull Request.

## 📄 License

This project is licensed under the MIT License.

## Scope

One operator, one machine: papers are looked up and saved for reading, not redistributed. Sci-Hub serves
what the publisher's own page puts behind a subscription, so a DOI resolves there when the institutional
route does not. `SCIHUB_DOWNLOAD_DIR` keeps the PDFs on the same disk as the notes that cite them.
