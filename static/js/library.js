// The people who use the library: they walk up to the far side of a table, hand in books and ask for others. What they bring and want becomes
// errands for the robots, see team.js. As soon as the robots have too little to do, somebody else comes in.
// Others, the readers, take a book out of a rack themselves, read it in the reading room and leave it on the table there. A robot takes it back.
import * as THREE from 'three';
import { makePerson } from './floor.js';
import { DRAWN } from './worker.js';

const NAMES = ['Ayu', 'Budi', 'Citra', 'Dewi', 'Eko', 'Fitri', 'Gita', 'Hadi', 'Indah', 'Joko', 'Kirana', 'Lukman', 'Maya', 'Nina', 'Omar', 'Putri', 'Rizal', 'Sari', 'Tono', 'Wulan'];
const SHIRTS = [0x3f8f8a, 0xb5527a, 0x6a62b8, 0x5c9650, 0xc0503f, 0x3d77b5];
const LANES = [-0.35, 0.35];  // m from the middle of a table: where one person each walks up to it and stands
const STAND = 0.35;      // m between the table and somebody who stands at it
const DOOR = 4;          // m from there to where people come from
const SPEED = 0.9;       // m/s
const RADIUS = 0.17;     // m
const HAND = { ahead: 0.24, height: 1.05 };  // m, where somebody carries a book
const AWAY = { x: 0, y: 0, z: -50, turn: 0 };  // where the books are that somebody has at home
const PAUSE = 2;         // s between two people who come in
const SPARE = 2;         // errands that should wait beside those that the robots do
const LEAST = 2;         // people who are there in any case
const LENT = 10;         // books that are lent on average
const MOST_ON_TABLE = 5;  // books on a table, with those on their way there. The robots need some space
const BOTH = 0.4;        // how often somebody who hands in a book wants another one
const RETRY = 20;        // s before the robots try something again that failed
const LONG = 90;         // s that a book may wait to be put away before what people want. Then it has its turn
const TRIES = 2;         // how often they try to bring a book before the person leaves without it

const LABEL = { width: 512, height: 128, size: 0.05, above: 1.8, raised: 1.4 };  // pixels, share of the view, m above the floor, and labels by which that on the second lane is higher, so that it does not cover its neighbour's

const READERS = 0.35;      // how often somebody who comes in is a reader, while there is a seat
export const SEAT = 0.45;  // m, height of the stools
const SITTING = { down: 0.37, height: 0.8 };  // m by which somebody sits lower than they stand, and the height of the book they read
const READING = [40, 80];  // s that somebody reads
const TAKING = 3;          // s that it takes to choose a book
const BESIDE = 0.3;        // m between the table and the middle of a stool
const AT_RACK = { stand: 0.5, clear: 1.8 };  // m in front of a rack, where somebody takes a book, and where no robot needs them to leave
// Points on the ways of the readers: outside, at the side door of the reading room, and around the robot at the main table.
const OUTSIDE = [0.2, -8], DOOR_SIDE = [0.2, -5.35], CORNER = [0.2, -1.35], MIDDLE = -1.2;
const KEEP = { robot: 0.8, person: 0.4, solid: 0.2 };  // m that readers keep from the middle of a robot, from each other, and from walls and furniture
const SIDESTEPS = [0, 0.6, -0.6, 1.2, -1.2, 1.9, -1.9];  // rad from the straight way, in which they try to get around
const STUCK = 10;          // s after which they only mind the robots

/** The stools in the reading room, facing the table: { table, x, y, turn }. */
export const seatsOf = (cell) => cell.tables.filter(({ reading }) => reading).flatMap((at) => LANES.map((y) => (
  { table: at.name, ...cell.fromTable(at, { x: cell.table.x[1] + BESIDE, y: 0.85 * y, turn: Math.PI }) })));

const round = (v) => Math.round(v * 1000) / 1000;
const any = (list) => list[Math.floor(Math.random() * list.length)];

