// The physics of the room and its books. Knows nothing about the page around it. The robots in it are in machine.js.
import * as THREE from 'three';
import RAPIER from 'rapier';
import { standRack } from './cell.js';
import { Floor } from './floor.js';
import { Machine, SEATED, STEP } from './machine.js';

// Where the books on the tables lie at the start, those lower in a pile first: pile (two on each table), how crooked, and which cover is up.
const ON_TABLE = [
  { pile: 0, tilt: 0.05, flat: 'front' },
  { pile: 0, tilt: -0.08, flat: 'back' },
  { pile: 0, tilt: 0.1, flat: 'front' },
  { pile: 1, tilt: -0.05, flat: 'front' },
  { pile: 1, tilt: 0.1, flat: 'front' },
  { pile: 2, tilt: -0.06, flat: 'back' },
  { pile: 2, tilt: 0.07, flat: 'front' },
  { pile: 3, tilt: 0.04, flat: 'front' },
];
const SUBJECTS = [
  'Atlas', 'Robotics', 'Botany', 'Poems', 'Cooking', 'Physics', 'History', 'Music', 'Gardens', 'Chess',
  'Oceans', 'Painting', 'Algebra', 'Birds', 'Bridges', 'Trains', 'Stars', 'Law', 'Rivers', 'Fables',
  'Optics', 'Maps', 'Ceramics', 'Logic', 'Weather', 'Insects', 'Sailing', 'Theatre', 'Geology', 'Bread',
];
export const COLORS = [
  ['red', 0xb23a48], ['blue', 0x2a6f97], ['green', 0x3c7a4e], ['purple', 0x7b4b94], ['orange', 0xc9762b], ['navy', 0x27364f],
  ['dark red', 0x8c2f39], ['teal', 0x4f7d7a], ['gold', 0xa98528], ['violet', 0x5a4a78], ['olive', 0x6b7f3a],
];

/** As many books as the racks can hold. The first of them start on the tables. */
const makeBooks = (count, { thicknesses }) => Array.from({ length: count }, (_, i) => {
  const volume = Math.floor(i / SUBJECTS.length);
  const [colorName, color] = COLORS[i % COLORS.length];
  return {
    id: i + 1, title: SUBJECTS[i % SUBJECTS.length] + ['', ' II', ' III', ' IV', ' V', ' VI', ' VII', ' VIII'][volume], colorName, color,
    thickness: thicknesses[i % thicknesses.length], start: ON_TABLE[i],
  };
});

const STOPPED = 0.01;             // m/s, below this a book counts as at rest
const EDGE = 0.09;                // m, kept between a book's centre and the table's edge
const PEEL = 5;  // books from which somebody peels the tag
const PARCEL = { half: [0.13, 0.1, 0.05], color: 0xb98a55 };  // m, lying on a table
const ROOMY = 0.27;      // m between such a place and the middle of the next book
const OVERLAP = 0.04;  // m that a crooked book lies on another one
const MIX = { swaps: 3, moves: 2 };  // what somebody does to the books in the racks

export async function createSimulation(robots, cell) {
  await RAPIER.init();
  return new Simulation(robots, cell);
}

class Book {
  constructor(info, body) {
    Object.assign(this, info, { body, name: `BOOK-${String(info.id).padStart(3, '0')}` });
    this.object = new THREE.Object3D();  // follows the physics body
  }

  /** Puts the book at x, y, z, standing or, if `flat` is 'front' or 'back', lying with that cover up. */
  moveTo({ x, y, z, turn, flat = null }) {
    this.body.setTranslation({ x, y, z: z + 0.0005 }, true);
    const roll = { front: -Math.PI / 2, back: Math.PI / 2 }[flat] ?? 0;
    this.body.setRotation(new THREE.Quaternion().setFromEuler(new THREE.Euler(roll, 0, turn, 'ZYX')), true);
    this.halt();
    this.sync();
  }

  /** Whether it is lent, see library.js. Then nothing in the room touches it. */
  get isOut() { return !this.body.isEnabled(); }

