"""Works out how to sort the books in the racks with few moves."""
import math
from bisect import bisect_right
from dataclasses import dataclass

from .cell import CELL, RACKS, SLOTS
from .drive import are_close

AROUND = ("far left", "left", "back left", "back right", "far back left", "far back right", "right", "far right")  # the racks in order


MOVE_TIME, DRIVE_TIME = 12, 10  # s, roughly


@dataclass(frozen=True)
class Tray:
    """Where a book is that is on the tray of a robot."""
    robot: int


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
    """Moves (book, slot) for one robot that is at the rack `at`, see share_moves. Here the slot None means its tray."""
    moves = share_moves([(book, Tray(0) if slot is None else slot) for book, slot in books], rack, [at])
    return [(book, None if isinstance(slot, Tray) else slot) for book, slot, _ in moves]


def share_moves(books, rack=None, at=(None,)):
    """Moves (book, slot, robot) that sort the books in a rack, or in all of them, when carried out in this order.

    `books` are (book, slot) of all books in the racks and on the trays, as they should stand, and `at` is the rack where
    each robot is. A slot may also be the Tray of a robot. Books on it get sorted in. They change racks on it, several at a time,
    and it is where one waits while others swap places. One place on the tray is kept free for that: then the robot can
    always take a book out of a place and put the one from the tray there that belongs in it.

    Robots work at the same time but not at the same rack, nor at two side by side. Each only has to wait for those earlier moves of the others
    that have to do with the same book or place. Who does what follows from roughly how long everything takes.
    """
    at = list(at)
    slots = READING_ORDER[rack] if rack else [slot for name in AROUND for slot in READING_ORDER[name]]
    where = dict(books)
    scope = [(book, slot) for book, slot in books if isinstance(slot, Tray) or slot in set(slots)]
    if len(scope) > len(slots):
        raise NoRoom("The books on the tray do not fit into that rack.")
    goal = targets(scope, slots)
    holder = {slot: book for book, slot in books if not isinstance(slot, Tray)}
    pending = [book for book in goal if where[book] != goal[book]]
    most = len(CELL["tray"]["slots"])
    moves = []
    clocks, ready = [0.0] * len(at), {}  # when each robot has done its moves, and when each place or rack is free
    rack_of = lambda slot: not isinstance(slot, Tray) and SLOTS[slot].rack

    def put(book, slot, robot, name):
        ends = where[book], slot
        near = [rack for rack in AROUND if are_close(rack, name)]
        start = max(clocks[robot] + (DRIVE_TIME if at[robot] != name else 0), ready.get(name, 0), *(ready.get(key, 0) for key in (*ends, book)))
        clocks[robot] = start + MOVE_TIME
        for other, place in enumerate(at):
            if other != robot and place in near:
                at[other] = None  # it has to make room
        at[robot] = name
        ready.update({key: clocks[robot] for key in (*ends, *(near if len(at) > 1 else ()), book)})
        moves.append((book, slot, robot))
        holder.pop(where[book], None)
        where[book] = slot
        if not isinstance(slot, Tray):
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

    def next_move(robot, name):
        """Something for a robot to do at the rack `name`, as (book, slot), or None."""
        tray = Tray(robot)
        loaded = [book for book in pending if where[book] == tray]
        here = [book for book in pending if rack_of(where[book]) == name]
        deliver = [book for book in loaded if rack_of(goal[book]) == name]
        for book in deliver + [book for book in here if rack_of(goal[book]) == name]:
            if goal[book] not in holder:
                return book, goal[book]
        if len(loaded) < most - 1:
            for book in here:
                if rack_of(goal[book]) != name:
                    return book, tray
        if len(loaded) < most:
            if deliver:
                return holder[goal[deliver[0]]], tray
            for book in here:
                if rack_of(goal[book]) == name and swapped(book):
                    return book, tray
        return None

    def choose():
        """The next move as (book, slot, robot, rack): of the robot that is done first, unless that would have to wait for a rack."""
        for patient in (True, False) if len(at) > 1 else (False,):
            for robot in sorted(range(len(at)), key=clocks.__getitem__):
                # On to the rack for which there are most books on the tray, or else where most books are in the wrong place.
                loads = lambda name: sum(where[book] == Tray(robot) and rack_of(goal[book]) == name for book in pending)
                wrong = lambda name: sum(rack_of(where[book]) == name for book in pending)
                taken = [name for name in AROUND if patient and any(
                    place and other != robot and are_close(name, place) for other, place in enumerate(at))]
                for name in [at[robot], *sorted(AROUND, key=lambda name: (-loads(name), -wrong(name)))]:
                    if name and name not in taken and (move := next_move(robot, name)):
                        return *move, robot, name
        # Only if the tray was full from the start.
        free = [slot for slot in slots if slot not in holder]
        if not free:
            raise NoRoom("The tray is full. Take one of its books to the table first.")
        book = next(book for book in pending if isinstance(where[book], Tray))
        return book, free[0], where[book].robot, rack_of(free[0])

    while pending:
        put(*choose())
    return moves