export class Library {
  constructor(sim, team) {
    Object.assign(this, { sim, team, visitors: [], count: 0 });
    sim.floor.visitors = this.visitors;
    const { cell } = sim, { table, rack } = cell;
    this.seats = seatsOf(cell);
    /** What the readers walk around: { x, y, turn, half }. */
    this.solids = [
      ...cell.wallPlaces.map((wall) => ({ ...wall, turn: 0 })),
      ...cell.tableMiddles.map(({ x, y, turn }) => ({ x, y, turn, half: [(table.x[1] - table.x[0]) / 2, (table.y[1] - table.y[0]) / 2] })),
      ...cell.realSides.map(({ name, angle }) => {
        const [x, y] = this.before(name, -rack.depth / 2);
        return { x, y, turn: THREE.MathUtils.degToRad(angle), half: [rack.depth / 2, rack.width / 2] };
      })];
    this.reset();
  }

  /** Nobody is there, and no book is lent. */
  reset() {
    this.isOpen = false;
    for (const visitor of [...this.visitors]) this.remove(visitor);
    this.lent = new Map();      // book id -> the name of who has it, from when they take it until they put it on a table
    this.toShelve = new Map();  // book id on a table that has to go to the racks -> when to ask the robots for that, in the time of the simulation
    this.since = new Map();     // the same books -> since when they wait
    this.borrowed = this.returned = this.read = 0;
    this.nextAt = 0;            // when somebody may come in
  }

  /** Switches the library on: people come in. The books that lie on the tables go to the racks, to make space. */
  open() {
    this.isOpen = true;
    for (const id of this.team.tabled.keys()) if (!this.visitors.some(({ wants }) => wants === id)) this.toShelve.set(id, 0);
  }

  /** Switches it off: all leave, with the books they have in their hands, and what waits for the robots because of them is dropped. They finish what they are doing. */
  close() {
    this.isOpen = false;
    this.toShelve.clear();
    this.team.queue = this.team.queue.filter(({ forLibrary }) => !forLibrary);
    for (const visitor of this.visitors) this.leave(visitor);
  }

  /** Somebody does not want the robots to move this book after all. */
  drop(id) {
    this.toShelve.delete(id);
    for (const visitor of this.visitors) if (visitor.wants === id) this.leave(visitor);
  }

  // --- people -----------------------------------------------------------------------

  add(visitor) {
    visitor.object = makePerson(visitor.shirt);
    this.visitors.push(visitor);
    this.sim.floor.group.add(visitor.object);
    this.sim.floor.walk(visitor, visitor.x, visitor.y);
    pose(visitor);
  }

  remove(visitor) {
    this.release(visitor);
    this.visitors.splice(this.visitors.indexOf(visitor), 1);  // the scanners look at this same list
    this.sim.floor.group.remove(visitor.object);
    visitor.label?.material.map.dispose();
    visitor.label?.material.dispose();
  }

  leave(visitor) {
    if (visitor.doing && !visitor.isLeaving) visitor.way = this.wayOut(visitor);
    Object.assign(visitor, { brings: null, wants: null, isLeaving: true });
  }

  /** A place on somebody's lane, this far from where they stand at the table. */
  onLane({ table, lane }, away) {
    const { cell } = this.sim;
    return cell.fromTable(cell.tables.find(({ name }) => name === table), { x: cell.table.x[1] + STAND + away, y: LANES[lane], turn: Math.PI });
  }

  /** How many books are on a table or on their way there. */
  load(table) {
    const { books, cell } = this.sim;
    const there = books.filter((book) => !book.isOut && !this.sim.isHeld(book) && !this.sim.isRiding(book) && this.sim.slotOf(book) < 0 && cell.tableAt(book.object.position) === table);
    return there.length + this.visitors.filter((one) => one.table === table && (one.brings !== null || (one.wants !== null && !there.some(({ id }) => id === one.wants)))).length;
  }