  set isOut(value) { this.body.setEnabled(!value); }

  /** Whether the tag on the spine is missing. */
  get isPeeled() { return Boolean(this.model?.bare.visible); }

  set isPeeled(value) { if (this.model) this.model.bare.visible = value; }

  halt() {
    this.body.setLinvel({ x: 0, y: 0, z: 0 }, true);
    this.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
  }

  sync() {
    this.object.position.copy(this.body.translation());
    this.object.quaternion.copy(this.body.rotation());
    this.object.updateMatrixWorld();
  }

  get turn() {
    const axis = new THREE.Vector3(1, 0, 0).applyQuaternion(this.object.quaternion);
    return Math.atan2(axis.y, axis.x);
  }

  /** The cover that is up, if the book lies flat. */
  get flat() {
    const up = new THREE.Vector3(0, 1, 0).applyQuaternion(this.object.quaternion).z;
    return up > 0.99 ? 'back' : up < -0.99 ? 'front' : null;
  }

  get stands() { return new THREE.Vector3(0, 0, 1).applyQuaternion(this.object.quaternion).z > 0.99; }

  get atRest() { return new THREE.Vector3().copy(this.body.linvel()).length() < STOPPED; }
}

class Simulation {
  constructor(robots, cell) {
    this.cell = cell;
    this.time = 0;                          // s since the page was opened
    this.floor = new Floor(robots, cell);   // what else is on the floor, and the scanners
    this.pendingTime = 0;

    this.world = new RAPIER.World({ x: 0, y: 0, z: -9.81 });
    // Stiffer than usual: a pile of five would sink 8 mm under its own weight, too low for the suction cup.
    this.world.integrationParameters.contact_natural_frequency = 120;
    this.world.timestep = STEP;
    this.world.lengthUnit = 0.2;
    this.solids = [];                       // { box, toLocal } of what the arm must not be pushed into by hand
    this.addSolid([40, 40, 0.2], [0, 0, -0.1]);
    const { x: [x0, x1], y: [y0, y1], top } = cell.table;
    for (const { x, y, turn } of cell.tables) {
      const frame = standRack(new THREE.Object3D(), { angle: turn * 180 / Math.PI, position: [x, y] });
      this.addSolid([x1 - x0, y1 - y0, top], [(x0 + x1) / 2, (y0 + y1) / 2, top / 2], frame);
    }
    for (const side of cell.realSides) {
      const frame = standRack(new THREE.Object3D(), side);
      for (const { size, centre } of cell.rackBoxes) this.addSolid(size, centre, frame);
    }

    for (const { x, y, half: [a, b] } of cell.wallPlaces) this.addSolid([2 * a, 2 * b, cell.walls.height], [x, y, cell.walls.height / 2]);

    const { length, height } = cell.book;
    this.books = makeBooks(cell.slots.length, cell.book).map((info) => {
      const body = this.world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setCcdEnabled(true));
      this.world.createCollider(
        RAPIER.ColliderDesc.cuboid(length / 2, info.thickness / 2, height / 2).setFriction(0.6).setMass(0.6), body);
      return new Book(info, body);
    });

