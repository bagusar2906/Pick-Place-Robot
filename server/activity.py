"""Which AI is at work right now, so that the page can show it. The server itself calls them, so this is what really happens."""
import asyncio
import contextlib
import itertools
import json

FLASH = 4  # s for which something short stays


class Activity:
    def __init__(self, tell):
        """`tell(text)` sends a message to all pages."""
        self.tell, self.uses, self.ids = tell, {}, itertools.count()
        self.helper = None  # {"name", "isHere"}: who helps with free requests, and whether on this computer
        self.eyes = None    # who answers questions about pictures
        self.short = {}     # who -> (the id of its use, the timer that ends it)

    def news(self):
        return json.dumps({"type": "ai", "helper": self.helper, "eyes": self.eyes, "uses": list(self.uses.values())})

    def _begin(self, who, what, here):
        number = next(self.ids)
        self.uses[number] = {"who": who, "what": what, "isHere": here}
        self.tell(self.news())
        return number

    def _end(self, number):
        if self.uses.pop(number, None):
            self.tell(self.news())

    @contextlib.contextmanager
    def using(self, who, what, here=False):
        """Around a call. `here` is whether it stays on this computer."""
        number = self._begin(who, what, here)
        try:
            yield
        finally:
            self._end(number)

    def flash(self, who, what):
        """For something on this computer that is over at once."""
        if who in self.short:
            number, timer = self.short.pop(who)
            timer.cancel()
            self.uses.pop(number, None)
        number = self._begin(who, what, True)
        self.short[who] = number, asyncio.get_running_loop().call_later(FLASH, self._end, number)