  /** Lets somebody in, if there is a place for them and something to do. */
  invite() {
    const { team, sim: { cell } } = this;
    if (Math.random() < READERS && this.inviteReader()) return;
    const lanes = cell.tables.filter(({ reading }) => !reading).flatMap(({ name }) => LANES.map((_, lane) => ({ table: name, lane })))
      .filter(({ table, lane }) => !this.visitors.some((one) => one.table === table && one.lane === lane))
      .map((at) => ({ ...at, load: this.load(at.table) + Math.random() / 2 })).filter(({ load }) => load < MOST_ON_TABLE).sort((a, b) => a.load - b.load);
    if (!lanes.length) return;
    const [{ table, lane }] = lanes;
    const home = [...this.lent.keys()].filter((id) => !this.visitors.some(({ brings, holds }) => brings === id || holds === id));
    const brings = home.length && Math.random() < home.length / (2 * LENT) ? any(home) : null;
    const wants = brings === null || Math.random() < BOTH ? this.pick() : null;
    if (brings === null && wants === null) return;
    const name = brings === null ? any(NAMES.filter((one) => !this.visitors.some((other) => other.name === one))) : this.lent.get(brings);
    const { x, y, turn } = this.onLane({ table, lane }, DOOR);
    this.add({ id: ++this.count, name, shirt: any(SHIRTS), radius: RADIUS, table, lane, x, y, turn, brings, wants, holds: brings, took: null, gave: null, tries: 0, askAt: 0, isLeaving: false });
  }

  /** A book in the racks that nobody has asked for and that `isGood`, or null. */
  pick(isGood = () => true) {
    const free = [...this.team.shelved.values()].filter((id) => isGood(id) && !this.team.errandOf(id) && !this.visitors.some(({ wants }) => wants === id));
    return free.length ? any(free) : null;
  }

  // --- readers ----------------------------------------------------------------------
  // `doing` is one of: toRack, toSeat, reading. `way` are the points to walk to, `past` those since the door. `rack` is where they take a book. They wait
  // at the door until one is free. In the room they would stand in the way of the robots, which they wait for.

  /** Lets a reader in, if there is a seat and space on the table there. Not during a job for all robots, which may rely on what is in the racks. */
  inviteReader() {
    const { team } = this, readers = this.visitors.filter(({ doing }) => doing);
    const lane = this.seats.findIndex((_, i) => !readers.some((one) => one.lane === i));
    if (team.doing || lane < 0) return false;
    const { table } = this.seats[lane], [x, y] = OUTSIDE;
    if (this.load(table) + readers.length >= MOST_ON_TABLE) return false;
    const name = any(NAMES.filter((one) => !this.visitors.some((other) => other.name === one)));
    this.add({
      id: ++this.count, name, shirt: any(SHIRTS), radius: RADIUS, table, lane, x, y, turn: Math.PI / 2, rack: null, doing: 'toRack', way: [DOOR_SIDE], past: [], until: 0, waited: 0, side: 1, left: null,
      brings: null, wants: null, holds: null, took: null, gave: null, tries: 0, askAt: 0, isLeaving: false });
    return true;
  }

  /** Sends a reader who is at the door to a rack where no robot is or goes, if there is one. */
  chooseRack(visitor) {
    const { cell } = this.sim;
    const free = cell.parking.filter(({ name, x }) => !cell.isTable(name) && x > -4 && this.canClaim(visitor, name));  // not in the last row
    if (!free.length) return;
    visitor.rack = any(free).name;
    this.claim(visitor);
    const front = this.before(visitor.rack, AT_RACK.clear);
    visitor.way = [CORNER, [MIDDLE, -0.5], ...(front[1] > 0 ? [[MIDDLE, 0.5]] : []), front];
  }

  /** The point on the floor this far in front of the middle of a rack. */
  before(rack, off) {
    const { angle, position: [x, y] } = this.sim.cell.realSides.find(({ name }) => name === rack), turn = THREE.MathUtils.degToRad(angle);
    return [x - off * Math.cos(turn), y - off * Math.sin(turn)];
  }

  /** The way out for a reader, from wherever they are. */
  wayOut({ x, doing, way, past }) {
    if (doing === 'toRack') return [...[...past].reverse(), OUTSIDE];
    const door = way.findIndex(([a, b]) => a === DOOR_SIDE[0] && b === DOOR_SIDE[1]);
    return door < 0 ? [[x, DOOR_SIDE[1]], DOOR_SIDE, OUTSIDE] : [...way.slice(0, door + 1), OUTSIDE];
  }

