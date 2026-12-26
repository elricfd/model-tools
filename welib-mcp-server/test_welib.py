"""Offline checks for welib_search / welib_server. Run: python -B welib-mcp-server/test_welib.py"""
import asyncio
import contextlib
import io
import ipaddress
import json
import logging
import os
import socket
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import requests
from requests.structures import CaseInsensitiveDict
import welib_search as ws
import welib_server

real_open_copy, ws.open_copy = ws.open_copy, lambda doi: {}
logging.disable(logging.CRITICAL)


def no_network(*a, **k):
    raise AssertionError('test tried to use the network')


requests.Session.send = no_network

ADDRS = {
    'localhost': '127.0.0.1',
    'mirror.example': '93.184.216.34',
    'welib.gl': '93.184.216.34',
    'cdn.example': '93.184.216.34',
    'sci.bban.top': '93.184.216.34',
    'sci-hub.ee': '93.184.216.34',
}


def fake_getaddrinfo(host, port, *a, **k):
    ip = ADDRS.get(host, host)
    try:
        ipaddress.ip_address(ip)
    except ValueError:
        raise socket.gaierror('offline test')
    return [(socket.AF_INET, socket.SOCK_STREAM, 6, '', (ip, port))]


socket.getaddrinfo = fake_getaddrinfo


def resp(status=200, body=b'%PDF-1.4 fake', ctype='application/pdf', location=None):
    r = requests.Response()
    r.status_code = status
    r.headers = CaseInsensitiveDict({'Content-Type': ctype})
    if location:
        r.headers['Location'] = location
    r.raw = io.BytesIO(body)
    return r


def serve(*responses):
    calls, queue = [], list(responses)

    def get(url, **kw):
        calls.append((url, kw))
        r = queue.pop(0)
        if isinstance(r, Exception):
            raise r
        return r

    requests.get = get
    return calls


def crossref(items):
    return resp(body=json.dumps({'message': {'items': items}}).encode(), ctype='application/json')


def raises(fn, *a):
    try:
        fn(*a)
    except ValueError:
        return True
    return False


PDF = 'https://cdn.example/p.pdf'
SCIHUB_PDF = 'https://sci.bban.top/pdf/10.1234/abc.pdf?t=1'
SCIDB_HTML = (
    b'<html><body>'
    b'<a href="/search?q=10.1234/abc.pdf">search</a>'
    b'<a href="/md5/deadbeef">Record in WeLib</a>'
    b'<a href="https://cdn.example/p.pdf">download</a>'
    b'</body></html>'
)
IFRAME_HTML = (
    b'<html><body>'
    b'<a href="/md5/deadbeef">Record</a>'
    b'<iframe src="/pdfjs/web/viewer.html?file=https%3A%2F%2Fcdn.example%2Fp.pdf"></iframe>'
    b'</body></html>'
)
SCIHUB_HTML = b'<html><body><iframe src="https://sci.bban.top/pdf/10.1234/abc.pdf?t=1#view=FitH"></iframe></body></html>'

# DOI validation
for d in ('10.1038/nature09492', 'doi:10.1038/nature09492', 'https://doi.org/10.1038/nature09492',
          'http://doi.org/10.1038/nature09492', 'https://dx.doi.org/10.1038/nature09492.', 'DOI:10.1038/nature09492)'):
    assert ws.normalize_doi(d) == '10.1038/nature09492', d
for bad in ('http://127.0.0.1:11434/x.pdf', '12345678'):
    assert ws.search_paper_by_doi(bad) == {'doi': bad, 'status': 'invalid_doi'}, bad

# HTML link extraction for WeLib and Sci-Hub
assert ws._extract_scidb_links(SCIDB_HTML, 'https://welib.gl') == {
    'record_url': 'https://welib.gl/md5/deadbeef',
    'pdf_url': 'https://cdn.example/p.pdf',
}
assert ws._extract_scidb_links(IFRAME_HTML, 'https://welib.gl') == {
    'record_url': 'https://welib.gl/md5/deadbeef',
    'pdf_url': 'https://cdn.example/p.pdf',
}
assert ws._extract_scidb_links(b'<html><body>empty</body></html>', 'https://welib.gl') == {
    'record_url': None,
    'pdf_url': None,
}
assert ws._extract_scihub_pdf(SCIHUB_HTML, 'https://sci-hub.ee') == SCIHUB_PDF
assert ws._extract_scihub_pdf(b'<embed src="//sci-hub.ee/a.pdf#navpanes=0"/>', 'https://sci-hub.ee') == 'https://sci-hub.ee/a.pdf'
assert ws._extract_scihub_pdf(b'<button onclick="location.href=\'/dl/c.pdf?download=true\'">save</button>', 'https://sci-hub.ee') == 'https://sci-hub.ee/dl/c.pdf?download=true'

