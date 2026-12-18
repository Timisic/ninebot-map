import json
import hashlib
import re
import threading
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from .dataset import validate_dataset
from .place_names import MAX_PLACE_BODY, PlaceNameRejected, PlaceNameUnavailable, PlaceNames
from .viewer_resources import ASSETS, WEB_ROOT, viewer_resources

MAX_BYTES = 40 * 1024 * 1024


def matches_etag(headers, etag):
    # If-None-Match on GET/HEAD uses weak comparison, including CDN-compressed variants.
    return any(tag.strip().removeprefix('W/') in ('*', etag)
               for value in headers.get_all('If-None-Match', []) for tag in value.split(','))


def read_map_dataset(path):
    with Path(path).open('rb') as source:
        raw = source.read(MAX_BYTES + 1)
    if len(raw) > MAX_BYTES:
        raise ValueError('地图数据超过 40 MB 上限，请缩小范围')
    try:
        data = json.loads(raw)
    except (ValueError, UnicodeError):
        raise ValueError('地图文件不是有效 JSON') from None
    validate_dataset(data)
    if len(data['rides']) > 25000 or sum(len(t['points']) for t in data['tracks']) > 300000:
        raise ValueError('地图数据超过 25,000 条行程或 300,000 个点上限')
    return json.dumps(data, ensure_ascii=False, allow_nan=False, separators=(',', ':')).encode('utf-8')


def create_server(dataset_path=None, port=0):
    if not isinstance(port, int) or not 0 <= port <= 65535:
        raise ValueError('端口必须在 0 到 65535 之间')
    dataset_path = Path(dataset_path).resolve() if dataset_path else None
    names = PlaceNames.open(dataset_path) if dataset_path else None
    snapshot = read_map_dataset(dataset_path) if dataset_path else None
    dataset_lock = threading.Lock()
    revision = hashlib.sha256(snapshot).hexdigest() if snapshot else None
    signature = None
    def current_snapshot():
        nonlocal snapshot, revision, signature
        with dataset_lock:
            path = dataset_path
            # Old generation-specific launch commands also follow the atomic pointer.
            if path.parent.parent.name == 'prepared' and (path.parent.parent / 'latest.json').exists():
                try:
                    pointer = json.loads((path.parent.parent / 'latest.json').read_text())
                    candidate = (path.parent.parent / pointer['directory'] / 'dataset.json').resolve()
                    if candidate.is_relative_to(path.parent.parent):
                        path = candidate
                except (ValueError, KeyError, OSError, TypeError):
                    pass
            try:
                stat = path.stat()
                current = (str(path), stat.st_mtime_ns, stat.st_size, stat.st_ino)
                if current != signature:
                    candidate = read_map_dataset(path)
                    snapshot = candidate
                    revision = hashlib.sha256(candidate).hexdigest()
                    signature = current
            except (ValueError, OSError):
                pass  # Keep the last validated dataset during failed/invalid replacement.
            return snapshot, revision
    resources = viewer_resources(WEB_ROOT).routes

    class Handler(BaseHTTPRequestHandler):
        server_version = 'LocalRideMap'
        sys_version = ''

        def log_message(self, *args):
            pass

        def _reply(self, status, content=b'', mime='text/plain; charset=utf-8', etag=None):
            if etag and matches_etag(self.headers, '"' + etag + '"'):
                status = 304
            self.send_response(status)
            self.send_header('Content-Type', mime)
            self.send_header('Content-Length', str(len(content)))
            self.send_header('X-Content-Type-Options', 'nosniff')
            self.send_header('Referrer-Policy', 'strict-origin-when-cross-origin')
            self.send_header('Cache-Control', 'no-store')
            if etag:
                self.send_header('ETag', '"' + etag + '"')
            self.send_header('Cross-Origin-Resource-Policy', 'same-origin')
            self.send_header('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://tile.openstreetmap.org; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
            self.end_headers()
            if self.command != 'HEAD' and status != 304:
                self.wfile.write(content)

        def _valid_request(self):
            expected = f'127.0.0.1:{self.server.server_port}'
            return self.headers.get('Host') == expected and self.headers.get('Origin') in (None, 'http://' + expected) and self.headers.get('Sec-Fetch-Site') not in ('cross-site',)

        def do_GET(self):
            if not self._valid_request():
                self._reply(403, b'Forbidden')
                return
            raw_target = self.requestline.split()[1]
            if raw_target == self.path == '/api/place-names':
                self._reply(405, b'Method not allowed')
                return
            if raw_target == self.path == '/dataset.json' and dataset_path:
                content, _revision = current_snapshot()
                try:
                    served = names.overlay(content)
                except ValueError:
                    self._reply(503, b'Unavailable')
                    return
                self._reply(200, served.body, 'application/json; charset=utf-8', served.etag)
                return
            resource = resources.get(raw_target) if raw_target == self.path else None
            if resource is None:
                self._reply(404, b'Not found')
                return
            self._reply(200, *resource)

        do_HEAD = do_GET

        def _unsupported(self):
            self._reply(405, b'Method not allowed')

        def _read_limited(self, limit):
            lengths = self.headers.get_all('Content-Length')
            if self.headers.get('Transfer-Encoding') or not lengths or len(lengths) != 1 or re.fullmatch(r'[0-9]+', lengths[0]) is None:
                return None, 400
            size = int(lengths[0])
            if size > limit:
                return None, 413
            try:
                self.connection.settimeout(5)
                raw = self.rfile.read(size)
            except OSError:
                return None, 400
            if len(raw) != size:
                return None, 400
            return raw, None

        def do_POST(self):
            if not self._valid_request():
                self._reply(403, b'Forbidden')
                return
            if self.path != '/api/place-names' or names is None:
                self._unsupported()
                return
            raw, status = self._read_limited(MAX_PLACE_BODY)
            if status:
                self._reply(status, ('名称太多。' if status == 413 else '名称无效。').encode())
                return
            try:
                content, _revision = current_snapshot()
                body = names.save(raw, content)
            except PlaceNameRejected as error:
                self._reply(error.status, error.public_message.encode())
                return
            except (PlaceNameUnavailable, OSError, ValueError):
                self._reply(500, '名称没有保存，请重试。'.encode())
                return
            self._reply(200, body, 'application/json; charset=utf-8')

        do_PUT = do_DELETE = do_PATCH = do_OPTIONS = do_TRACE = do_CONNECT = _unsupported

    server = ThreadingHTTPServer(('127.0.0.1', port), Handler)
    server.daemon_threads = True
    return server


def serve_map(dataset_path=None, port=8765, no_open=False):
    server = create_server(dataset_path, port)
    url = f'http://127.0.0.1:{server.server_port}/'
    print(f'本地骑行地图：{url}', flush=True)
    print('仅本机访问；默认离线。按 Ctrl-C 关闭。', flush=True)
    if not no_open:
        webbrowser.open(url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print('\n本地地图已关闭。', flush=True)
    finally:
        server.server_close()
    return 0