  /** Whether the place in front of a rack is free for somebody, or theirs already. */
  canClaim({ id }, rack) {
    const { places, workers } = this.team, { cell } = this.sim;
    const used = [...[...places].filter(([, { visitor }]) => visitor !== id).map(([place]) => place), ...workers.flatMap(({ heading, wants }) => [heading, wants])];
    return places.get(rack)?.visitor === id || !used.some((place) => place && cell.areClose(place, rack));
  }

  /** Takes the place in front of their rack for a reader, so that no robot goes there. Returns whether it was free. */
  claim(visitor) {
    const { id, name, rack } = visitor;
    if (!this.canClaim(visitor, rack)) return false;
    this.team.places.set(rack, { isPerson: true, visitor: id, name });
    return true;
  }

  /** Whether a reader is so close to their rack that no robot can work there. */
  isAtRack({ rack, x, y }) {
    if (rack === null) return false;
    const [a, b] = this.before(rack, 0);
    return Math.hypot(a - x, b - y) < AT_RACK.clear - 0.1;
  }

  release({ id }) { for (const [place, { visitor }] of this.team.places) if (visitor === id) this.team.places.delete(place); }

  /** What a reader does where their way ends. */
  act(visitor) {
    const { team, sim } = this, { rack, table, lane } = visitor;
    if (visitor.doing === 'toRack') {
      if (rack === null) return this.chooseRack(visitor);
      const stand = this.before(rack, AT_RACK.stand);
      if (Math.hypot(stand[0] - visitor.x, stand[1] - visitor.y) > 0.05) {
        if (!this.claim(visitor)) return;
        visitor.way = [stand];
        visitor.until = 0;
        return;
      }
      visitor.turn = sim.cell.parking.find(({ name }) => name === rack).turn;
      visitor.until ||= sim.time + TAKING;
      if (sim.time < visitor.until) return;
      const isHere = (id) => team.rackOf(id) === rack && sim.isIn(team.slotWith(id), id), id = team.doing ? null : this.pick(isHere);
      if (id === null) return this.leave(visitor);
      team.forget(id);
      team.bookOf(id).isOut = true;
      this.lent.set(id, visitor.name);
      const { x, y } = this.seats[lane];
      Object.assign(visitor, { holds: id, doing: 'toSeat', until: 0, way: [...visitor.past.slice(0, -1).reverse(), [x, DOOR_SIDE[1]], [x, y]] });
      return;
    }
    if (visitor.doing === 'toSeat') Object.assign(visitor, { doing: 'reading', turn: this.seats[lane].turn, until: sim.time + READING[0] + Math.random() * (READING[1] - READING[0]) });
    const { holds: id } = visitor;
    if (sim.time < visitor.until || !this.putDown(id, table)) return;
    this.read += 1;
    Object.assign(visitor, { holds: null, left: id });
    this.leave(visitor);
  }

  /** Lets a reader go on for some `seconds`: straight on, or around a robot. They wait if there is no way around. */
  walkOn(visitor, seconds) {
    const { sim } = this, [x, y] = visitor.way[0], left = Math.hypot(x - visitor.x, y - visitor.y), ahead = Math.atan2(y - visitor.y, x - visitor.x);
    const step = Math.min(left, SPEED * seconds), isStuck = visitor.waited > STUCK;
    /** Whether they can go in a direction: not closer to something than they should be, if they get closer. */
    const isFree = (turn) => {
      const a = visitor.x + step * Math.cos(turn), b = visitor.y + step * Math.sin(turn);
      const nears = (c, d, room) => Math.hypot(a - c, b - d) < Math.min(room, Math.hypot(visitor.x - c, visitor.y - d));
      if (sim.floor.robots.some(({ pose: [c, d] }) => nears(c, d, KEEP.robot))) return false;
      return isStuck || (!this.visitors.some((other) => other !== visitor && nears(other.x, other.y, KEEP.person))
        && !this.solids.some((solid) => gapTo(solid, a, b) < Math.min(KEEP.solid, gapTo(solid, visitor.x, visitor.y))));
    };
    const off = SIDESTEPS.map((turn) => turn * visitor.side).find((turn) => isFree(ahead + turn));  // they keep to the side on which they began
    if (off) visitor.side = Math.sign(off);
    visitor.waited = off ? visitor.waited + seconds / 2 : off === 0 ? 0 : visitor.waited + seconds;
    if (off === undefined) return;
    visitor.turn = ahead + off;
    sim.floor.walk(visitor, visitor.x + step * Math.cos(visitor.turn), visitor.y + step * Math.sin(visitor.turn));
    if (Math.hypot(x - visitor.x, y - visitor.y) > 0.01) return;
    visitor.past.push(visitor.way.shift());
    if ((visitor.doing !== 'toRack' || visitor.isLeaving) && !this.isAtRack(visitor)) this.release(visitor);
  }

