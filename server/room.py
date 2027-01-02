"""The room that the server runs: a browser without a window simulates it, and the pages of all who look only show it.

The browser opens /room with a key that only it gets, and connects to /live with that. Pages connect to /live without one. What the
room says goes to every page, and what a page asks for goes to the room. When the browser ends, it is started again, and the room goes on from
the state that it saved. The browser closes itself when the server is gone.
"""
import asyncio
import json
import logging
import os
import secrets
import shutil
import subprocess
import tempfile
import time
from pathlib import Path
from urllib.parse import urlsplit

from aiohttp import WSMsgType, web

from .activity import Activity

log = logging.getLogger("server.room")

START_TIMEOUT = 60        # s for the browser to open the room
RETRY = (1, 5, 15, 60)    # s before each new start of a browser that failed. The last one goes on
MOST_WAITING = 400        # messages for a page that does not keep up. Then it has to connect again
COMMANDS = ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "chrome", "msedge")
PROGRAMS = (r"Google\Chrome\Application\chrome.exe", r"Microsoft\Edge\Application\msedge.exe", r"Chromium\Application\chrome.exe")
MAC = ("Google Chrome", "Microsoft Edge", "Chromium")
OPTIONS = ("--headless=new", "--no-first-run", "--no-default-browser-check", "--mute-audio", "--window-size=320,240", "--disable-extensions",
           "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows")
NO_BROWSER = "The server found no Chrome, Edge or Chromium to run the room in. Start it with --browser and the path of one."


def find_browser():
    """The path of a browser that can run the room, or None."""
    places = [Path(os.environ[name], program) for name in ("ProgramFiles", "ProgramFiles(x86)", "LocalAppData") if name in os.environ for program in PROGRAMS]
    places += [Path(f"/Applications/{name}.app/Contents/MacOS/{name}") for name in MAC]
    return next((str(path) for path in places if path.is_file()), None) or next(filter(None, map(shutil.which, COMMANDS)), None)


class Room:
    def __init__(self):
        self.key = secrets.token_urlsafe(24)
        self.host = None        # the connection of the browser that runs the room
        self.pages = {}         # connection -> what is still to be sent to it
        self.trouble = ""       # why there is no room
        self.opened = asyncio.Event()
        self.ai = Activity(self.tell_pages)

    # --- connections ----------------------------------------------------------------

    def opens(self, request):
        """Whether the request comes from the browser that runs the room."""
        return secrets.compare_digest(request.query.get("key", "").encode(), self.key.encode())

    def news(self):
        return json.dumps({"type": "host", "up": self.host is not None, "trouble": self.trouble})

    def tell_pages(self, data):
        for ws, waiting in list(self.pages.items()):
            if waiting.full():
                del self.pages[ws]
                asyncio.ensure_future(ws.close(code=1013))
            else:
                waiting.put_nowait(data)

    async def connect(self, request):
        origin = request.headers.get("Origin")
        if origin and urlsplit(origin).netloc != request.host:
            return web.json_response({"error": "cross-origin connections are not allowed"}, status=403)
        key = request.query.get("key")
        if key is not None and not self.opens(request):
            return web.json_response({"error": "wrong key"}, status=403)
        ws = web.WebSocketResponse(heartbeat=20, max_msg_size=(64 if key is None else 8192) * 1024)
        await ws.prepare(request)
        await (self.serve_page(ws) if key is None else self.serve_host(ws))
        return ws

    async def serve_host(self, ws):
        if self.host:
            await self.host.close()
        self.host, self.trouble = ws, ""
        self.opened.set()
        self.tell_pages(self.news())
        log.info("The room is open")
        try:
            async for message in ws:
                if message.type == WSMsgType.BINARY:
                    self.tell_pages(message.data)
                elif message.type == WSMsgType.TEXT:
                    if message.data.startswith('{"type":"log"'):
                        log.warning("In the room: %s", json.loads(message.data).get("text"))
                    else:
                        self.tell_pages(message.data)
        finally:
            if self.host is ws:
                self.host = None
                self.opened.clear()
                self.tell_pages(self.news())

    async def serve_page(self, ws):
        waiting = self.pages[ws] = asyncio.Queue(MOST_WAITING)
        waiting.put_nowait(self.news())
        waiting.put_nowait(self.ai.news())

        async def send():
            while True:
                data = await waiting.get()
                await (ws.send_bytes(data) if isinstance(data, bytes) else ws.send_str(data))

        sending = asyncio.ensure_future(send())
        try:
            async for message in ws:
                if message.type != WSMsgType.TEXT:
                    continue
                try:
                    command = json.loads(message.data)
                    if not isinstance(command, dict) or not isinstance(command.get("do"), str):
                        raise ValueError
                except ValueError:
                    await ws.send_json({"type": "error", "message": 'send a JSON object with "do"'})
                    continue
                await self.tell_host(command)
        finally:
            self.pages.pop(ws, None)
            sending.cancel()
            await self.tell_host({"do": "left"})

    async def tell_host(self, command):
        if self.host and not self.host.closed:
            try:
                await self.host.send_json(command)
            except ConnectionError:
                pass  # its own loop notices

    async def close(self, *_):
        for ws in [*self.pages, *([self.host] if self.host else [])]:
            await ws.close()

    # --- the browser ----------------------------------------------------------------

    async def run(self, browser, host, port):
        """Keeps a browser running that has the room open."""
        browser = browser or find_browser()
        if not browser:
            self.trouble = NO_BROWSER
            log.error(NO_BROWSER)
            self.tell_pages(self.news())
            return
        address = {"0.0.0.0": "127.0.0.1", "::": "[::1]"}.get(host, host)
        failed = 0
        prefix = f"pick-place-room-{port}-"
        while True:
            try:
                _, writer = await asyncio.open_connection(address.strip("[]"), port)
                writer.close()
                break
            except OSError:
                await asyncio.sleep(0.1)  # the server is not listening yet
        for left in Path(tempfile.gettempdir()).glob(prefix + "*"):  # by a server that was killed
            await asyncio.to_thread(remove, left)
        while True:
            began = asyncio.get_running_loop().time()
            profile = tempfile.mkdtemp(prefix=prefix)
            process = None
            try:
                process = subprocess.Popen([browser, *OPTIONS, f"--user-data-dir={profile}", f"http://{address}:{port}/room?key={self.key}"],
                                           stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                log.info("Opening the room in %s", browser)
                last_open = began
                while process.poll() is None:
                    now = asyncio.get_running_loop().time()
                    if self.host:
                        last_open = now
                    elif now - last_open > START_TIMEOUT:
                        raise OSError(f"the room did not open in {START_TIMEOUT} s")
                    await asyncio.sleep(0.25)
                raise OSError("the browser has ended")
            except OSError as e:
                failed = 0 if asyncio.get_running_loop().time() - began > 2 * START_TIMEOUT else failed + 1
                wait = RETRY[min(max(failed, 1), len(RETRY)) - 1]
                self.trouble = f"The room is not running: {e}. The server starts it again."
                log.warning("%s Next try in %s s", self.trouble, wait)
                self.tell_pages(self.news())
            finally:
                if process and process.poll() is None:
                    process.terminate()
                    try:
                        await asyncio.to_thread(process.wait, 5)
                    except subprocess.TimeoutExpired:
                        process.kill()
                await asyncio.to_thread(remove, profile)
            await asyncio.sleep(wait)


def remove(folder):
    """Deletes the browser's profile. Its last processes may hold on to it for a moment."""
    for _ in range(20):
        shutil.rmtree(folder, ignore_errors=True)
        if not os.path.exists(folder):
            return
        time.sleep(0.25)
