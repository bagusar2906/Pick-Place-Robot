"""Works out how to sort the books in the racks with few moves."""
import math
from bisect import bisect_right

from .cell import RACKS, SLOTS

AROUND = ("left", "back", "right")  # the racks as somebody in the middle of the room sees them, left to right


class NoRoom(Exception):
    """The message is shown to the user."""


def _reading_order(rack):
    """The slots of a rack from the top shelf down, and from left to right as one looks at it."""
    left = (-math.sin(rack.yaw), math.cos(rack.yaw))
    return sorted((i for i, slot in enumerate(SLOTS) if slot.rack == rack.name),
                  key=lambda i: (-round(SLOTS[i].position[2], 3), -SLOTS[i].position[0] * left[0] - SLOTS[i].position[1] * left[1]))


READING_ORDER = {rack.name: _reading_order(rack) for rack in RACKS}


def _staying(offsets, most):
    """Indices of the most books that can stay. Later ones need at least as many empty places before them."""
    ends, last, before = [], [], {}  # of the best choices of each length: offset, index
    for k, offset in enumerate(offsets):
        if not 0 <= offset <= most:
            continue
        at = bisect_right(ends, offset)
        before[k] = last[at - 1] if at else None
        ends[at:at + 1], last[at:at + 1] = [offset], [k]
    chain, k = [], last[-1] if last else None
    while k is not None:
        chain.append(k)
        k = before[k]
    return set(chain)


def targets(books, slots):
    """Where each book goes: {book: slot}. `books` are (book, slot now) as they should stand, `slots` in reading order.

    Empty places may stay anywhere between the books, so that as many books as possible can stay.
    """
    index = {slot: i for i, slot in enumerate(slots)}
    offsets = [index[slot] - k for k, (_, slot) in enumerate(books)]
    staying = _staying(offsets, len(slots) - len(books))
    goal, offset = {}, 0
    for k, (book, _) in enumerate(books):
        if k in staying:
            offset = offsets[k]
        goal[book] = slots[k + offset]
    return goal


def sort_moves(books, rack=None):
    """Moves (book, slot) that sort the books in a rack, or in all of them, when carried out in this order.

    `books` are (book, slot) of all books in the racks, as they should stand.
    """
    slots = READING_ORDER[rack] if rack else [slot for name in AROUND for slot in READING_ORDER[name]]
    where = dict(books)
    goal = targets([(book, slot) for book, slot in books if slot in set(slots)], slots)
    free = set(range(len(SLOTS))) - set(where.values())
    pending = [book for book in goal if where[book] != goal[book]]
    moves, at = [], None  # at: the rack where the robot is

    def drives(book, slot):
        """How many of the two ends of a move are in another rack than the one before."""
        return (SLOTS[where[book]].rack != at) + (SLOTS[slot].rack != SLOTS[where[book]].rack)

    while pending:
        ready = [(book, goal[book]) for book in pending if goal[book] in free]
        if not ready:
            # The rest have swapped places with each other. One has to step aside.
            ready = [(book, slot) for book in pending for slot in sorted(free)]
            if not ready:
                raise NoRoom("Sorting needs an empty place in the racks. Take a book to the table first.")
        book, slot = min(ready, key=lambda move: drives(*move))
        moves.append((book, slot))
        free.add(where[book])
        free.remove(slot)
        where[book], at = slot, SLOTS[slot].rack
        if slot == goal[book]:
            pending.remove(book)
    return moves
