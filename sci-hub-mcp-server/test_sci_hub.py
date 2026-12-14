"""Offline checks for sci_hub_search / sci_hub_server. Run: python -B sci-hub-mcp-server/test_sci_hub.py"""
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
import sci_hub_search as ss
import sci_hub_server

real_open_copy, ss.open_copy = ss.open_copy, lambda doi: {}  # most checks below are about papers with no free copy
logging.disable(logging.CRITICAL)  # keep output clean; the stdout check below still catches print()


def no_network(*a, **k):
    raise AssertionError('test tried to use the network')


requests.Session.send = no_network  # safety net: nothing below may reach a real host

ADDRS = {'localhost': '127.0.0.1', 'mirror.example': '93.184.216.34'}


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
    """Patch requests.get to return responses in order; returns the recorded calls."""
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


class FakeSciHub:
    """Only the private methods the search uses; no fetch, so calling it would fail."""
    base_url = 'https://mirror.example/'

    def __init__(self, *urls, mirrors=2):
        self.urls, self.mirrors, self.lookups = list(urls), mirrors, 0

    def _get_direct_url(self, doi):
        self.lookups += 1
        u = self.urls.pop(0)
        if isinstance(u, Exception):
            raise u
        return u

    def _change_base_url(self):
        self.mirrors -= 1
        if self.mirrors <= 0:
            raise Exception('No more scihub urls available, none are working')


def use_scihub(fake):
    ss.create_scihub_instance = lambda: fake
    return fake


real_create = ss.create_scihub_instance
PDF = 'https://mirror.example/p.pdf'

# DOI validation
for d in ('10.1038/nature09492', 'doi:10.1038/nature09492', 'https://doi.org/10.1038/nature09492',
          'http://doi.org/10.1038/nature09492', 'https://dx.doi.org/10.1038/nature09492.', 'DOI:10.1038/nature09492)'):
    assert ss.normalize_doi(d) == '10.1038/nature09492', d
# HTML PDF extraction covers iframe, embed, object and onclick button
assert ss._extract_pdf_src('<iframe src="//sci-hub.se/x.pdf"></iframe>') == 'https://sci-hub.se/x.pdf'
assert ss._extract_pdf_src('<embed id="pdf" src="/downloads/a.pdf#navpanes=0"/>') == '/downloads/a.pdf#navpanes=0'
assert ss._extract_pdf_src('<object data="https://mirror.example/b.pdf"></object>') == 'https://mirror.example/b.pdf'
assert ss._extract_pdf_src('<button onclick="location.href=\'/dl/c.pdf?download=true\'">save</button>') == '/dl/c.pdf?download=true'
ss.create_scihub_instance = no_network
for bad in ('http://127.0.0.1:11434/x.pdf', '12345678'):
    assert ss.search_paper_by_doi(bad) == {'doi': bad, 'status': 'invalid_doi'}, bad

# validate_pdf_url
for bad in ('http://mirror.example/x.pdf', 'https://localhost/x.pdf', 'https://127.0.0.1/x.pdf',
            'https://10.0.0.5/x.pdf', 'https://169.254.169.254/latest', 'https:///x.pdf'):
    assert raises(ss.validate_pdf_url, bad), bad
assert ss.validate_pdf_url(PDF) == PDF

# session wrapper: verify forced, default timeout only when none given
seen = []
requests.Session.get = lambda self, url, **kw: seen.append(kw)
sh = real_create()
sh.session.get('https://x/', timeout=1, verify=False)
sh.session.get('https://x/')
assert seen == [{'timeout': 1, 'verify': ss.VERIFY}, {'timeout': 30, 'verify': ss.VERIFY}], seen