# validate_pdf_url
for bad in ('http://mirror.example/x.pdf', 'https://localhost/x.pdf', 'https://127.0.0.1/x.pdf',
            'https://10.0.0.5/x.pdf', 'https://169.254.169.254/latest', 'https:///x.pdf'):
    assert raises(ws.validate_pdf_url, bad), bad
assert ws.validate_pdf_url(PDF) == PDF

# WELIB_BASE_URL must be https; SCIHUB_MIRRORS=off disables Sci-Hub
os.environ['WELIB_BASE_URL'] = 'http://welib.gl'
assert raises(ws._base_url)
os.environ.pop('WELIB_BASE_URL', None)
assert ws._base_url() == 'https://welib.gl'
os.environ['SCIHUB_MIRRORS'] = 'off'
assert ws._scihub_mirrors() == []
os.environ['SCIHUB_MIRRORS'] = 'sci-hub.ee'
assert ws._scihub_mirrors() == ['sci-hub.ee']

# downloads
with tempfile.TemporaryDirectory() as tmp:
    base = Path(tmp) / 'base'
    os.environ['WELIB_DOWNLOAD_DIR'] = str(base)
    serve()
    assert raises(ws.download_paper, PDF, '../escape.pdf')
    assert raises(ws.download_paper, PDF, str(Path(tmp) / 'outside.pdf'))
    assert raises(ws.download_paper, PDF, 'paper.txt')
    base.mkdir()
    (base / 'exists.pdf').write_bytes(b'old')
    assert raises(ws.download_paper, PDF, 'exists.pdf')
    assert (base / 'exists.pdf').read_bytes() == b'old'
    try:
        os.symlink(tmp, base / 'link', target_is_directory=True)
        assert raises(ws.download_paper, PDF, 'link/escape.pdf')
    except OSError:
        pass

    calls = serve(resp())
    path = ws.download_paper(PDF, 'sub/Paper.PDF')
    assert path == (base / 'sub' / 'Paper.PDF').resolve() and path.read_bytes() == b'%PDF-1.4 fake'
    assert calls[0][1]['allow_redirects'] is False and calls[0][1]['verify'] is ws.VERIFY

    calls = serve(resp(302, location='/final.pdf'), resp())
    assert ws.download_paper(PDF, 'redirected.pdf').exists()
    assert calls[1][0] == 'https://cdn.example/final.pdf'

    ws.MAX_PDF_BYTES = 16
    for name, responses in [
        ('html.pdf', [resp(body=b'<html>captcha</html>')]),
        ('ctype.pdf', [resp(ctype='text/html')]),
        ('big.pdf', [resp(body=b'%PDF-' + b'x' * 100)]),
        ('404.pdf', [resp(404)]),
        ('private.pdf', [resp(302, location='https://127.0.0.1/x.pdf')]),
        ('loop.pdf', [resp(302, location=PDF)] * 4),
        ('conn.pdf', [requests.exceptions.SSLError('bad cert')]),
    ]:
        calls = serve(*responses)
        try:
            ws.download_paper(PDF, name)
            raise AssertionError(f'{name} was accepted')
        except ValueError as e:
            if name == 'conn.pdf':
                assert 'WELIB_INSECURE_TLS=1' in str(e)
        assert not (base / name).exists(), name
    assert len(calls) == 1
    ws.MAX_PDF_BYTES = 100 * 1024 * 1024
    assert not list(base.rglob('*.part')), list(base.rglob('*.part'))

    serve(resp())
    out = asyncio.run(welib_server.download_welib_pdf(PDF, 'tool.pdf'))
    assert out == f'PDF saved to {(base / "tool.pdf").resolve()}', out
    assert asyncio.run(welib_server.download_welib_pdf(PDF, '../x.pdf')).startswith('Failed to download PDF: ')

# title / keyword: text passed unmodified in params, rows clamped
text = 'A & B: rows=999#x'
calls = serve(crossref([]))
assert ws.search_paper_by_title(text)['status'] == 'not_found'
assert calls[0] == (ws.CROSSREF, {'params': {'query.title': text, 'rows': 1}, 'timeout': 15, 'verify': ws.VERIFY})
for n, rows in ((999, 10), (0, 1), (-5, 1), (3, 3)):
    calls = serve(crossref([]))
    ws.search_papers_by_keyword(text, n)
    assert calls[0][1]['params'] == {'query': text, 'rows': rows} and calls[0][1]['timeout'] == 15