  // --- at the table -----------------------------------------------------------------

  /** Whether somebody can reach onto a table. Not while a robot works there: it relies on what it has seen. On arrival it looks again. */
  isCalm(table) {
    return this.team.workers.every((worker) => worker.steady !== table || (!this.team.doing && !worker.errand && worker.isHome()));
  }

  /** What the robots at a table have seen there does not hold any more. */
  disturb(table) { for (const worker of this.team.workers) if (worker.steady === table) worker.isFresh = false; }

  /** Puts a book that somebody holds on the table, for the robots to put away. Returns whether that was possible. */
  putDown(id, table) {
    const { team, sim } = this;
    if (!this.isCalm(table) || !sim.layDown(team.bookOf(id), table)) return false;
    this.disturb(table);
    this.lent.delete(id);
    team.tabled.set(id, { table, seen: null });
    this.toShelve.set(id, 0);
    return true;
  }

  /** Puts the book that somebody brings on the table. */
  handIn(visitor) {
    const { brings: id, table } = visitor;
    if (!this.putDown(id, table)) return;
    this.returned += 1;
    Object.assign(visitor, { brings: null, holds: null, gave: id });
  }

  /** Takes the book that somebody waits for, if it is there, or asks the robots for it. */
  fetch(visitor) {
    const { team, sim } = this, { wants: id, table } = visitor, book = team.bookOf(id), now = sim.time;
    if (team.errandOf(id)) {
      visitor.askAt = now + RETRY;
      return;
    }
    if (team.tabled.get(id)?.table === table) {
      if (!this.isCalm(table) || !book.atRest || sim.isHeld(book)) return;
      this.disturb(table);
      team.forget(id);
      book.isOut = true;
      this.lent.set(id, visitor.name);
      this.borrowed += 1;
      this.leave(visitor);
      visitor.holds = visitor.took = id;
      return;
    }
    if (now < visitor.askAt || !this.canAsk) return;
    if (visitor.tries >= TRIES) {
      if (team.tabled.has(id)) this.toShelve.set(id, 0);
      this.leave(visitor);
      return;
    }
    visitor.tries += 1;
    visitor.askAt = now + RETRY;
    team.sendFirst(id, table, (other) => this.toShelve.has(other) && now - (this.since.get(other) ?? now) < LONG);  // people do not wait for what only has to be put away
  }

  /** Has the robots put away what was handed in. Those on top come first, or the robots would have to set them aside. */
  tidy() {
    const { team, sim } = this, now = sim.time;
    for (const id of this.since.keys()) if (!this.toShelve.has(id)) this.since.delete(id);
    for (const [id, at] of this.toShelve) {
      if (!this.since.has(id)) this.since.set(id, now);
      if (team.slotWith(id) !== undefined || team.bookOf(id).isOut) this.toShelve.delete(id);
      else if (team.errandOf(id)) this.toShelve.set(id, now + RETRY);
      else if (now >= at && this.canAsk) {
        this.toShelve.set(id, now + RETRY);
        team.sendFirst(id, 'racks', (other) => this.toShelve.has(other) && team.tabled.get(other)?.table === team.tabled.get(id)?.table);
      }
    }
  }

