// The people who use the library: they walk up to the far side of a table, hand in books and ask for others. What they bring and want becomes
// errands for the robots, see team.js. As soon as the robots have too little to do, somebody else comes in.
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
const TRIES = 2;         // how often they try to bring a book before the person leaves without it

const LABEL = { width: 512, height: 128, size: 0.05, above: 1.8, raised: 1.4 };  // pixels, share of the view, m above the floor, and labels by which that on the second lane is higher, so that it does not cover its neighbour's

const round = (v) => Math.round(v * 1000) / 1000;
const any = (list) => list[Math.floor(Math.random() * list.length)];

export class Library {
  constructor(sim, team) {
    Object.assign(this, { sim, team, visitors: [], count: 0 });
    sim.floor.visitors = this.visitors;
    this.reset();
  }

  /** Nobody is there, and no book is lent. */
  reset() {
    this.isOpen = false;
    for (const visitor of [...this.visitors]) this.remove(visitor);
    this.lent = new Map();      // book id -> the name of who has it, from when they take it until they put it on a table
    this.toShelve = new Map();  // book id on a table that has to go to the racks -> when to ask the robots for that, in the time of the simulation
    this.borrowed = this.returned = 0;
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
  }

  remove(visitor) {
    this.visitors.splice(this.visitors.indexOf(visitor), 1);  // the scanners look at this same list
    this.sim.floor.group.remove(visitor.object);
    visitor.label?.material.map.dispose();
    visitor.label?.material.dispose();
  }

  leave(visitor) { Object.assign(visitor, { brings: null, wants: null, isLeaving: true }); }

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
    const lanes = cell.tables.flatMap(({ name }) => LANES.map((_, lane) => ({ table: name, lane })))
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

  /** A book in the racks that nobody has asked for, or null. */
  pick() {
    const free = [...this.team.shelved.values()].filter((id) => !this.team.errandOf(id) && !this.visitors.some(({ wants }) => wants === id));
    return free.length ? any(free) : null;
  }

  // --- at the table -----------------------------------------------------------------

  /** Whether somebody can reach onto a table. Not while a robot works there: it relies on what it has seen. On arrival it looks again. */
  isCalm(table) {
    return this.team.workers.every((worker) => worker.steady !== table || (!this.team.doing && !worker.errand && worker.isHome()));
  }

  /** What the robots at a table have seen there does not hold any more. */
  disturb(table) { for (const worker of this.team.workers) if (worker.steady === table) worker.isFresh = false; }

  /** Puts the book that somebody brings on the table. */
  handIn(visitor) {
    const { team, sim } = this, { brings: id, table } = visitor;
    if (!this.isCalm(table) || !sim.layDown(team.bookOf(id), table)) return;
    this.disturb(table);
    this.lent.delete(id);
    this.returned += 1;
    Object.assign(visitor, { brings: null, holds: null, gave: id });
    team.tabled.set(id, { table, seen: null });
    this.toShelve.set(id, 0);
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
    team.sendFirst(id, table, (other) => this.toShelve.has(other));  // people do not wait for what only has to be put away
  }

  /** Has the robots put away what was handed in. Those on top come first, or the robots would have to set them aside. */
  tidy() {
    const { team, sim } = this, now = sim.time;
    for (const [id, at] of this.toShelve) {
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
      const goal = this.onLane(visitor, visitor.isLeaving ? DOOR : 0);
      const dx = goal.x - visitor.x, dy = goal.y - visitor.y, left = Math.hypot(dx, dy);
      if (left > 0.01) {
        const way = Math.min(1, (SPEED * seconds) / left);
        visitor.turn = Math.atan2(dy, dx);
        sim.floor.walk(visitor, visitor.x + dx * way, visitor.y + dy * way);
      } else if (visitor.isLeaving) {
        this.remove(visitor);
        if (visitor.holds !== null) team.bookOf(visitor.holds).moveTo(AWAY);
        continue;
      } else if (visitor.brings !== null) this.handIn(visitor);
      else if (visitor.wants !== null) this.fetch(visitor);
      else this.leave(visitor);
      if (visitor.holds !== null) {
        const { x, y, turn } = visitor;
        team.bookOf(visitor.holds).moveTo({ x: x + HAND.ahead * Math.cos(turn), y: y + HAND.ahead * Math.sin(turn), z: HAND.height, turn: turn + Math.PI / 2 });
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

  get info() { return { isOpen: this.isOpen, lent: [...this.lent], borrowed: this.borrowed, returned: this.returned }; }

  save() { return { ...this.info, people: this.people, toShelve: [...this.toShelve.keys()] }; }

  restore({ isOpen, lent, borrowed, returned, people, toShelve }) {
    Object.assign(this, { isOpen, lent: new Map(lent), borrowed, returned, toShelve: new Map(toShelve.map((id) => [id, 0])) });
    for (const id of this.lent.keys()) this.team.bookOf(id).isOut = true;
    for (const visitor of people) this.add({ ...visitor, askAt: 0 });  // the time begins anew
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
    }
  }

  showInfo({ isOpen, lent, borrowed, returned }) {
    Object.assign(this, { isOpen, lent: new Map(lent), borrowed, returned });
    for (const book of this.sim.books) book.isOut = this.lent.has(book.id);
  }

  /** What somebody borrows and returns, a line for each. */
  deedsOf({ brings, wants, took = null, gave = null }) {
    const line = (words, id) => (id === null ? null : `${words} ${this.team.bookOf(id).title}`);
    return [line('returns', brings), line('returned', gave), line('borrows', wants), line('borrowed', took)].filter(Boolean);
  }

  /** What somebody is doing, in words. */
  describe(visitor) {
    return `${visitor.name}, ${visitor.isLeaving ? 'leaving' : visitor.table}: ${this.deedsOf(visitor).join(', ') || 'no book'}.`;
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
