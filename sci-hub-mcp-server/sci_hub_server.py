from typing import Any, List, Dict, Optional, Union
import asyncio
import logging
from mcp.server.fastmcp import FastMCP
from sci_hub_search import crossref_meta, normalize_doi, search_paper_by_doi, search_paper_by_title, search_papers_by_keyword, download_paper

# Setup logging
logging.basicConfig(level=logging.INFO, format='%(asctime)s - %(levelname)s - %(message)s')

# Initialize FastMCP server
# Read by every client at connect time, so the rule travels with the server. test_jev_gate.mjs checks the options.
INSTRUCTIONS = """Full text of a paper, as a last resort. Use these tools only when the user needs to read a specific, identified paper and no free copy is at hand. Never use them to find papers or for topics, abstracts, metadata, citations or general questions: use PubMed.

Before the first call for a request, ask jev_decide (mcp server jev), unless the user named Sci-Hub themselves:
question: Is Sci-Hub needed for this request?
options:
- scihub: the full text of a specific identified paper is needed, and it is paywalled or its free copies were tried and did not open
- open: the full text of a specific paper is needed, but it is on arXiv, bioRxiv, PubMed Central or another free source, or nothing has been tried yet
- none: no paper's full text is needed: finding papers, abstracts, metadata, citations, explanations, coding, anything else
context: the request, plus what was already tried
On open, try the free source first. On none, do not call these tools. If jev is unavailable, apply the same test yourself.

search_scihub_by_doi looks for a free legal copy itself and contacts Sci-Hub only when there is none; "source" in the result says which one you got. Tell the user."""

mcp = FastMCP("scihub", instructions=INSTRUCTIONS)

@mcp.tool()
async def search_scihub_by_doi(doi: str, open_copy_failed: bool = False) -> Dict[str, Any]:
    """
    Last resort for the full text of one paper: a free legal copy if there is one, else Sci-Hub.
    Ask jev first (see the server instructions).

    Args:
        doi (str): The Digital Object Identifier of the paper, a unique alphanumeric string 
             that identifies academic, professional, and scientific content 
             (e.g., "10.1038/nature09492").
        open_copy_failed (bool): Set true only after the free copy this tool returned did not open.

    Returns:
        Dict[str, Any]: Dictionary containing paper information including:
            - source: "open access" or "sci-hub"
            - page_url: Web page of the free copy, if any
            - title: The title of the paper
            - author: The author(s) of the paper
            - year: Publication year
            - pdf_url: URL to download the PDF if available
            - status: Success or error status
            - error: Error message if search failed
    """
    logging.info(f"Searching for paper with DOI: {doi}")
    try:
        result = await asyncio.to_thread(search_paper_by_doi, doi, None, open_copy_failed)
        return result
    except Exception as e:
        return {"error": f"An error occurred while searching by DOI: {str(e)}"}

@mcp.tool()
async def search_scihub_by_title(title: str, open_copy_failed: bool = False) -> Dict[str, Any]:
    """
    Last resort for the full text of one paper whose DOI is unknown: a free legal copy, else Sci-Hub.
    Ask jev first (see the server instructions).

    Args:
        title (str): The full or partial title of the academic paper to search for.
               More specific and complete titles will yield more accurate results.
        open_copy_failed (bool): Set true only after the free copy this tool returned did not open.

    Returns:
        Dict[str, Any]: Dictionary containing paper information including:
            - title: The title of the paper
            - author: The author(s) of the paper
            - year: Publication year
            - pdf_url: URL to download the PDF if available
            - status: Success or error status
            - error: Error message if search failed
    """
    logging.info(f"Searching for paper with title: {title}")
    try:
        result = await asyncio.to_thread(search_paper_by_title, title, open_copy_failed)
        return result
    except Exception as e:
        return {"error": f"An error occurred while searching by title: {str(e)}"}

@mcp.tool()
async def search_scihub_by_keyword(keyword: str, num_results: int = 5) -> List[Dict[str, Any]]:
    """
    Full-text copies of several papers by keyword. Not for discovery: use PubMed to find papers.
    Ask jev first (see the server instructions).

    Args:
        keyword (str): The keyword or search term to use for finding relevant papers.
                 Can be a subject, concept, or any term related to the research area.
        num_results (int, optional): Maximum number of search results to return (1..10).
                      Defaults to 5. Higher values may increase search time.

    Returns:
        List[Dict[str, Any]]: A list of dictionaries, each containing information about a paper:
            - title: The title of the paper
            - author: The author(s) of the paper
            - year: Publication year
            - doi: Digital Object Identifier if available
            - pdf_url: URL to download the PDF if available
            - status: Success or error status
            - error: Error message if search failed
    """
    logging.info(f"Searching for papers with keyword: {keyword}, number of results: {num_results}")
    try:
        results = await asyncio.to_thread(search_papers_by_keyword, keyword, num_results)
        return results
    except Exception as e:
        return [{"error": f"An error occurred while searching by keyword: {str(e)}"}]

@mcp.tool()
async def download_scihub_pdf(pdf_url: str, output_path: str) -> str:
    """
    Download a PDF found by the search tools.

    Args:
        pdf_url (str): The URL of the PDF to download. This should be a direct link to the PDF file,
                 typically obtained from a previous search result's 'pdf_url' field.
        output_path (str): File path relative to the download directory (SCIHUB_DOWNLOAD_DIR,
                     default ~/Downloads/scihub), e.g. "smith2020.pdf". Must end in .pdf,
                     must stay inside that directory and must not overwrite an existing file.

    Returns:
        str: "PDF saved to <absolute path>" on success, or "Failed to download PDF: <reason>".
    """
    logging.info(f"Attempting to download PDF from {pdf_url} to {output_path}")
    try:
        path = await asyncio.to_thread(download_paper, pdf_url, output_path)
        return f"PDF saved to {path}"
    except Exception as e:
        return f"Failed to download PDF: {e}"

@mcp.tool()
async def get_paper_metadata(doi: str) -> Dict[str, Any]:
    """
    Title, authors and year of a paper from Crossref. Never contacts Sci-Hub.

    Args:
        doi (str): The Digital Object Identifier of the paper (e.g., "10.1038/nature09492").

    Returns:
        Dict[str, Any]: doi, title, author, year and status, or error
    """
    clean = normalize_doi(doi)
    meta = await asyncio.to_thread(crossref_meta, clean) if clean else {}
    if not meta.get('title'):
        return {"error": f"Could not find metadata for paper with DOI {doi}"}
    return {'doi': clean, **meta, 'status': 'success'}

if __name__ == "__main__":
    logging.info("Starting Sci-Hub MCP Server")
    # Initialize and run the server
    mcp.run(transport='stdio')