  /** Whether a robot has its gripper free. Otherwise somebody has to empty one first. */
  get canAsk() { return this.team.workers.some(({ machine, errand }) => !machine.held || errand); }

  /** Lets `seconds` go by. Only the browser that runs the room does this. */
  step(seconds) {
    const { sim, team } = this;
    for (const visitor of [...this.visitors]) {
      const goal = visitor.doing ? visitor : this.onLane(visitor, visitor.isLeaving ? DOOR : 0);
      const dx = goal.x - visitor.x, dy = goal.y - visitor.y, left = Math.hypot(dx, dy);
      if (visitor.way?.length) this.walkOn(visitor, seconds);
      else if (left > 0.01) {
        const way = Math.min(1, (SPEED * seconds) / left);
        visitor.turn = Math.atan2(dy, dx);
        sim.floor.walk(visitor, visitor.x + dx * way, visitor.y + dy * way);
      } else if (visitor.isLeaving) {
        this.remove(visitor);
        if (visitor.holds !== null) team.bookOf(visitor.holds).moveTo(AWAY);
        continue;
      } else if (visitor.doing) this.act(visitor);
      else if (visitor.brings !== null) this.handIn(visitor);
      else if (visitor.wants !== null) this.fetch(visitor);
      else this.leave(visitor);
      pose(visitor);
      if (visitor.holds !== null) {
        const { x, y, turn } = visitor, z = isSitting(visitor) ? SITTING.height : HAND.height;
        team.bookOf(visitor.holds).moveTo({ x: x + HAND.ahead * Math.cos(turn), y: y + HAND.ahead * Math.sin(turn), z, turn: turn + Math.PI / 2 });
      }
    }
    this.tidy();
    if (!this.isOpen || sim.time < this.nextAt || !this.canAsk) return;
    const open = this.toShelve.size + this.visitors.reduce((sum, { brings, wants }) => sum + (brings !== null) + (wants !== null), 0);
    if (this.visitors.length >= LEAST && open >= team.workers.length + SPARE) return;
    this.nextAt = sim.time + PAUSE;
    this.invite();
  }

  // --- for the page and for a restart -------------------------------------------------

  /** The people, without their models. */
  get people() { return this.visitors.map(({ object, label, walked, x, y, turn, ...rest }) => ({ ...rest, x: round(x), y: round(y), turn: round(turn) })); }

  get info() { return { isOpen: this.isOpen, lent: [...this.lent], borrowed: this.borrowed, returned: this.returned, read: this.read }; }

  save() { return { ...this.info, people: this.people, toShelve: [...this.toShelve.keys()] }; }

  restore({ isOpen, lent, borrowed, returned, read = 0, people, toShelve }) {
    Object.assign(this, { isOpen, lent: new Map(lent), borrowed, returned, read, toShelve: new Map(toShelve.map((id) => [id, 0])) });
    for (const id of this.lent.keys()) this.team.bookOf(id).isOut = true;
    for (const visitor of people) this.add({ ...visitor, askAt: 0, ...(visitor.doing && { until: visitor.doing === 'reading' ? READING[0] : 0 }) });  // the time begins anew
    for (const visitor of this.visitors) if (visitor.rack && (visitor.doing === 'toRack' || this.isAtRack(visitor))) this.claim(visitor);
    this.count = Math.max(0, ...people.map(({ id }) => id));
  }

  /** Shows the people that are in another browser's room. */
  showPeople(people) {
    for (const visitor of [...this.visitors]) if (!people.some(({ id }) => id === visitor.id)) this.remove(visitor);
    for (const now of people) {
      const { x, y, ...rest } = now, visitor = this.visitors.find(({ id }) => id === now.id);
      if (!visitor) {
        this.add({ ...now });
        continue;
      }
      Object.assign(visitor, rest);
      this.sim.floor.walk(visitor, x, y);
      pose(visitor);
    }
  }

  showInfo({ isOpen, lent, borrowed, returned, read }) {
    Object.assign(this, { isOpen, lent: new Map(lent), borrowed, returned, read });
    for (const book of this.sim.books) book.isOut = this.lent.has(book.id);
  }