# downloads
with tempfile.TemporaryDirectory() as tmp:
    base = Path(tmp) / 'base'
    os.environ['SCIHUB_DOWNLOAD_DIR'] = str(base)
    serve()  # any request in the rejection cases pops an empty queue and fails the test
    assert raises(ss.download_paper, PDF, '../escape.pdf')
    assert raises(ss.download_paper, PDF, str(Path(tmp) / 'outside.pdf'))
    assert raises(ss.download_paper, PDF, 'paper.txt')
    base.mkdir()
    (base / 'exists.pdf').write_bytes(b'old')
    assert raises(ss.download_paper, PDF, 'exists.pdf')
    assert (base / 'exists.pdf').read_bytes() == b'old'
    try:
        os.symlink(tmp, base / 'link', target_is_directory=True)
        assert raises(ss.download_paper, PDF, 'link/escape.pdf')
    except OSError:
        pass  # no symlink privilege on this Windows account

    calls = serve(resp())
    path = ss.download_paper(PDF, 'sub/Paper.PDF')
    assert path == (base / 'sub' / 'Paper.PDF').resolve() and path.read_bytes() == b'%PDF-1.4 fake'
    assert calls[0][1]['allow_redirects'] is False and calls[0][1]['verify'] is ss.VERIFY

    calls = serve(resp(302, location='/final.pdf'), resp())
    assert ss.download_paper(PDF, 'redirected.pdf').exists()
    assert calls[1][0] == 'https://mirror.example/final.pdf'

    ss.MAX_PDF_BYTES = 16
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
            ss.download_paper(PDF, name)
            raise AssertionError(f'{name} was accepted')
        except ValueError as e:
            if name == 'conn.pdf':
                assert 'SCIHUB_INSECURE_TLS=1' in str(e)
        assert not (base / name).exists(), name
    assert len(calls) == 1
    ss.MAX_PDF_BYTES = 100 * 1024 * 1024
    assert not list(base.rglob('*.part')), list(base.rglob('*.part'))

    # server tool wraps both outcomes
    serve(resp())
    out = asyncio.run(sci_hub_server.download_scihub_pdf(PDF, 'tool.pdf'))
    assert out == f'PDF saved to {(base / "tool.pdf").resolve()}', out
    assert asyncio.run(sci_hub_server.download_scihub_pdf(PDF, '../x.pdf')).startswith('Failed to download PDF: ')

# title / keyword: text passed unmodified in params, rows clamped
text = 'A & B: rows=999#x'
calls = serve(crossref([]))
assert ss.search_paper_by_title(text)['status'] == 'not_found'
assert calls[0] == (ss.CROSSREF, {'params': {'query.title': text, 'rows': 1}, 'timeout': 15, 'verify': ss.VERIFY})
for n, rows in ((999, 10), (0, 1), (-5, 1), (3, 3)):
    calls = serve(crossref([]))
    ss.search_papers_by_keyword(text, n)
    assert calls[0][1]['params'] == {'query': text, 'rows': rows} and calls[0][1]['timeout'] == 15

# keyword search resolves URLs without SciHub.fetch and reuses Crossref metadata
item = {'DOI': '10.1234/abc', 'title': ['T'], 'author': [{'family': 'Doe', 'given': 'J'}, {'family': 'Roe'}],
        'issued': {'date-parts': [[2020, 1]]}}
calls = serve(crossref([item]))
fake = use_scihub(FakeSciHub(None, 'https://mirror.example/abc.pdf'))
assert ss.search_papers_by_keyword('k', 5) == [{'doi': '10.1234/abc', 'pdf_url': 'https://mirror.example/abc.pdf',
                                                'status': 'success', 'source': 'sci-hub', 'title': 'T', 'author': 'Doe, J; Roe', 'year': '2020'}]
assert len(calls) == 1 and fake.lookups == 2  # no per-DOI Crossref request

# DOI search fetches Crossref metadata; failure leaves empty fields
calls = serve(resp(body=json.dumps({'message': item}).encode(), ctype='application/json'))
use_scihub(FakeSciHub(PDF))
r = ss.search_paper_by_doi('doi:10.1234/abc')
assert r['title'] == 'T' and r['year'] == '2020' and calls[0][0] == ss.CROSSREF + '/10.1234%2Fabc'
serve(requests.exceptions.ConnectionError('down'))
use_scihub(FakeSciHub(PDF))
assert ss.search_paper_by_doi('10.1234/abc') == {'doi': '10.1234/abc', 'pdf_url': PDF, 'status': 'success', 'source': 'sci-hub',
                                                 'title': '', 'author': '', 'year': ''}