    this.parcels = [];                      // { object, body } of things on the tables that are no books
    this.parcelGroup = new THREE.Group();
    this.machines = robots.map((robot, i) => new Machine(this, robot, i));
    this.reset();
  }

  addSolid(size, centre, frame = new THREE.Object3D()) {
    const half = size.map((v) => v / 2);
    const place = new THREE.Vector3(...centre).applyEuler(frame.rotation).add(frame.position);
    this.world.createCollider(
      RAPIER.ColliderDesc.cuboid(...half).setTranslation(...place).setRotation(frame.quaternion).setFriction(0.5));
    const box = new THREE.Box3(new THREE.Vector3(...half).negate(), new THREE.Vector3(...half));
    this.solids.push({ box, toLocal: new THREE.Matrix4().compose(place, frame.quaternion, new THREE.Vector3(1, 1, 1)).invert() });
  }

  reset() {
    this.removeParcels();
    for (const machine of this.machines) machine.reset();
    for (const book of this.books) book.isOut = false;
    for (const book of this.books) book.isPeeled = false;
    // Every place in the racks has a book but for as many, anywhere, as lie on the tables.
    const gaps = new Set();
    while (gaps.size < ON_TABLE.length) gaps.add(Math.floor(Math.random() * this.cell.slots.length));
    const filled = this.cell.realSlots.map((slot, i) => ({ slot, i })).filter(({ i }) => !gaps.has(i));
    const tops = this.cell.pileSpots.map(() => this.cell.table.top);
    this.inventory = new Map();  // slot index -> book id
    for (const book of this.books) {
      if (book.start) {
        const { pile, tilt, flat } = book.start;
        const spot = this.cell.pileSpots[pile];
        book.moveTo({ ...spot, z: tops[pile] + book.thickness / 2, turn: spot.turn + tilt, flat });
        tops[pile] += book.thickness;
      } else {
        const { slot, i } = filled.shift();
        book.moveTo(slot);
        this.inventory.set(i, book.id);
      }
    }
  }

  /** Whether another book lies on this one. */
  isCovered(book) {
    const { x, y, z } = book.object.position;
    if (this.parcels.some(({ object: { position } }) => position.z > z && Math.hypot(position.x - x, position.y - y) < 0.2)) return true;
    return book.flat !== null && this.books.some(({ object: { position } }) => (
      position.z > z + 0.02 && position.z < z + 0.15 && Math.hypot(position.x - x, position.y - y) < 0.12));
  }

  isHeld(book) { return this.machines.some((machine) => machine.held?.book === book); }

  isRiding(book) { return this.machines.some((machine) => machine.riding.has(book)); }

  /** The slot a book stands in, or -1. */
  slotOf(book) {
    return this.isHeld(book) ? -1 : this.cell.realSlots.findIndex((slot) => book.object.position.distanceTo(slot) < SEATED);
  }

  /**
   * Moves a book by hand to a place on a table, the closest one. It keeps standing or lying; a lying one goes on top of another
   * that it is moved over. Books in a gripper, on a robot's tray or with others on top, and moves into another book, are refused.
   */
  moveBook(book, { x, y, turn }) {
    if (book.isOut || this.isHeld(book) || this.isCovered(book) || this.isRiding(book)) return;
    const place = this.placeFor(book, { x, y, turn });
    if (place) book.moveTo(place);
  }

  /** Lays a book that somebody brings on the table `name`, on a pile if it can. Returns whether there was room. */
  layDown(book, name) {
    const isHere = ({ table }) => table === name, flat = Math.random() < 0.5 ? 'front' : 'back';
    for (const { x, y, turn } of [...this.cell.pileSpots.filter(isHere).sort(() => Math.random() - 0.5), ...this.cell.spots.filter(isHere)]) {
      const place = this.placeFor(book, { x, y, turn: turn + 0.2 * (Math.random() - 0.5) }, flat);
      if (!place) continue;
      book.isOut = false;
      book.moveTo(place);
      return true;
    }
    return false;
  }

  /** Where a book comes to stand, or to lie with the cover `flat` up, if somebody puts it down at x, y: on the closest table, maybe on a pile. Null if others are in the way. */
  placeFor(book, { x, y, turn }, flat = book.flat) {
    const { table, book: { height }, piles } = this.cell;
    const at = this.cell.tables.find(({ name }) => name === this.cell.tableAt({ x, y }));
    const c = Math.cos(at.turn), s = Math.sin(at.turn), dx = x - at.x, dy = y - at.y;  // into the table's frame
    const place = this.cell.fromTable(at, {
      x: THREE.MathUtils.clamp(c * dx + s * dy, table.x[0] + EDGE, table.x[1] - EDGE),
      y: THREE.MathUtils.clamp(c * dy - s * dx, table.y[0] + EDGE, table.y[1] - EDGE),
      z: table.top + (flat ? book.thickness : height) / 2, turn: turn - at.turn, flat,
    });
    if (this.parcels.some(({ object: { position } }) => Math.hypot(position.x - place.x, position.y - place.y) < 0.28)) return null;
    const inTheWay = (spot) => this.books.filter((other) => {
      const { position } = other.object;
      return other !== book && !other.isOut && position.z > table.top && position.z < table.top + 0.3
        && footprintsOverlap(this.cell.book, { ...spot, thickness: book.thickness },
          { x: position.x, y: position.y, turn: other.turn, flat: other.flat, thickness: other.thickness });
    });
    const below = inTheWay(place);
    if (!below.length) return place;
    const top = below.reduce((a, b) => (b.object.position.z > a.object.position.z ? b : a));
    const z = top.object.position.z + top.thickness / 2;
    const near = Math.hypot(top.object.position.x - place.x, top.object.position.y - place.y) < 0.08;
    if (!flat || below.some((other) => !other.flat) || !near || z + book.thickness > table.top + piles.height + 0.002) return null;
    return { x: top.object.position.x, y: top.object.position.y, z: z + book.thickness / 2, turn, flat };
  }

  /** Whether book `id` really stands in slot `index`. */
  isIn(index, id) {
    return this.books[id - 1].object.position.distanceTo(this.cell.realSlots[index]) < SEATED;
  }

  /** Has somebody peel the tags off the spines of some books in the racks. Returns those books. */
  peel() {
    const left = this.books.filter((book) => !book.isPeeled && this.slotOf(book) >= 0), peeled = [];
    while (peeled.length < PEEL && left.length) peeled.push(...left.splice(Math.floor(Math.random() * left.length), 1));
    for (const book of peeled) book.isPeeled = true;
    return peeled;
  }

  /** Has somebody swap some books in the racks and put others into free places. Returns how many were moved. */
  mixUp() {
    const filled = [], free = [];
    this.cell.realSlots.forEach((slot, i) => {
      const book = this.books.find(({ id }) => this.isIn(i, id));
      if (book) filled.push({ slot, book }); else free.push(slot);
    });
    const pick = (list) => list.splice(Math.floor(Math.random() * list.length), 1)[0];
    let moved = 0;
    for (let i = 0; i < MIX.swaps && filled.length > 1; i++, moved += 2) {
      const a = pick(filled), b = pick(filled);
      a.book.moveTo(b.slot);
      b.book.moveTo(a.slot);
    }
    for (let i = 0; i < MIX.moves && filled.length && free.length; i++, moved++) pick(filled).book.moveTo(pick(free));
    return moved;
  }

  // --- trouble --------------------------------------------------------------------
  // What a robot cannot know by the tags, see solver.js.

  /** The books that lie on the table `name` with nothing on them, and how many are below each: [{ book, below }]. */
  pileTops(name) {
    const lying = this.books.filter((book) => !book.isOut && book.flat && !this.isHeld(book) && !this.isRiding(book)
      && book.object.position.z > this.cell.table.top && book.object.position.z < this.cell.table.top + 0.3 && this.cell.tableAt(book.object.position) === name);
    return lying.filter((book) => !this.isCovered(book)).map((book) => {
      const { x, y, z } = book.object.position;
      const under = lying.filter(({ object: { position } }) => position.z < z - 0.02 && Math.hypot(position.x - x, position.y - y) < 0.12);
      return { book, under };
    });
  }

  /** The first table, but not one for reading, where such trouble can be made. */
  tableFor(what) {
    const least = what === 'parcel' ? 0 : 1;
    return this.cell.tables.map(({ name }) => name).find((name) => !this.cell.isForReading(name) && this.pileTops(name).some(({ under }) => under.length >= least));
  }

  addParcel([x, y, z, ...turn]) {
    const [a, b, c] = PARCEL.half, object = new THREE.Group();
    object.add(new THREE.Mesh(new THREE.BoxGeometry(2 * a, 2 * b, 2 * c), new THREE.MeshStandardMaterial({ color: PARCEL.color, roughness: 0.9 })),
      new THREE.Mesh(new THREE.BoxGeometry(2 * a + 0.001, 0.04, 2 * c + 0.001), new THREE.MeshStandardMaterial({ color: 0xe3d3ae, roughness: 0.5 })));
    object.position.set(x, y, z);
    object.quaternion.set(...turn);
    const body = this.world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(x, y, z).setRotation(object.quaternion));
    this.world.createCollider(RAPIER.ColliderDesc.cuboid(a, b, c).setFriction(0.7).setMass(0.5), body);
    this.parcels.push({ object, body });
    this.parcelGroup.add(object);
  }

  removeParcels(isGone = () => true) {
    for (const parcel of this.parcels.filter(isGone)) {
      this.parcelGroup.remove(parcel.object);
      this.world.removeRigidBody(parcel.body);
    }
    this.parcels = this.parcels.filter((parcel) => parcel.object.parent);
  }

  /** Has somebody put a parcel on a pile on the table `name`. Returns the book it covers. */
  leaveParcel(name) {
    const { book } = this.pileTops(name).sort((a, b) => a.under.length - b.under.length)[0] ?? {};
    if (!book) return null;
    const { x, y, z } = book.object.position, turn = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), book.turn + Math.PI / 2 + 0.15);
    this.addParcel([x, y, z + book.thickness / 2 + PARCEL.half[2] + 0.001, ...turn]);
    return book;
  }

  /** Has somebody take the top book of a pile on the table `name`, and drop it with one edge on the rest. Returns that book, or null if there is no room. */
  layCrooked(name) {
    // Better where there is still room to stand the lower one up: otherwise the robot needs a person.
    return this.leanBook(name, true) ?? this.leanBook(name, false);
  }

  leanBook(name, isRoomy) {
    const { table, book: { length, height } } = this.cell, at = this.cell.tables.find((one) => one.name === name);
    const c = Math.cos(at.turn), s = Math.sin(at.turn), parking = this.cell.parking.find((one) => one.name === name);
    const farOff = (spot) => Math.abs(Math.hypot(spot.x - parking.x, spot.y - parking.y) - this.cell.piles.radius);
    for (const { book, under } of this.pileTops(name).filter((top) => top.under.length).sort((a, b) => a.under.length - b.under.length || b.under[0].thickness - a.under[0].thickness)) {
      const low = under.reduce((a, b) => (b.object.position.z > a.object.position.z ? b : a)), { x, y, z } = low.object.position;
      const rise = z + low.thickness / 2 - table.top, foot = new THREE.Vector3(0, 0, -1).applyQuaternion(low.object.quaternion);
      // Beside it or at its foot. At the head it would hide the tag. First where the arm gets to best.
      const ways = [[low.turn, length], [low.turn + Math.PI, length], [Math.atan2(foot.y, foot.x), height]].map(([turn, size]) => {
        const tilt = Math.asin(Math.min(rise / (size - OVERLAP), 0.9)), off = size / 2 - OVERLAP + size / 2 * Math.cos(tilt);
        return { turn, tilt, spot: { x: x + off * Math.cos(turn), y: y + off * Math.sin(turn) } };
      }).sort((a, b) => farOff(a.spot) - farOff(b.spot));
      for (const { turn, tilt, spot } of ways) {
        const dx = spot.x - at.x, dy = spot.y - at.y, u = c * dx + s * dy, v = c * dy - s * dx;
        if (u < table.x[0] + 0.08 || u > table.x[1] - 0.08 || v < table.y[0] + EDGE || v > table.y[1] - EDGE) continue;
        const isFree = this.books.every((other) => other === book || under.includes(other) || other.isOut
          || Math.abs(other.object.position.z - table.top) > 0.3 || Math.hypot(other.object.position.x - spot.x, other.object.position.y - spot.y) > height);
        if (!isFree) continue;
        const spots = [spot, ...this.books.filter((other) => other !== book && !other.isOut && Math.abs(other.object.position.z - table.top) < 0.3).map((other) => other.object.position)];
        if (isRoomy && !this.cell.spots.some((free) => free.table === name && spots.every((one) => Math.hypot(one.x - free.x, one.y - free.y) > ROOMY))) continue;
        // Lying as before, but with the end over the other book higher.
        const lie = new THREE.Quaternion().setFromEuler(new THREE.Euler(book.flat === 'front' ? -Math.PI / 2 : Math.PI / 2, 0, low.turn, 'ZYX'));
        const lean = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(-Math.sin(turn), Math.cos(turn), 0), tilt);
        book.body.setTranslation({ x: spot.x, y: spot.y, z: table.top + rise / 2 + book.thickness / 2 / Math.cos(tilt) + 0.008 }, true);
        book.body.setRotation(lean.multiply(lie), true);
        book.halt();
        book.sync();
        return book;
      }
    }
    return null;
  }

  /** Swaps one of the books `ids` in a rack with another one there. Returns both, or null. */
  swapPair(ids) {
    const places = ids.map((id) => ({ book: this.books[id - 1], slot: this.slotOf(this.books[id - 1]) })).filter(({ slot }) => slot >= 0).sort(() => Math.random() - 0.5);
    for (const a of places) {
      const b = places.find((other) => other !== a && this.cell.slots[other.slot].rack === this.cell.slots[a.slot].rack);
      if (!b) continue;
      a.book.moveTo(this.cell.realSlots[b.slot]);
      b.book.moveTo(this.cell.realSlots[a.slot]);
      return [a.book, b.book];
    }
    return null;
  }

  /** Somebody does what a robot asked for, see HELP in server/solver.py. Returns what they did, in words, or '' if there was nothing to do. */
  lendHand(help, name, book) {
    const isHere = ({ object }) => this.cell.tableAt(object.position) === name;
    if (help === 'clear_floor' && this.floor.things.length) {
      this.floor.clear();
      return 'cleared the floor';
    }
    if (help === 'take_away' && this.parcels.some(isHere)) {
      this.removeParcels(isHere);
      return 'took it away';
    }
    if (help === 'lay_flat') {
      const { z } = book.object.position, { top } = this.cell.table;
      const isLoose = !book.isOut && !this.isHeld(book) && !this.isRiding(book) && !this.isCovered(book) && isHere(book) && z > top && z < top + 0.3;
      if (isLoose && this.layDown(book, name)) return 'laid it down in another place';
    }
    return '';
  }

  // --- stepping -------------------------------------------------------------------

  step() {
    this.floor.step(STEP);
    this.time += STEP;
    for (const machine of this.machines) machine.step();
    this.world.step();
    for (const { object, body } of this.parcels) {
      object.position.copy(body.translation());
      object.quaternion.copy(body.rotation());
    }
    for (const book of this.books) if (!book.body.isSleeping() || this.isRiding(book)) book.sync();
  }

  /** Advances by `seconds` of real time in fixed steps. */
  update(seconds) {
    this.pendingTime += seconds;
    while (this.pendingTime >= STEP) {
      this.pendingTime -= STEP;
      this.step();
    }
  }
}

/** Whether two books would overlap as seen from above, by the separating axis test. */
function footprintsOverlap({ length, height }, a, b) {
  const sides = ({ turn }) => [new THREE.Vector2(Math.cos(turn), Math.sin(turn)), new THREE.Vector2(-Math.sin(turn), Math.cos(turn))];
  const axes = [sides(a), sides(b)];
  const gap = new THREE.Vector2(b.x - a.x, b.y - a.y);
  const reach = (axis, { flat, thickness }, [x, y]) => (length * Math.abs(axis.dot(x)) + (flat ? height : thickness) * Math.abs(axis.dot(y))) / 2;
  return axes.flat().every((axis) => Math.abs(axis.dot(gap)) < reach(axis, a, axes[0]) + reach(axis, b, axes[1]));
}