  /** What somebody borrows and returns, a line for each. */
  deedsOf({ brings, wants, took = null, gave = null, doing, holds, left, isLeaving }) {
    const line = (words, id) => (id === null ? null : `${words} ${this.team.bookOf(id).title}`);
    if (doing) return [isLeaving ? line('takes home', holds) ?? line('has read', left) : doing === 'toRack' ? 'looks for a book to read' : line(doing === 'reading' ? 'reads' : 'is going to read', holds)].filter(Boolean);
    return [line('returns', brings), line('returned', gave), line('borrows', wants), line('borrowed', took)].filter(Boolean);
  }

  /** What somebody is doing, in words. */
  describe(visitor) {
    return `${visitor.name}, ${visitor.isLeaving ? 'leaving' : visitor.doing === 'toRack' ? (visitor.rack ? `${visitor.rack} rack` : 'at the door') : visitor.table}: ${this.deedsOf(visitor).join(', ') || 'no book'}.`;
  }

  /** Writes over everybody's head who they are, and what they borrow and return. For those who look at the page: the robots' cameras do not see it. */
  showLabels() {
    for (const visitor of this.visitors) {
      const lines = [visitor.name, this.deedsOf(visitor).join(', ') || 'no book'], text = lines.join();
      visitor.label ??= makeLabel(visitor);
      const { material: { map }, userData } = visitor.label;
      if (userData.text === text) continue;
      userData.text = text;
      writeLabel(map.image, lines);
      map.needsUpdate = true;
    }
  }
}

/** How far a point on the floor is from a solid. */
function gapTo({ x, y, turn, half }, a, b) {
  const c = Math.cos(turn), s = Math.sin(turn), dx = a - x, dy = b - y;
  return Math.hypot(Math.max(0, Math.abs(c * dx + s * dy) - half[0]), Math.max(0, Math.abs(c * dy - s * dx) - half[1]));
}

const isSitting = ({ doing, isLeaving }) => doing === 'reading' && !isLeaving;

/** Lets somebody sit who reads. */
function pose(visitor) {
  const { object, turn } = visitor;
  object.rotation.z = turn;
  object.position.z = isSitting(visitor) ? -SITTING.down : 0;
  if (isSitting(visitor)) for (const leg of object.userData.legs) leg.rotation.y = -Math.PI / 2;
}

/** An empty label over the head of a visitor. It is as large from everywhere. */
function makeLabel({ object, lane }) {
  const image = Object.assign(document.createElement('canvas'), { width: LABEL.width, height: LABEL.height });
  const map = Object.assign(new THREE.CanvasTexture(image), { colorSpace: THREE.SRGBColorSpace });
  const label = new THREE.Sprite(new THREE.SpriteMaterial({ map, sizeAttenuation: false, depthTest: false, fog: false }));
  label.scale.set(LABEL.size * LABEL.width / LABEL.height, LABEL.size, 1);
  label.center.set(0.5, -LABEL.raised * lane);
  label.position.z = LABEL.above;
  label.renderOrder = 1;
  label.layers.set(DRAWN);
  object.add(label);
  return label;
}

/** Writes a name and, below it, what its owner does. */
function writeLabel(canvas, [name, deeds]) {
  const context = canvas.getContext('2d'), { width, height } = canvas, fonts = ['600 38px "Segoe UI", system-ui, sans-serif', '36px "Segoe UI", system-ui, sans-serif'];
  const wide = Math.min(width, 36 + Math.max(...[name, deeds].map((text, i) => {
    context.font = fonts[i];
    return context.measureText(text).width;
  })));
  context.clearRect(0, 0, width, height);
  context.fillStyle = 'rgba(15, 20, 32, 0.85)';
  context.beginPath();
  context.roundRect((width - wide) / 2, 0, wide, height, 16);
  context.fill();
  context.textAlign = 'center';
  context.fillStyle = '#fff';
  [name, deeds].forEach((text, i) => {
    context.font = fonts[i];
    context.fillText(text, width / 2, i ? 104 : 48, width - 32);  // squeezed if it is too long
  });
}