# mirrors exhausted, unsafe mirror URL, TLS error surfaced; nothing on stdout
out = io.StringIO()
with contextlib.redirect_stdout(out):
    fake = use_scihub(FakeSciHub(None, None, None))
    assert ss.search_paper_by_doi('10.1234/abc') == {'doi': '10.1234/abc', 'status': 'not_found'}
    assert fake.lookups == 2
    use_scihub(FakeSciHub('http://127.0.0.1:11434/x.pdf'))
    assert 'pdf_url' not in ss.search_paper_by_doi('10.1234/abc')
    use_scihub(FakeSciHub(requests.exceptions.SSLError('bad cert'), mirrors=1))
    assert 'SCIHUB_INSECURE_TLS=1' in ss.search_paper_by_doi('10.1234/abc')['status']
    use_scihub(FakeSciHub(RuntimeError('boom'), mirrors=1))
    assert ss.search_paper_by_doi('10.1234/abc')['status'] == 'not_found'
    serve(requests.exceptions.ConnectionError('down'))
    assert ss.search_paper_by_title('t')['status'] == 'not_found'
    serve(requests.exceptions.ConnectionError('down'))
    assert ss.search_papers_by_keyword('k') == []
assert out.getvalue() == '', out.getvalue()

# a paper that is free elsewhere never reaches Sci-Hub, by DOI, title or keyword; neither does a failed check
ss.open_copy = lambda doi: {'pdf_url': 'https://free.example/a.pdf'}
fake = use_scihub(FakeSciHub(PDF))
serve(crossref([item]), crossref([item]))
found = [ss.search_paper_by_doi('10.1234/abc', {'title': 'T'}), ss.search_paper_by_title('t'), *ss.search_papers_by_keyword('k')]
assert [f['source'] for f in found] == ['open access'] * 3 and fake.lookups == 0
serve(requests.exceptions.ConnectionError('down'))
ss.open_copy = real_open_copy
assert ss.search_paper_by_doi('10.1234/abc')['status'].startswith('open_access_check_failed') and fake.lookups == 0
assert ss.search_paper_by_doi('10.1234/abc', {'title': 'T'}, open_copy_failed=True)['source'] == 'sci-hub' and fake.lookups == 1
serve(resp(404))
assert real_open_copy('10.1234/abc') == {}
# OpenAlex: when best_oa_location has no pdf_url, pick an OA pdf_url from locations[]
serve(resp(body=json.dumps({
    'best_oa_location': {'pdf_url': None, 'landing_page_url': 'https://landing.example/1'},
    'locations': [{'is_oa': False, 'pdf_url': 'https://closed.example/x.pdf'},
                  {'is_oa': True, 'pdf_url': 'https://pmc.example/paper.pdf', 'landing_page_url': 'https://pmc.example/1'}],
}).encode(), ctype='application/json'))
assert real_open_copy('10.1234/abc') == {'pdf_url': 'https://pmc.example/paper.pdf', 'page_url': 'https://landing.example/1'}
# search_paper_by_title forwards open_copy_failed=True
ss.open_copy = lambda doi: {'pdf_url': 'https://free.example/a.pdf'}
fake = use_scihub(FakeSciHub(PDF))
serve(crossref([item]))
assert ss.search_paper_by_title('t', open_copy_failed=True)['source'] == 'sci-hub' and fake.lookups == 1
ss.open_copy = real_open_copy
serve(crossref([item]))
assert asyncio.run(sci_hub_server.get_paper_metadata('10.1234/abc')).get('error') and fake.lookups == 1

# every tool has a description, and clients are told when to use them
assert len(sci_hub_server.INSTRUCTIONS) < 2048 and sci_hub_server.mcp.instructions == sci_hub_server.INSTRUCTIONS  # Claude Code cuts at 2 KB
tools = asyncio.run(sci_hub_server.mcp.list_tools())
assert len(tools) == 5 and all((t.description or '').strip() for t in tools), [(t.name, t.description) for t in tools]

print('ok')
