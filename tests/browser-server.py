"""Local-only browser test server. Exposes scene handles in the served JS only.

Run: python tests/browser-server.py [port]
The normal Web/ files and production server do not expose these test handles.
"""
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1] / 'Web'


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def do_GET(self):
        if self.path.split('?')[0] == '/js/main.js':
            source = (ROOT / 'js/main.js').read_text(encoding='utf-8')
            marker = '  game({ renderer, init() {'
            assert source.count(marker) == 1
            handles = '''  window.__carTest = { controllerManager, trafficSystem, parkedCars,
    carDamage, cameraSystem, renderer, resetGame, savePlayerState, getInOrOut,
    selectMode, travelBy, joinSecondPlayer, split, specials, truckRigs, allColliders,
    addColliders, dropColliderCells, groundHeight, carHealthUI,
    carContracts, carContractUI, mapSystem, teleportTo };
'''
            data = source.replace(marker, handles + marker).encode('utf-8')
            self.send_response(200)
            self.send_header('Content-Type', 'text/javascript; charset=utf-8')
            self.send_header('Content-Length', str(len(data)))
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()
            self.wfile.write(data)
            return
        super().do_GET()

    def log_message(self, format, *args):
        if str(args[1]) != '200':
            super().log_message(format, *args)


if __name__ == '__main__':
    ThreadingHTTPServer(('127.0.0.1', int(sys.argv[1]) if len(sys.argv) > 1 else 8011), Handler).serve_forever()
