from bs4 import BeautifulSoup
import ipaddress
import logging
import os
import re
import socket
import tempfile
from pathlib import Path
from urllib.parse import parse_qs, quote, urldefrag, urljoin, urlsplit
import requests

log = logging.getLogger(__name__)

# Some hosts need intermediate certs requests cannot fetch; WELIB_INSECURE_TLS=1 skips verification.
VERIFY = os.environ.get('WELIB_INSECURE_TLS') != '1'
if not VERIFY:
    import urllib3
    urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)

# Browser UA is required by sci.bban.top (returns 403 to bot UAs) and accepted by WeLib/Crossref/OpenAlex.
HEADERS = {'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'}
DEFAULT_BASE_URL = 'https://welib.gl'
DEFAULT_SCIHUB_MIRRORS = ('sci-hub.ee', 'sci-hub.al', 'sci-hub.mk')
CROSSREF = 'https://api.crossref.org/works'
OPENALEX = 'https://api.openalex.org/works'
EUROPEPMC = 'https://www.ebi.ac.uk/europepmc/webservices/rest/search'
DOI_RE = re.compile(r'10\.\d{4,9}/\S+')
DOI_PREFIX_RE = re.compile(r'^(?:doi:|https?://(?:dx\.)?doi\.org/)', re.I)
ARXIV_DOI_RE = re.compile(r'^10\.48550/arXiv\.([0-9]{4}\.[0-9]{4,5}(?:v\d+)?|[a-z-]+(?:\.[A-Z]{2})?/\d{7}(?:v\d+)?)$', re.I)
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


def _scihub_mirrors():
    raw = os.environ.get('SCIHUB_MIRRORS')
    if raw is not None:
        if raw.strip().lower() in ('off', 'none', '0'):
            return []
        mirrors = [m.strip().removeprefix('https://').removeprefix('http://').strip('/')
                   for m in raw.split(',') if m.strip()]
        if mirrors:
            return mirrors
    return list(DEFAULT_SCIHUB_MIRRORS)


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
        candidate = urldefrag(urljoin(base_url + '/', f'https:{href}' if href.startswith('//') else href)).url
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
                    pdf_url = urldefrag(file_param).url
                    break
            elif '.pdf' in src.lower():
                candidate = urldefrag(urljoin(base_url + '/', f'https:{src}' if src.startswith('//') else src)).url
                if urlsplit(candidate).scheme == 'https':
                    pdf_url = candidate
                    break

    return {'record_url': record_url, 'pdf_url': pdf_url}


def _extract_scihub_pdf(html, base_url):
    """Extract direct PDF URL from a Sci-Hub HTML page (iframe, embed, object, or button/link)."""
    soup = BeautifulSoup(html, 'html.parser')
    for tag, attr in (('iframe', 'src'), ('embed', 'src'), ('object', 'data')):
        el = soup.find(tag, attrs={attr: True})
        if el and el.get(attr):
            src = el[attr].strip()
            if '.pdf' in src.lower():
                return urldefrag(urljoin(base_url + '/', f'https:{src}' if src.startswith('//') else src)).url
    for el in soup.find_all(['button', 'a']):
        href = (el.get('href') or '').strip()
        if '.pdf' in href.lower():
            return urldefrag(urljoin(base_url + '/', f'https:{href}' if href.startswith('//') else href)).url
        m = re.search(r"location\.href\s*=\s*['\"]([^'\"]+\.pdf[^'\"]*)['\"]", el.get('onclick') or '', re.I)
        if m:
            src = m.group(1).replace('\\/', '/')
            return urldefrag(urljoin(base_url + '/', f'https:{src}' if src.startswith('//') else src)).url
    return None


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


def europepmc_open_copy(doi):
    """Best-effort Europe PMC / PMC open-access check for biomedical DOIs OpenAlex missed."""
    try:
        r = requests.get(EUROPEPMC, params={'query': f'DOI:"{doi}"', 'format': 'json', 'resultType': 'core'}, timeout=10, verify=VERIFY)
        if r.status_code != 200:
            return {}
        results = (r.json().get('resultList') or {}).get('result') or []
        for item in results:
            if item.get('isOpenAccess') != 'Y':
                continue
            pmcid = item.get('pmcid')
            out = {}
            if pmcid:
                out['pmcid'] = pmcid
                out['page_url'] = f'https://pmc.ncbi.nlm.nih.gov/articles/{pmcid}/'
            for entry in ((item.get('fullTextUrlList') or {}).get('fullTextUrl') or []):
                u = (entry.get('url') or '').strip()
                if entry.get('availabilityCode') in ('OA', 'F') and u.startswith('https://'):
                    if entry.get('documentStyle') == 'pdf' and 'europepmc.org/articles/' not in u:
                        out.setdefault('pdf_url', u)
                    elif entry.get('documentStyle') == 'html':
                        out.setdefault('page_url', u)
            if out:
                return out
    except Exception as e:
        log.warning('Europe PMC lookup failed for %s: %s', doi, _err_text(e))
    return {}