# keyword search hits /scidb/<doi> once per candidate (no Sci-Hub needed when WeLib has pdf_url)
item = {'DOI': '10.1234/abc', 'title': ['T'], 'author': [{'family': 'Doe', 'given': 'J'}, {'family': 'Roe'}],
        'issued': {'date-parts': [[2020, 1]]}}
calls = serve(crossref([item]), resp(body=SCIDB_HTML, ctype='text/html'))
assert ws.search_papers_by_keyword('k', 5) == [{
    'doi': '10.1234/abc',
    'page_url': 'https://welib.gl/scidb/10.1234/abc',
    'record_url': 'https://welib.gl/md5/deadbeef',
    'pdf_url': PDF,
    'status': 'success',
    'source': 'welib',
    'title': 'T',
    'author': 'Doe, J; Roe',
    'year': '2020',
}]
assert len(calls) == 2 and calls[1][0] == 'https://welib.gl/scidb/10.1234/abc'

# Sci-Hub fallback fires when WeLib misses (/search redirect) or hits captcha
calls = serve(resp(302, location='/search?index=journals&q=10.1234/abc'), resp(body=SCIHUB_HTML, ctype='text/html'))
r = ws.search_paper_by_doi('10.1234/abc', {'title': 'T'})
assert r == {'doi': '10.1234/abc', 'pdf_url': SCIHUB_PDF, 'status': 'success', 'source': 'sci-hub', 'title': 'T'}
assert calls[1][0] == 'https://sci-hub.ee/10.1234/abc'

calls = serve(resp(302, location='/verify_captcha'), resp(body=SCIHUB_HTML, ctype='text/html'))
r = ws.search_paper_by_doi('10.1234/abc', {'title': 'T'})
assert r['source'] == 'sci-hub' and r['pdf_url'] == SCIHUB_PDF

# If WeLib has only record_url and Sci-Hub has direct pdf_url, keep both; if Sci-Hub misses, keep WeLib record_url
serve(resp(body=b'<a href="/md5/deadbeef">r</a>', ctype='text/html'), resp(body=SCIHUB_HTML, ctype='text/html'))
r = ws.search_paper_by_doi('10.1234/abc', {'title': 'T'})
assert r['source'] == 'sci-hub' and r['pdf_url'] == SCIHUB_PDF and r['record_url'] == 'https://welib.gl/md5/deadbeef'
serve(resp(body=b'<a href="/md5/deadbeef">r</a>', ctype='text/html'), resp(404))
r = ws.search_paper_by_doi('10.1234/abc', {'title': 'T'})
assert r['source'] == 'welib' and r['record_url'] == 'https://welib.gl/md5/deadbeef' and 'pdf_url' not in r

# DOI search fetches Crossref metadata; failure leaves empty fields
calls = serve(resp(body=SCIDB_HTML, ctype='text/html'), resp(body=json.dumps({'message': item}).encode(), ctype='application/json'))
r = ws.search_paper_by_doi('doi:10.1234/abc')
assert r['title'] == 'T' and r['year'] == '2020' and calls[1][0] == ws.CROSSREF + '/10.1234%2Fabc'
serve(resp(body=SCIDB_HTML, ctype='text/html'), requests.exceptions.ConnectionError('down'))
assert ws.search_paper_by_doi('10.1234/abc') == {
    'doi': '10.1234/abc',
    'page_url': 'https://welib.gl/scidb/10.1234/abc',
    'record_url': 'https://welib.gl/md5/deadbeef',
    'pdf_url': PDF,
    'status': 'success',
    'source': 'welib',
    'title': '',
    'author': '',
    'year': '',
}

