from bs4 import BeautifulSoup
import ipaddress
import logging
import os
import re
import socket
import tempfile
from pathlib import Path
from urllib.parse import parse_qs, quote, urljoin, urlsplit
import requests

log = logging.getLogger(__name__)

# Some hosts need intermediate certs requests cannot fetch; WELIB_INSECURE_TLS=1 skips verification.
VERIFY = os.environ.get('WELIB_INSECURE_TLS') != '1'
if not VERIFY:
    import urllib3
    urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)

HEADERS = {'User-Agent': 'Mozilla/5.0 (compatible; model-tools-welib/1.0)'}
DEFAULT_BASE_URL = 'https://welib.gl'
CROSSREF = 'https://api.crossref.org/works'
OPENALEX = 'https://api.openalex.org/works'
DOI_RE = re.compile(r'10\.\d{4,9}/\S+')
DOI_PREFIX_RE = re.compile(r'^(?:doi:|https?://(?:dx\.)?doi\.org/)', re.I)
MAX_PDF_BYTES = 100 * 1024 * 1024
REDIRECTS = (301, 302, 303, 307, 308)
EMPTY_META = {'title': '', 'author': '', 'year': ''}


def _err_text(e):
    if isinstance(e, requests.exceptions.SSLError):
        return f'{e} (TLS verification failed; if the certificate chain is broken, set WELIB_INSECURE_TLS=1)'
    return str(e)


def _base_url():
    raw = (os.environ.get('WELIB_BASE_URL') or DEFAULT_BASE_URL).strip().rstrip('/')
    if not raw.startswith(('http://', 'https://')):
        raw = f'https://{raw}'
    parts = urlsplit(raw)
    if parts.scheme != 'https' or not parts.hostname:
        raise ValueError(f'refusing non-https WELIB_BASE_URL: {raw}')
    return raw


def _extract_scidb_links(html, base_url):
    """Extract a WeLib /md5/ record link and direct PDF URL (if present) from a /scidb/<doi> page."""
    soup = BeautifulSoup(html, 'html.parser')
    record_url = None
    for a in soup.find_all('a', href=True):
        href = a['href'].strip()
        if href.startswith('/md5/'):
            record_url = urljoin(base_url + '/', href)
            break

    pdf_url = None
    for a in soup.find_all('a', href=True):
        href = a['href'].strip()
        if href.startswith('/search') or '.pdf' not in href.lower():
            continue
        candidate = urljoin(base_url + '/', f'https:{href}' if href.startswith('//') else href)
        if urlsplit(candidate).scheme == 'https':
            pdf_url = candidate
            break

    if not pdf_url:
        for el in soup.find_all(['iframe', 'embed'], src=True):
            src = el['src'].strip()
            parts = urlsplit(src)
            if 'viewer.html' in parts.path:
                file_param = (parse_qs(parts.query).get('file') or [''])[0].strip()
                if file_param.startswith('https://'):
                    pdf_url = file_param
                    break
            elif '.pdf' in src.lower():
                candidate = urljoin(base_url + '/', f'https:{src}' if src.startswith('//') else src)
                if urlsplit(candidate).scheme == 'https':
                    pdf_url = candidate
                    break

    return {'record_url': record_url, 'pdf_url': pdf_url}


def normalize_doi(doi):
    """Return the bare DOI, or None if doi is not one (URLs and PMIDs are rejected)."""
    d = DOI_PREFIX_RE.sub('', doi.strip()).rstrip('.,;)')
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
    r = requests.get(f'{OPENALEX}/doi:{quote(doi, safe="/")}', params={'select': 'best_oa_location,locations'}, timeout=15, verify=VERIFY)
    if r.status_code == 404:
        return {}
    r.raise_for_status()
    data = r.json()
    best = data.get('best_oa_location') or {}
    # prefer any OA location with a direct pdf_url over a landing-page-only best_oa_location
    pdf = best.get('pdf_url')
    page = best.get('landing_page_url')
    if not pdf:
        for loc in data.get('locations') or []:
            if loc and loc.get('is_oa') and loc.get('pdf_url'):
                pdf = loc['pdf_url']
                page = page or loc.get('landing_page_url')
                break
    links = {'pdf_url': pdf, 'page_url': page}
    return {k: v for k, v in links.items() if v}


def _fetch_welib_scidb(clean_doi):
    """Fetch welib.gl/scidb/<doi> only. Avoids /search and /md5/ which redirect to /verify_captcha."""
    base = _base_url()
    page_url = f'{base}/scidb/{quote(clean_doi, safe="/")}'
    r = requests.get(page_url, headers=HEADERS, timeout=15, verify=VERIFY, allow_redirects=False)
    if r.status_code in REDIRECTS:
        loc = r.headers.get('Location', '')
        if 'verify_captcha' in loc:
            return {'doi': clean_doi, 'page_url': page_url, 'status': 'captcha_required'}
        return {'doi': clean_doi, 'page_url': page_url, 'status': f'redirected: {loc or r.status_code}'}
    if r.status_code != 200:
        return {'doi': clean_doi, 'status': 'not_found'}
    links = _extract_scidb_links(r.content, base)
    record_url = links['record_url']
    pdf_url = links['pdf_url']
    if pdf_url:
        try:
            pdf_url = validate_pdf_url(pdf_url)
        except ValueError as e:
            log.warning('Rejected PDF URL for %s: %s', clean_doi, e)
            pdf_url = None
            if not record_url:
                return {'doi': clean_doi, 'status': f'rejected_pdf_url: {e}'}
    if not record_url and not pdf_url:
        return {'doi': clean_doi, 'page_url': page_url, 'status': 'not_found'}
    out = {'doi': clean_doi, 'page_url': page_url, 'status': 'success', 'source': 'welib'}
    if record_url:
        out['record_url'] = record_url
    if pdf_url:
        out['pdf_url'] = pdf_url
    return out


def search_paper_by_doi(doi, meta=None, open_copy_failed=False):
    """Links to a free legal copy of a DOI, else its WeLib /scidb/<doi> page; nothing is downloaded.

    Every search checks OpenAlex first so WeLib is never contacted for a paper that is free elsewhere.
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
            return {'doi': clean, 'status': 'open_access_check_failed: WeLib was not contacted; try again'}
        if free:
            return {'doi': clean, **free, 'status': 'success', 'source': 'open access', **(meta or crossref_meta(clean))}
    try:
        res = _fetch_welib_scidb(clean)
    except Exception as e:
        log.warning('WeLib lookup failed for %s: %s', clean, _err_text(e))
        status = _err_text(e) if isinstance(e, requests.exceptions.SSLError) else 'not_found'
        return {'doi': clean, 'status': status}
    if res.get('status') != 'success':
        return res
    return {**res, **(meta or crossref_meta(clean))}


def search_paper_by_title(title, open_copy_failed=False):
    """Find a DOI for title via Crossref, then check open access and WeLib /scidb/<doi>."""
    try:
        r = requests.get(CROSSREF, params={'query.title': title, 'rows': 1}, timeout=15, verify=VERIFY)
        if r.status_code == 200:
            items = r.json()['message']['items']
            if items:
                return search_paper_by_doi(items[0]['DOI'], _meta(items[0]), open_copy_failed)
    except Exception as e:
        log.warning('Crossref title search failed: %s', _err_text(e))
    return {'title': title, 'status': 'not_found'}


def search_papers_by_keyword(keyword, num_results=10):
    """Search Crossref by keyword (1..10 results) and return papers with a free or WeLib copy."""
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
    base = Path(os.environ.get('WELIB_DOWNLOAD_DIR') or Path.home() / 'Downloads' / 'welib').resolve()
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