def open_copy(doi):
    """Links to a free legal copy ({} if none is known). Raises when OpenAlex cannot be asked."""
    m = ARXIV_DOI_RE.match(doi)
    if m:
        aid = m.group(1)
        return {'pdf_url': f'https://arxiv.org/pdf/{aid}.pdf', 'page_url': f'https://arxiv.org/abs/{aid}'}
    r = requests.get(f'{OPENALEX}/doi:{quote(doi, safe="/")}', params={'select': 'best_oa_location,locations'}, timeout=15, verify=VERIFY)
    if r.status_code == 404:
        return europepmc_open_copy(doi)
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
    links = {k: v for k, v in (('pdf_url', pdf), ('page_url', page)) if v}
    if not links:
        return europepmc_open_copy(doi)
    return links


def _fetch_welib_scidb(clean_doi):
    """Fetch welib.gl/scidb/<doi> only. Avoids /search and /md5/ which redirect to /verify_captcha."""
    base = _base_url()
    page_url = f'{base}/scidb/{quote(clean_doi, safe="/")}'
    r = requests.get(page_url, headers=HEADERS, timeout=15, verify=VERIFY, allow_redirects=False)
    if r.status_code in REDIRECTS:
        loc = r.headers.get('Location', '')
        if 'verify_captcha' in loc:
            return {'doi': clean_doi, 'page_url': page_url, 'status': 'captcha_required'}
        if loc.startswith('/search'):
            return {'doi': clean_doi, 'status': 'not_found'}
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


def _fetch_scihub(clean_doi):
    """Fallback Sci-Hub lookup across working mirrors when WeLib misses or requires captcha."""
    mirrors = _scihub_mirrors()
    err = None
    for host in mirrors[:6]:
        base = f'https://{host}'
        try:
            r = requests.get(f'{base}/{quote(clean_doi, safe="/")}', headers=HEADERS, timeout=15, verify=VERIFY)
        except Exception as e:
            err = e
            log.warning('Sci-Hub lookup failed on %s for %s: %s', host, clean_doi, _err_text(e))
            continue
        if r.status_code != 200:
            continue
        pdf_url = _extract_scihub_pdf(r.content, base)
        if not pdf_url:
            continue
        try:
            pdf_url = validate_pdf_url(pdf_url)
        except ValueError as e:
            log.warning('Rejected Sci-Hub PDF URL for %s: %s', clean_doi, e)
            return {'doi': clean_doi, 'status': f'rejected_pdf_url: {e}'}
        return {'doi': clean_doi, 'pdf_url': pdf_url, 'status': 'success', 'source': 'sci-hub'}
    if isinstance(err, requests.exceptions.SSLError):
        return {'doi': clean_doi, 'status': _err_text(err)}
    return {'doi': clean_doi, 'status': 'not_found'}


def search_paper_by_doi(doi, meta=None, open_copy_failed=False):
    """Links to a free legal copy of a DOI, else WeLib /scidb/<doi>, else Sci-Hub; nothing is downloaded.

    Every search checks open access first so WeLib and Sci-Hub are never contacted for a free paper.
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
            return {'doi': clean, 'status': 'open_access_check_failed: WeLib and Sci-Hub were not contacted; try again'}
        if free:
            return {'doi': clean, **free, 'status': 'success', 'source': 'open access', **(meta or crossref_meta(clean))}

    welib_err = None
    try:
        res = _fetch_welib_scidb(clean)
    except Exception as e:
        welib_err = e
        log.warning('WeLib lookup failed for %s: %s', clean, _err_text(e))
        res = {'doi': clean, 'status': _err_text(e) if isinstance(e, requests.exceptions.SSLError) else 'not_found'}

    if res.get('status') == 'success' and res.get('pdf_url'):
        return {**res, **(meta or crossref_meta(clean))}

    sh = _fetch_scihub(clean)
    if sh.get('status') == 'success':
        if res.get('record_url'):
            sh['record_url'] = res['record_url']
        return {**sh, **(meta or crossref_meta(clean))}

    if res.get('status') == 'success':
        return {**res, **(meta or crossref_meta(clean))}
    if res.get('status') in ('captcha_required',) or str(res.get('status', '')).startswith(('rejected_pdf_url', 'redirected:')):
        return res
    if isinstance(welib_err, requests.exceptions.SSLError):
        return res
    return sh


def search_paper_by_title(title, open_copy_failed=False):
    """Find a DOI for title via Crossref, then check open access, WeLib and Sci-Hub."""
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
    """Search Crossref by keyword (1..10 results) and return papers with a free, WeLib or Sci-Hub copy."""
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
