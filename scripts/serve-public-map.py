#!/usr/bin/env python3
import argparse
import hashlib
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from nbmap.map_server import ASSETS, MAX_BYTES, matches_etag
from nbmap.place_names import MAX_PLACE_BODY, PlaceNameRejected, PlaceNameUnavailable, PlaceNames
from nbmap.viewer_resources import BUNDLE_HASH, IMMUTABLE_FILES
from nbmap.public_map import validate_public
from nbmap.public_updates import PublicUpdates
import json
import re

HISTORICAL_IMMUTABLE_FILES = {'theme-init.js': 'text/javascript', 'fonts/smiley-sans/SmileySans-Oblique.woff2': 'font/woff2'}


def create_server(root, port=8766, dataset_path=None, *, assets_root=None, updates_config=None, updates_state=None, updates=None, read_only_places=False):
    root = Path(root).absolute()
    assets_root = Path(assets_root).absolute() if assets_root else root / 'assets'
    dataset_path = Path(dataset_path).resolve() if dataset_path else root / 'dataset.json'
    validate_public(json.loads(dataset_path.read_bytes()))
    names = PlaceNames.open(dataset_path)
    updates = updates or PublicUpdates(updates_config, updates_state, dataset_path)
    allowed = {('/index.html' if route == '/' else route): (file, mime) for route, (file, mime) in ASSETS.items()}
    allowed['/'] = ('index.html', 'text/html; charset=utf-8')
    allowed['/dataset.json'] = ('dataset.json', 'application/json; charset=utf-8')
    for vendor in ('leaflet', 'gcoord', 'lucide'):
        allowed[f'/vendor/{vendor}/LICENSE'] = (f'vendor/{vendor}/LICENSE', 'text/plain; charset=utf-8')

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            raw_target = self.requestline.split()[1]
            if raw_target != self.path or '?' in raw_target or '#' in raw_target:
                self.send_error(404)
                return
            if raw_target == '/api/place-names':
                self.send_error(405)
                return
            if raw_target == '/api/update':
                state = updates.snapshot()
                self.update_reply(503 if state['phase'] == 'unavailable' else 200, state)
                return
            immutable = raw_target.startswith('/assets/')
            if immutable:
                bundle_hash, _, filename = raw_target[len('/assets/'):].partition('/')
                mime = IMMUTABLE_FILES.get(filename) or HISTORICAL_IMMUTABLE_FILES.get(filename)
                if not BUNDLE_HASH.fullmatch(bundle_hash) or mime is None:
                    self.send_error(404)
                    return
                active_assets = assets_root.resolve()
                target = (active_assets / bundle_hash / filename).resolve()
                if not target.is_relative_to(active_assets) or not target.is_file():
                    self.send_error(404)
                    return
                entry = (filename, mime)
            else:
                entry = allowed.get(raw_target)
            if entry is None:
                self.send_error(404)
                return
            filename, mime = entry
            if not immutable:
                active_root = root.resolve()
                target = dataset_path if filename == 'dataset.json' else (active_root / filename).resolve()
                if filename != 'dataset.json' and not target.is_relative_to(active_root):
                    self.send_error(404)
                    return
            try:
                with target.open('rb') as stream:
                    body = stream.read(MAX_BYTES + 1)
                if len(body) > MAX_BYTES:
                    raise ValueError('oversized')
            except (OSError, ValueError):
                self.send_error(503)
                return
            if filename == 'index.html' and read_only_places:
                body = body.replace(b'<html ', b'<html data-readonly-places ', 1)
            if filename == 'dataset.json':
                try:
                    served = names.overlay(body)
                except ValueError:
                    self.send_error(503)
                    return
                body, etag = served.body, '"' + served.etag + '"'
            else:
                etag = '"' + hashlib.sha256(body).hexdigest() + '"'
            unchanged = matches_etag(self.headers, etag)
            self.send_response(304 if unchanged else 200)
            if filename == 'dataset.json':
                self.send_header('X-Along-Cache', 'public-v1')
            self.send_header('Content-Type', mime)
            self.send_header('Content-Length', str(len(body)))
            self.send_header('ETag', etag)
            self.send_header('Cache-Control', 'public, max-age=31536000, immutable' if immutable else 'no-cache')
            self.send_header('X-Content-Type-Options', 'nosniff')
            self.send_header('Referrer-Policy', 'strict-origin-when-cross-origin')
            self.send_header('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://tile.openstreetmap.org; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
            self.end_headers()
            if self.command != 'HEAD' and not unchanged:
                self.wfile.write(body)

        do_HEAD = do_GET

        def update_reply(self, status, state=None):
            body = json.dumps(state if state is not None else updates.snapshot(), separators=(',', ':')).encode()
            self.send_response(status)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Content-Length', str(len(body)))
            self.send_header('Cache-Control', 'no-store')
            self.send_header('X-Content-Type-Options', 'nosniff')
            self.send_header('Referrer-Policy', 'strict-origin-when-cross-origin')
            self.end_headers()
            if self.command != 'HEAD':
                self.wfile.write(body)

        def _plain(self, status, message):
            body = message.encode()
            self.send_response(status)
            self.send_header('Content-Type', 'text/plain; charset=utf-8')
            self.send_header('Content-Length', str(len(body)))
            self.send_header('Cache-Control', 'no-store')
            self.send_header('X-Content-Type-Options', 'nosniff')
            self.send_header('Referrer-Policy', 'strict-origin-when-cross-origin')
            self.end_headers()
            self.wfile.write(body)

        def _place_name_origin_ok(self):
            fetch_sites = self.headers.get_all('Sec-Fetch-Site', [])
            if updates.allowed_origin is None:
                return 'cross-site' not in fetch_sites
            origins = self.headers.get_all('Origin', [])
            if origins != [updates.allowed_origin]:
                return False
            return not fetch_sites or (len(fetch_sites) == 1 and fetch_sites[0] in ('same-origin', 'none'))

        def place_names(self):
            if not self._place_name_origin_ok():
                self._plain(403, 'Forbidden')
                return
            if len(self.headers.get_all('Content-Type', [])) != 1 or self.headers.get_content_type() != 'application/json' or self.headers.get('Content-Encoding'):
                self._plain(415, 'Unsupported media type')
                return
            lengths = self.headers.get_all('Content-Length', [])
            if self.headers.get('Transfer-Encoding') or len(lengths) != 1 or not re.fullmatch(r'[0-9]+', lengths[0]):
                self._plain(400, '名称无效。')
                return
            size = int(lengths[0])
            if size > MAX_PLACE_BODY:
                self._plain(413, '名称太多。')
                return
            try:
                self.connection.settimeout(5)
                raw = self.rfile.read(size)
                if len(raw) != size:
                    raise ValueError('short body')
                with dataset_path.open('rb') as stream:
                    dataset = stream.read(MAX_BYTES + 1)
                if len(dataset) > MAX_BYTES:
                    raise ValueError('oversized dataset')
                body = names.save(raw, dataset)
            except PlaceNameRejected as error:
                self._plain(error.status, error.public_message)
                return
            except (PlaceNameUnavailable, OSError, ValueError, UnicodeError):
                self._plain(500, '名称没有保存，请重试。')
                return
            self.send_response(200)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Content-Length', str(len(body)))
            self.send_header('Cache-Control', 'no-store')
            self.send_header('X-Content-Type-Options', 'nosniff')
            self.send_header('Referrer-Policy', 'strict-origin-when-cross-origin')
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            if self.path == '/api/place-names':
                if read_only_places:
                    self.send_error(405)
                else:
                    self.place_names()
                return
            if self.path != '/api/update':
                self.unsupported()
                return
            if updates.allowed_origin is None:
                self.update_reply(503)
                return
            origins = self.headers.get_all('Origin', [])
            fetch_sites = self.headers.get_all('Sec-Fetch-Site', [])
            if origins != [updates.allowed_origin] or (fetch_sites and (len(fetch_sites) != 1 or fetch_sites[0] not in ('same-origin', 'none'))):
                self.update_reply(403)
                return
            if len(self.headers.get_all('Content-Type', [])) != 1 or self.headers.get_content_type() != 'application/json' or self.headers.get('Content-Encoding'):
                self.update_reply(415)
                return
            lengths = self.headers.get_all('Content-Length', [])
            if self.headers.get('Transfer-Encoding') or len(lengths) != 1 or not re.fullmatch(r'[0-9]+', lengths[0]):
                self.update_reply(400)
                return
            if len(lengths[0]) > 2 or int(lengths[0]) > 64:
                self.update_reply(413)
                return
            try:
                self.connection.settimeout(5)
                raw = self.rfile.read(int(lengths[0]))
                if len(raw) != int(lengths[0]) or json.loads(raw) != {}:
                    raise ValueError('Invalid update body')
            except (OSError, ValueError):
                self.update_reply(400)
                return
            result = updates.request_update()
            self.update_reply(result.status, result.snapshot)

        def unsupported(self):
            if self.path == '/api/update':
                self.update_reply(405)
            else:
                self.send_error(405)

        do_PUT = do_DELETE = do_PATCH = do_OPTIONS = do_TRACE = do_CONNECT = unsupported

    class Server(ThreadingHTTPServer):
        def server_close(self):
            updates.close()
            super().server_close()

    try:
        server = Server(('127.0.0.1', port), Handler)
    except OSError:
        updates.close()
        raise
    server.daemon_threads = True
    return server


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--root', type=Path, required=True)
    parser.add_argument('--dataset', type=Path)
    parser.add_argument('--assets-root', type=Path)
    parser.add_argument('--port', type=int, default=8766)
    parser.add_argument('--updates-config', type=Path)
    parser.add_argument('--updates-state', type=Path)
    args = parser.parse_args()
    server = create_server(args.root, args.port, args.dataset,
                           assets_root=args.assets_root,
                           read_only_places=os.environ.get('ALONG_READONLY_PLACES') == '1',
                           updates_config=args.updates_config, updates_state=args.updates_state)
    print(f'Static map origin: http://127.0.0.1:{server.server_port}/', flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
