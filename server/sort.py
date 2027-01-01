"""Works out how to sort the books in the racks with few moves."""
import math
from bisect import bisect_right

from .cell import CELL, RACKS, SLOTS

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
    offsets = [index.get(slot, -1) - k for k, (_, slot) in enumerate(books)]  # one on the tray cannot stay
    staying = _staying(offsets, len(slots) - len(books))
    goal, offset = {}, 0
    for k, (book, _) in enumerate(books):
        if k in staying:
            offset = offsets[k]
        goal[book] = slots[k + offset]
    return goal


def sort_moves(books, rack=None, at=None):
    """Moves (book, slot) that sort the books in a rack, or in all of them, when carried out in this order.

    `books` are (book, slot) of all books in the racks and on the tray, as they should stand, and `at` is the rack where
    the robot is. The slot None means the tray. Books on it get sorted in. They change racks on it, several at a time,
    and it is where one waits while others swap places. One place on the tray is kept free for that: then the robot can
    always take a book out of a place and put the one from the tray there that belongs in it.
    """
    slots = READING_ORDER[rack] if rack else [slot for name in AROUND for slot in READING_ORDER[name]]
    where = dict(books)
    scope = [(book, slot) for book, slot in books if slot is None or slot in set(slots)]
    if len(scope) > len(slots):
        raise NoRoom("The books on the tray do not fit into that rack.")
    goal = targets(scope, slots)
    holder = {slot: book for book, slot in books if slot is not None}
    pending = [book for book in goal if where[book] != goal[book]]
    most = len(CELL["tray"]["slots"])
    moves = []
    rack_of = lambda slot: slot is not None and SLOTS[slot].rack

    def put(book, slot):
        moves.append((book, slot))
        holder.pop(where[book], None)
        where[book] = slot
        if slot is not None:
            holder[slot] = book
            if slot == goal[book]:
                pending.remove(book)

    def swapped(book):
        """Whether this book and others in its rack only have to change places with each other."""
        other = book
        while (other := holder.get(goal[other])) in goal:
            if other == book:
                return True
            if rack_of(goal[other]) != rack_of(where[book]):
                return False
        return False

    def next_move():
        """Something to do in the rack where the robot is, or None."""
        loaded = [book for book in pending if where[book] is None]
        here = [book for book in pending if rack_of(where[book]) == at]
        deliver = [book for book in loaded if rack_of(goal[book]) == at]
        for book in deliver + [book for book in here if rack_of(goal[book]) == at]:
            if goal[book] not in holder:
                return book, goal[book]
        if len(loaded) < most - 1:
            for book in here:
                if rack_of(goal[book]) != at:
                    return book, None
        if len(loaded) < most:
            if deliver:
                return holder[goal[deliver[0]]], None
            for book in here:
                if swapped(book):
                    return book, None
        return None

    while pending:
        # On to the rack for which there are most books on the tray, or else where most books are in the wrong place.
        loads = lambda name: sum(where[book] is None and rack_of(goal[book]) == name for book in pending)
        wrong = lambda name: sum(rack_of(where[book]) == name for book in pending)
        for at in [at, *sorted(AROUND, key=lambda name: (-loads(name), -wrong(name)))]:
            if at and (move := next_move()):
                break
        else:
            # Only if the tray was full from the start.
            free = [slot for slot in slots if slot not in holder]
            if not free:
                raise NoRoom("The tray is full. Take one of its books to the table first.")
            move = next(book for book in pending if where[book] is None), free[0]
        put(*move)
    return moves
