from scihub import SciHub, HEADERS
import ipaddress
import logging
import os
import re
import socket
import tempfile
from pathlib import Path
from urllib.parse import quote, urljoin, urlsplit
import requests

log = logging.getLogger(__name__)

# Some mirrors need intermediate certs requests cannot fetch; SCIHUB_INSECURE_TLS=1 skips verification.
VERIFY = os.environ.get('SCIHUB_INSECURE_TLS') != '1'
if not VERIFY:
    import urllib3
    urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)

CROSSREF = 'https://api.crossref.org/works'
OPENALEX = 'https://api.openalex.org/works'
DOI_RE = re.compile(r'10\.\d{4,9}/\S+')
MAX_PDF_BYTES = 100 * 1024 * 1024
REDIRECTS = (301, 302, 303, 307, 308)
EMPTY_META = {'title': '', 'author': '', 'year': ''}


def _err_text(e):
    if isinstance(e, requests.exceptions.SSLError):
        return f'{e} (TLS verification failed; if the mirror certificate chain is broken, set SCIHUB_INSECURE_TLS=1)'
    return str(e)


def create_scihub_instance():
    """Create a SciHub instance whose session verifies TLS (unless disabled) and has a default timeout."""
    sh = SciHub()
    get = sh.session.get

    def checked_get(url, **kw):
        kw['verify'] = VERIFY  # the package hard-codes verify=False
        kw.setdefault('timeout', 30)
        return get(url, **kw)

    sh.session.get = checked_get
    return sh


def normalize_doi(doi):
    """Return the bare DOI, or None if doi is not one (URLs and PMIDs are rejected)."""
    d = doi.strip()
    for prefix in ('doi:', 'https://doi.org/'):
        if d.lower().startswith(prefix):
            d = d[len(prefix):]
            break
    return d if DOI_RE.fullmatch(d) else None


def validate_pdf_url(url):
    """Raise ValueError unless url is https and its host resolves only to public addresses."""
    parts = urlsplit(url)
    if parts.scheme != 'https' or not parts.hostname:
        raise ValueError(f'refusing non-https URL: {url}')
    try:
        infos = socket.getaddrinfo(parts.hostname, parts.port or 443, proto=socket.IPPROTO_TCP)
    except (OSError, ValueError) as e:
        raise ValueError(f'cannot resolve {parts.hostname}: {e}') from e
    for info in infos:
        ip = ipaddress.ip_address(info[4][0])
        if (ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved
                or ip.is_multicast or ip.is_unspecified):
            raise ValueError(f'refusing non-public address {ip} for {parts.hostname}')
    return url


def _meta(item):
    """title/author/year from a Crossref work item; empty strings on anything malformed."""
    try:
        authors = '; '.join(
            ', '.join(filter(None, (a.get('family'), a.get('given')))) or a.get('name', '')
            for a in item.get('author', []))
        year = ((item.get('issued') or {}).get('date-parts') or [[None]])[0][0]
        return {'title': (item.get('title') or [''])[0], 'author': authors, 'year': str(year) if year else ''}
    except (AttributeError, IndexError, KeyError, TypeError) as e:
        log.warning('Malformed Crossref item: %s', e)
        return dict(EMPTY_META)


def crossref_meta(doi):
    try:
        r = requests.get(f'{CROSSREF}/{quote(doi, safe="")}', timeout=15, verify=VERIFY)
        r.raise_for_status()
        return _meta(r.json()['message'])
    except Exception as e:
        log.warning('Crossref metadata lookup failed for %s: %s', doi, _err_text(e))
        return dict(EMPTY_META)


def open_copy(doi):
    """Links to a free legal copy ({} if none is known). Raises when the index cannot be asked."""
    r = requests.get(f'{OPENALEX}/doi:{quote(doi, safe="/")}', params={'select': 'best_oa_location'}, timeout=15, verify=VERIFY)
    if r.status_code == 404:
        return {}
    r.raise_for_status()
    best = r.json().get('best_oa_location') or {}
    links = {'pdf_url': best.get('pdf_url'), 'page_url': best.get('landing_page_url')}
    return {k: v for k, v in links.items() if v}