# captcha (both fail), unsafe PDF URL, TLS error, missing page, nothing on stdout
out = io.StringIO()
with contextlib.redirect_stdout(out):
    serve(resp(302, location='/verify_captcha'), resp(404))
    assert ws.search_paper_by_doi('10.1234/abc')['status'] == 'captcha_required'
    serve(resp(body=b'<a href="https://127.0.0.1/x.pdf">bad</a>', ctype='text/html'), resp(404))
    assert ws.search_paper_by_doi('10.1234/abc')['status'].startswith('rejected_pdf_url')
    serve(resp(body=b'<a href="/md5/deadbeef">r</a><a href="https://127.0.0.1/x.pdf">bad</a>', ctype='text/html'), resp(404))
    r = ws.search_paper_by_doi('10.1234/abc', {'title': 'T'})
    assert r['status'] == 'success' and r['record_url'] == 'https://welib.gl/md5/deadbeef' and 'pdf_url' not in r
    serve(requests.exceptions.SSLError('bad cert'), resp(404))
    assert 'WELIB_INSECURE_TLS=1' in ws.search_paper_by_doi('10.1234/abc')['status']
    serve(resp(404), resp(404))
    assert ws.search_paper_by_doi('10.1234/abc')['status'] == 'not_found'
    serve(requests.exceptions.ConnectionError('down'))
    assert ws.search_paper_by_title('t')['status'] == 'not_found'
    serve(requests.exceptions.ConnectionError('down'))
    assert ws.search_papers_by_keyword('k') == []
assert out.getvalue() == '', out.getvalue()

# open access always checked first (arXiv DOI, OpenAlex, Europe PMC); WeLib/Sci-Hub never contacted if OA found or check fails
ws.open_copy = lambda doi: {'pdf_url': 'https://free.example/a.pdf'}
calls = serve(crossref([item]), crossref([item]))
found = [ws.search_paper_by_doi('10.1234/abc', {'title': 'T'}), ws.search_paper_by_title('t'), *ws.search_papers_by_keyword('k')]
assert [f['source'] for f in found] == ['open access'] * 3 and not any('welib' in u or 'sci-hub' in u for u, _ in calls)
calls = serve(requests.exceptions.ConnectionError('down'))
ws.open_copy = real_open_copy
assert ws.search_paper_by_doi('10.1234/abc')['status'].startswith('open_access_check_failed') and len(calls) == 1
assert ws.open_copy('10.48550/arXiv.1706.03762') == {
    'pdf_url': 'https://arxiv.org/pdf/1706.03762.pdf',
    'page_url': 'https://arxiv.org/abs/1706.03762',
}
serve(resp(body=SCIDB_HTML, ctype='text/html'))
assert ws.search_paper_by_doi('10.1234/abc', {'title': 'T'}, open_copy_failed=True)['source'] == 'welib'
serve(resp(404), resp(body=json.dumps({'resultList': {'result': []}}).encode(), ctype='application/json'))
assert real_open_copy('10.1234/abc') == {}
# OpenAlex miss falls back to Europe PMC open access
serve(resp(404), resp(body=json.dumps({'resultList': {'result': [{
    'isOpenAccess': 'Y',
    'pmcid': 'PMC1817752',
    'fullTextUrlList': {'fullTextUrl': [{'availabilityCode': 'OA', 'documentStyle': 'pdf', 'url': 'https://europepmc.org/articles/PMC1817752?pdf=render'}]},
}]}}).encode(), ctype='application/json'))
assert real_open_copy('10.1234/abc') == {'pmcid': 'PMC1817752', 'page_url': 'https://pmc.ncbi.nlm.nih.gov/articles/PMC1817752/'}
serve(resp(body=json.dumps({
    'best_oa_location': {'pdf_url': None, 'landing_page_url': 'https://landing.example/1'},
    'locations': [{'is_oa': False, 'pdf_url': 'https://closed.example/x.pdf'},
                  {'is_oa': True, 'pdf_url': 'https://pmc.example/paper.pdf', 'landing_page_url': 'https://pmc.example/1'}],
}).encode(), ctype='application/json'))
assert real_open_copy('10.1234/abc') == {'pdf_url': 'https://pmc.example/paper.pdf', 'page_url': 'https://landing.example/1'}
ws.open_copy = lambda doi: {'pdf_url': 'https://free.example/a.pdf'}
calls = serve(crossref([item]), resp(body=SCIDB_HTML, ctype='text/html'))
assert ws.search_paper_by_title('t', open_copy_failed=True)['source'] == 'welib'
ws.open_copy = real_open_copy
calls = serve(crossref([item]))
assert asyncio.run(welib_server.get_paper_metadata('10.1234/abc')).get('error') and not any('welib' in u or 'sci-hub' in u for u, _ in calls)

# every tool has a description, and clients are told when to use them
assert len(welib_server.INSTRUCTIONS) < 2048 and welib_server.mcp.instructions == welib_server.INSTRUCTIONS
tools = asyncio.run(welib_server.mcp.list_tools())
assert len(tools) == 5 and all((t.description or '').strip() for t in tools), [(t.name, t.description) for t in tools]

print('ok')