def search_paper_by_doi(doi, meta=None, open_copy_failed=False):
    """Links to a free legal copy of a DOI, else its Sci-Hub PDF URL; nothing is downloaded.

    Every search goes through here, so Sci-Hub is never contacted for a paper that is free elsewhere.
    meta (title/author/year) skips the Crossref lookup.
    """
    clean = normalize_doi(doi)
    if not clean:
        return {'doi': doi, 'status': 'invalid_doi'}
    if not open_copy_failed:
        try:
            free = open_copy(clean)
        except Exception as e:
            log.warning('Open-access lookup failed for %s: %s', clean, _err_text(e))
            return {'doi': clean, 'status': 'open_access_check_failed: Sci-Hub was not contacted; try again'}
        if free:
            return {'doi': clean, **free, 'status': 'success', 'source': 'open access', **(meta or crossref_meta(clean))}
    sh = create_scihub_instance()
    url, err = None, None
    for _ in range(3):
        try:
            # ponytail: _get_direct_url/_change_base_url are private to the pinned scihub==0.0.1
            url = sh._get_direct_url(clean)
        except Exception as e:
            err = e
            log.warning('Sci-Hub lookup failed for %s: %s', clean, _err_text(e))
        if url:
            break
        try:
            sh._change_base_url()
        except Exception as e:  # mirrors exhausted
            log.warning('%s', e)
            break
    if not url:
        status = _err_text(err) if isinstance(err, requests.exceptions.SSLError) else 'not_found'
        return {'doi': clean, 'status': status}
    try:
        url = validate_pdf_url(urljoin(sh.base_url, url))
    except ValueError as e:
        log.warning('Rejected PDF URL for %s: %s', clean, e)
        return {'doi': clean, 'status': f'rejected_pdf_url: {e}'}
    return {'doi': clean, 'pdf_url': url, 'status': 'success', 'source': 'sci-hub', **(meta or crossref_meta(clean))}


def search_paper_by_title(title):
    """Find a DOI for title via Crossref, then search Sci-Hub by DOI."""
    try:
        r = requests.get(CROSSREF, params={'query.title': title, 'rows': 1}, timeout=15, verify=VERIFY)
        if r.status_code == 200:
            items = r.json()['message']['items']
            if items:
                return search_paper_by_doi(items[0]['DOI'], _meta(items[0]))
    except Exception as e:
        log.warning('Crossref title search failed: %s', _err_text(e))
    return {'title': title, 'status': 'not_found'}


def search_papers_by_keyword(keyword, num_results=10):
    """Search Crossref by keyword (1..10 results) and return the papers with a free or Sci-Hub copy."""
    rows = max(1, min(int(num_results), 10))
    papers = []
    try:
        r = requests.get(CROSSREF, params={'query': keyword, 'rows': rows}, timeout=15, verify=VERIFY)
        if r.status_code == 200:
            for item in r.json()['message']['items']:
                if item.get('DOI'):
                    result = search_paper_by_doi(item['DOI'], _meta(item))
                    if result['status'] == 'success':
                        papers.append(result)
    except Exception as e:
        log.warning('Crossref keyword search failed: %s', _err_text(e))
    return papers


def _target_path(output_path):
    base = Path(os.environ.get('SCIHUB_DOWNLOAD_DIR') or Path.home() / 'Downloads' / 'scihub').resolve()
    target = (base / output_path).resolve()  # resolve() follows symlinks, so a link out of base is caught
    if not target.is_relative_to(base):
        raise ValueError(f'output_path must stay inside {base}')
    if target.suffix.lower() != '.pdf':
        raise ValueError('output_path must end in .pdf')
    if target.exists():
        raise ValueError(f'refusing to overwrite {target}')
    return target


def _open_pdf(url):
    # ponytail: DNS rebinding between check and connect is not covered
    for _ in range(4):  # first request + at most 3 redirects
        validate_pdf_url(url)
        r = requests.get(url, headers=HEADERS, stream=True, allow_redirects=False, timeout=30, verify=VERIFY)
        if r.status_code not in REDIRECTS:
            return r
        r.close()
        location = r.headers.get('Location')
        if not location:
            raise ValueError('redirect without Location')
        url = urljoin(url, location)
    raise ValueError('too many redirects')


def download_paper(pdf_url, output_path):
    """Download pdf_url to output_path inside the download dir; return the saved Path, raise ValueError on failure."""
    target = _target_path(output_path)
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, part = tempfile.mkstemp(dir=target.parent, prefix=target.name + '.', suffix='.part')
    try:
        with os.fdopen(fd, 'wb') as f, _open_pdf(pdf_url) as r:
            if r.status_code != 200:
                raise ValueError(f'HTTP {r.status_code}')
            ctype = r.headers.get('Content-Type', '').split(';')[0].strip().lower()
            if ctype not in ('application/pdf', 'application/octet-stream'):
                raise ValueError(f'not a PDF (Content-Type {ctype or "missing"})')
            size, head = 0, b''
            for chunk in r.iter_content(64 * 1024):
                size += len(chunk)
                if size > MAX_PDF_BYTES:
                    raise ValueError('PDF larger than 100 MB')
                head += chunk[:1024 - len(head)]
                f.write(chunk)
            if b'%PDF' not in head:
                raise ValueError('not a PDF (no %PDF header)')
        os.replace(part, target)
        return target
    except requests.RequestException as e:
        raise ValueError(_err_text(e)) from e
    finally:
        if os.path.exists(part):
            os.unlink(part)
