// Physics, gripper and trajectory playback. Knows nothing about the page around it.
import * as THREE from 'three';
import RAPIER from 'rapier';
import { standRack } from './cell.js';
import { Floor } from './floor.js';

// Where the books on the table lie at the start, those lower in a pile first: pile, how crooked, and which cover is up.
const ON_TABLE = [
  { pile: 0, tilt: 0.05, flat: 'front' },
  { pile: 0, tilt: -0.08, flat: 'back' },
  { pile: 0, tilt: 0.1, flat: 'front' },
  { pile: 1, tilt: -0.05, flat: 'front' },
  { pile: 1, tilt: 0.1, flat: 'front' },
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

/** As many books as the racks can hold. The first of them start on the table. */
const makeBooks = (count, { thicknesses }) => Array.from({ length: count }, (_, i) => {
  const volume = Math.floor(i / SUBJECTS.length);
  const [colorName, color] = COLORS[i % COLORS.length];
  return {
    id: i + 1, title: SUBJECTS[i % SUBJECTS.length] + ['', ' II', ' III', ' IV'][volume], colorName, color,
    thickness: thicknesses[i % thicknesses.length], start: ON_TABLE[i],
  };
});

const STEP = 1 / 120;
const GRIP_SPEED = 0.6;           // rad/s
const STAGE_PAUSE = 0.15;         // s, after each stage
const SETTLE_TIMEOUT = 2;         // s, for the books to come to rest at the end
const STOPPED = 0.01;             // m/s, below this a book counts as at rest
const SEATED = 0.015;             // m, a book this close to a slot's centre stands in it
const CUP_GIVE = 0.008;           // m, how far off the cup may be and still seal: it is soft
const EDGE = 0.09;                // m, kept between a book's centre and the table's edge
// How badly the base drives: what the wheels really do compared with what they count.
const SLIP = { ahead: 0.02, turn: 0.025, drift: 0.02 };  // share of the way, share of the turn, rad per m
const MIX = { swaps: 3, moves: 2 };  // what somebody does to the books in the racks
const PUT_DOWN = { shift: 0.03, turn: 0.05 };            // m and rad that the robot starts off its parking place
const off = (most) => (2 * Math.random() - 1) * most;
const BRAKE = 0.5;                // s from full speed to standing still
const WATCH = { every: 0.1, ahead: 2, step: 0.15 };  // s between looks at what the scanner sees, and how far ahead
const GIVE_UP = 1.5;              // s of standing still before the robot looks for another way
const FINGERS = /driver|spring_link|follower/;

export async function createSimulation(robot, cell) {
  await RAPIER.init();
  return new Simulation(robot, cell);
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

  get atRest() { return new THREE.Vector3().copy(this.body.linvel()).length() < STOPPED; }
}

class Simulation {
  constructor(robot, cell) {
    this.robot = robot;
    this.cell = cell;
    this.gripperClosed = false;
    this.belief = [0, 0, 0];                // where the robot thinks its base is. robot.pose is where it really is
    this.slip = null;                       // how the current drive goes wrong
    this.held = null;                       // { book, pose relative to the gripper } while holding one
    this.floor = new Floor(robot, cell);    // what else is on the floor, and the scanner
    this.isBlocked = () => false;           // whether something stands where the base is about to go, set by the page
    this.riding = new Map();                // book on the tray -> its pose relative to the base
    this.run = null;
    this.onStage = () => {};
    this.pendingTime = 0;

    this.world = new RAPIER.World({ x: 0, y: 0, z: -9.81 });
    // Stiffer than usual: a pile of five would sink 8 mm under its own weight, too low for the suction cup.
    this.world.integrationParameters.contact_natural_frequency = 120;
    this.world.timestep = STEP;
    this.world.lengthUnit = 0.2;
    this.solids = [];                       // { box, toLocal } of what the arm must not be pushed into by hand
    this.addSolid([40, 40, 0.2], [0, 0, -0.1]);
    const { x: [x0, x1], y: [y0, y1], top } = cell.table;
    this.addSolid([x1 - x0, y1 - y0, top], [(x0 + x1) / 2, (y0 + y1) / 2, top / 2]);
    for (const side of cell.realSides) {
      const frame = standRack(new THREE.Object3D(), side);
      for (const { size, centre } of cell.rackBoxes) this.addSolid(size, centre, frame);
    }

    const { length, height } = cell.book;
    this.books = makeBooks(cell.slots.length, cell.book).map((info) => {
      const body = this.world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setCcdEnabled(true));
      this.world.createCollider(
        RAPIER.ColliderDesc.cuboid(length / 2, info.thickness / 2, height / 2).setFriction(0.6).setMass(0.6), body);
      return new Book(info, body);
    });

    // The fingers are left out: a book they touch is carried rigidly, see moveFingers.
    this.linkBodies = Object.entries(robot.hulls).filter(([name]) => name !== 'base' && !FINGERS.test(name)).map(([name, hull]) => {
      const body = this.world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased());
      const shape = RAPIER.ColliderDesc.convexHull(new Float32Array(hull.flatMap((p) => p.toArray())));
      this.world.createCollider(shape, body);
      return { link: robot.links[name], body };
    });
    const { length: long, width, top: high } = cell.base;
    const chassis = this.world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased());
    this.world.createCollider(RAPIER.ColliderDesc.cuboid(long / 2, width / 2, high / 2 - 0.005).setTranslation(0, 0, high / 2 + 0.005), chassis);
    for (const { size, centre } of cell.trayBoxes) {
      this.world.createCollider(RAPIER.ColliderDesc.cuboid(...size.map((v) => v / 2)).setTranslation(...centre), chassis);
    }
    this.linkBodies.push({ link: robot.base, body: chassis });
    this.chassis = [{ size: [long, width, high], centre: [0, 0, high / 2] }, ...cell.trayBoxes].map(({ size, centre }) => (
      new THREE.Box3().setFromCenterAndSize(new THREE.Vector3(...centre), new THREE.Vector3(...size))));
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
    this.stop();
    this.release();
    for (const book of [...this.riding.keys()]) this.unload(book);
    this.gripperClosed = false;
    this.belief = [0, 0, 0];
    this.robot.setBase([off(PUT_DOWN.shift), off(PUT_DOWN.shift), off(PUT_DOWN.turn)]);
    this.robot.setAngles(this.cell.robot.home);
    this.robot.setGrip(this.cell.gripper.open);
    this.moveLinks(true);
    this.sucking = false;
    // Every place in the racks has a book but for as many, anywhere, as lie on the table.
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
    return book.flat !== null && this.books.some(({ object: { position } }) => (
      position.z > z + 0.02 && position.z < z + 0.15 && Math.hypot(position.x - x, position.y - y) < 0.12));
  }

  isHeld(book) { return this.held?.book === book; }

  /** The slot a book stands in, or -1. */
  slotOf(book) {
    return this.isHeld(book) ? -1 : this.cell.realSlots.findIndex((slot) => book.object.position.distanceTo(slot) < SEATED);
  }

  /**
   * Moves a book by hand on the table. It keeps standing or lying; a lying one goes on top of another
   * that it is moved over. Books on the robot's tray or with others on top, and moves into another book, are refused.
   */
  moveBook(book, { x, y, turn }) {
    if (this.isCovered(book) || this.riding.has(book)) return;
    const { table, book: { height }, piles } = this.cell;
    const { flat } = book;
    const place = {
      x: THREE.MathUtils.clamp(x, table.x[0] + EDGE, table.x[1] - EDGE),
      y: THREE.MathUtils.clamp(y, table.y[0] + EDGE, table.y[1] - EDGE),
      z: table.top + (flat ? book.thickness : height) / 2, turn, flat,
    };
    const inTheWay = (at) => this.books.filter((other) => {
      const { position } = other.object;
      return other !== book && position.z > table.top && position.z < table.top + 0.3
        && footprintsOverlap(this.cell.book, { ...at, thickness: book.thickness },
          { x: position.x, y: position.y, turn: other.turn, flat: other.flat, thickness: other.thickness });
    });
    const below = inTheWay(place);
    if (!below.length) return book.moveTo(place);
    const top = below.reduce((a, b) => (b.object.position.z > a.object.position.z ? b : a));
    const z = top.object.position.z + top.thickness / 2;
    const near = Math.hypot(top.object.position.x - place.x, top.object.position.y - place.y) < 0.08;
    if (!flat || below.some((other) => !other.flat) || !near || z + book.thickness > table.top + piles.height + 0.002) return;
    book.moveTo({ x: top.object.position.x, y: top.object.position.y, z: z + book.thickness / 2, turn, flat });
  }

  // --- gripper --------------------------------------------------------------------

  setGripper(closed) {
    this.gripperClosed = closed;
    if (!closed) this.release();
  }

  setSuction(on) {
    this.sucking = on;
    if (!on) return this.release();
    const book = this.held ? undefined : this.bookAtCup();
    if (book) this.hold(book);
  }

  /** Does what a stage of a plan asks for at its end. */
  act(action) {
    if (action === 'suck' || action === 'release') this.setSuction(action === 'suck');
    else this.setGripper(action === 'close');
  }

  /** From here on the book is carried rigidly, until it is released. Fingers push it to the middle as they close. */
  hold(book, centred = false) {
    this.unload(book);
    const pose = this.robot.tcp.matrixWorld.clone().invert().multiply(book.object.matrixWorld);
    if (centred) {
      const position = new THREE.Vector3().setFromMatrixPosition(pose).setY(0);
      const upright = pose.elements[10] > 0;  // the gripper may be either way up
      const turn = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), upright ? 0 : Math.PI);
      pose.compose(position, turn, new THREE.Vector3(1, 1, 1));
    }
    this.held = { book, pose };
    book.body.setBodyType(RAPIER.RigidBodyType.KinematicPositionBased, true);
  }

  /** The book whose cover the suction cup sits on, if any. */
  bookAtCup() {
    const { suction } = this.cell;
    const cup = this.robot.tcp.localToWorld(new THREE.Vector3(suction.x, 0, suction.z));
    const axis = new THREE.Vector3(0, 0, 1).transformDirection(this.robot.tcp.matrixWorld);
    return this.books.find(({ object, thickness }) => {
      const local = object.worldToLocal(cup.clone());
      const normal = new THREE.Vector3(0, 1, 0).applyQuaternion(object.quaternion);
      return Math.hypot(local.x, local.z) < 0.03 && Math.abs(Math.abs(local.y) - thickness / 2) < CUP_GIVE
        && Math.abs(normal.dot(axis)) > 0.98;
    });
  }

  release() {
    if (!this.held) return;
    const { book } = this.held;
    this.held = null;
    book.body.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
    book.halt();
    this.load(book);
  }

  /** If a book stands on the tray, it is clamped there and rides along. */
  load(book) {
    const at = this.robot.base.worldToLocal(book.object.position.clone());
    const slot = this.cell.traySlots.find((place) => at.distanceTo(place) < SEATED);
    if (!slot) return;
    const pose = new THREE.Matrix4().compose(new THREE.Vector3(slot.x, slot.y, slot.z), this.robot.base.quaternion.clone().invert().multiply(book.object.quaternion), new THREE.Vector3(1, 1, 1));
    this.riding.set(book, pose);
    book.body.setBodyType(RAPIER.RigidBodyType.KinematicPositionBased, true);
  }

  unload(book) {
    if (this.riding.delete(book)) book.body.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
  }

  /** The book that stands squarely between the fingers, if any. */
  bookInReach() {
    const { length, grip } = this.cell.book;
    return this.books.find(({ object }) => {
      const local = this.robot.tcp.worldToLocal(object.position.clone());
      const along = new THREE.Vector3(1, 0, 0).applyQuaternion(object.quaternion)
        .dot(new THREE.Vector3(1, 0, 0).transformDirection(this.robot.tcp.matrixWorld));
      return Math.abs(local.x - (length / 2 - grip)) < 0.03 && Math.abs(local.y) < 0.012 && Math.abs(local.z) < 0.04 && along > 0.98;
    });
  }

  /** Moves the fingers. Returns true once they have stopped. */
  moveFingers() {
    if (this.held) return true;
    const { open, hold, squeeze, shut } = this.cell.gripper;
    const book = this.gripperClosed ? this.bookInReach() : undefined;
    const goal = this.gripperClosed ? (book ? hold + squeeze * (Math.max(...this.cell.book.thicknesses) - book.thickness) : shut) : open;
    const { grip } = this.robot;
    if (Math.abs(goal - grip) > 1e-6) {
      this.robot.setGrip(grip + THREE.MathUtils.clamp(goal - grip, -GRIP_SPEED * STEP, GRIP_SPEED * STEP));
      return false;
    }
    if (book) {
      // Both fingers touch the book. It is carried rigidly from here on: friction between
      // kinematic fingers and a book is not something a real-time solver does reliably.
      this.hold(book, true);
    }
    return true;
  }

  // --- base -----------------------------------------------------------------------

  /** Turns the wheels so that, as far as the robot can tell, its base gets to `pose`. */
  roll([x, y, heading]) {
    this.slip ??= { ahead: off(SLIP.ahead), turn: off(SLIP.turn), drift: off(SLIP.drift) };
    const [x0, y0, before] = this.belief;
    const way = (x - x0) * Math.cos(heading) + (y - y0) * Math.sin(heading);
    const [realX, realY, realHeading] = this.robot.pose;
    const ahead = way * (1 + this.slip.ahead);
    const turned = realHeading + (heading - before) * (1 + this.slip.turn) + way * this.slip.drift;
    this.robot.setBase([realX + ahead * Math.cos(turned), realY + ahead * Math.sin(turned), turned], this.cell.base);
    this.belief = [x, y, heading];
  }

  /** Shoves the robot a little without it noticing. */
  push() {
    const [x, y, heading] = this.robot.pose;
    this.robot.setBase([x + off(0.08), y + off(0.08), heading + off(0.2)]);
  }

  /** Whether book `id` really stands in slot `index`. */
  isIn(index, id) {
    return this.books[id - 1].object.position.distanceTo(this.cell.realSlots[index]) < SEATED;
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

  /** How far off the robot's idea of its place is, measured from the table or rack `name`: { shift (m), turn (rad) }. */
  error(name) {
    const frame = ({ angle, position } = { angle: 0, position: [0, 0] }) => standRack(new THREE.Object3D(), { angle, position });
    const map = frame(this.cell.rack.sides.find((side) => side.name === name));
    const real = frame(this.cell.realSides.find((side) => side.name === name));
    for (const object of [map, real]) object.updateMatrixWorld();
    const [x, y, heading] = this.robot.pose;
    const place = map.localToWorld(real.worldToLocal(new THREE.Vector3(x, y, 0)));
    const turn = heading - real.rotation.z + map.rotation.z - this.belief[2];
    return { shift: Math.hypot(place.x - this.belief[0], place.y - this.belief[1]), turn: Math.atan2(Math.sin(turn), Math.cos(turn)) };
  }

  // --- manual control -------------------------------------------------------------

  /** Sets one arm joint, unless that would push the arm into something. */
  jog(index, value) {
    const joint = this.robot.arm[index];
    const before = joint.value, touching = this.isTouching();
    this.robot.setJoint(joint, value);
    if (!touching && this.isTouching()) {
      this.robot.setJoint(joint, before);
      return false;
    }
    return true;
  }

  isTouching() {
    const points = this.robot.corners();
    if (this.held) {
      const { length, height } = this.cell.book;
      const { thickness } = this.held.book;
      const matrix = this.robot.tcp.matrixWorld.clone().multiply(this.held.pose);
      for (const x of [-1, 0, 1]) for (const y of [-1, 1]) for (const z of [-1, 0, 1]) {
        points.push(new THREE.Vector3(x * length / 2, y * thickness / 2, z * height / 2).applyMatrix4(matrix));
      }
    }
    const local = new THREE.Vector3();
    if (points.some((p) => {
      this.robot.base.worldToLocal(local.copy(p));
      return this.chassis.some((box) => box.containsPoint(local));
    })) return true;
    return this.solids.some(({ box, toLocal }) => points.some((p) => box.containsPoint(local.copy(p).applyMatrix4(toLocal))));
  }

  // --- running a plan -------------------------------------------------------------

  /** Plays the stages. Resolves to 'finished', to 'stopped' if interrupted, or to 'blocked' if something stays in the base's way. */
  play(stages) {
    this.stop();
    this.slip = null;
    return new Promise((resolve) => {
      this.run = { stages, index: 0, time: 0, pause: 0, acted: false, resolve, rate: 1, blocked: false, looked: Infinity, stood: 0 };
      this.onStage(0);
    });
  }

  stop() {
    const run = this.run;
    this.run = null;
    run?.resolve('stopped');
  }

  /** Lets the run wait for `seconds`. */
  wait(seconds) {
    const q = [...this.robot.angles];
    return this.play([{ points: [{ t: 0, q }, { t: seconds, q }] }]);
  }

  /** Brakes while something is in the way of the base, and speeds up again when it is gone. */
  mindTheWay(run, points) {
    run.looked += STEP;
    if (run.looked >= WATCH.every) {
      const first = run.looked === Infinity;
      run.looked = 0;
      const poses = [];
      for (let t = 0; t <= WATCH.ahead; t += WATCH.step) poses.push(sampleTrajectory(points, run.time + t, 'base'));
      run.blocked = this.isBlocked(poses);
      if (first && run.blocked) run.rate = 0;  // it stands still already
    }
    run.rate = THREE.MathUtils.clamp(run.rate + (run.blocked ? -1 : 1) * STEP / BRAKE, 0, 1);
    run.stood = run.rate ? 0 : run.stood + STEP;
    if (run.stood < GIVE_UP) return;
    this.run = null;
    run.resolve('blocked');
  }

  advanceRun(fingersStopped) {
    const run = this.run;
    const driving = run.stages[run.index]?.points[0].base;
    if (driving) this.mindTheWay(run, run.stages[run.index].points);
    if (!this.run) return;
    run.time += driving ? STEP * run.rate : STEP;
    if (run.index === run.stages.length) {
      if (this.books.every((book) => book.atRest) || run.time > SETTLE_TIMEOUT) {
        this.run = null;
        run.resolve('finished');
      }
      return;
    }
    const { points, gripper } = run.stages[run.index];
    this.robot.setAngles(sampleTrajectory(points, run.time, 'q'));
    if (points[0].base) this.roll(sampleTrajectory(points, run.time, 'base'));
    if (run.time < points.at(-1).t) return;
    if (gripper && !run.acted) {
      run.acted = true;
      this.act(gripper);
      return;
    }
    if (!fingersStopped) return;
    run.pause += STEP;
    if (run.pause < STAGE_PAUSE) return;
    Object.assign(run, { index: run.index + 1, time: 0, pause: 0, acted: false });
    this.onStage(run.index);
  }

  // --- stepping -------------------------------------------------------------------

  moveLinks(teleport = false) {
    this.robot.base.updateMatrixWorld(true);
    const position = new THREE.Vector3(), rotation = new THREE.Quaternion(), scale = new THREE.Vector3();
    for (const { link, body } of this.linkBodies) {
      link.matrixWorld.decompose(position, rotation, scale);
      if (teleport) {
        body.setTranslation(position, true);
        body.setRotation(rotation, true);
      }
      body.setNextKinematicTranslation(position);
      body.setNextKinematicRotation(rotation);
    }
    const carried = [...this.riding].map(([book, pose]) => [book, this.robot.base, pose]);
    if (this.held) carried.push([this.held.book, this.robot.tcp, this.held.pose]);
    for (const [{ body }, frame, pose] of carried) {
      frame.matrixWorld.clone().multiply(pose).decompose(position, rotation, scale);
      body.setNextKinematicTranslation(position);
      body.setNextKinematicRotation(rotation);
    }
  }

  step() {
    this.floor.step(STEP);
    const fingersStopped = this.moveFingers();
    if (this.run) this.advanceRun(fingersStopped);
    this.moveLinks();
    this.world.step();
    for (const book of this.books) if (!book.body.isSleeping() || this.riding.has(book)) book.sync();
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

/** Value `key` of a list of points { t, [key]: [...] } at a time in between. */
function sampleTrajectory(points, time, key) {
  const next = points.findIndex((p) => p.t > time);
  if (next === -1) return points.at(-1)[key];
  if (next === 0) return points[0][key];
  const a = points[next - 1], b = points[next];
  const f = (time - a.t) / (b.t - a.t);
  return a[key].map((v, i) => v + (b[key][i] - v) * f);
}

/** Whether two books would overlap as seen from above, by the separating axis test. */
function footprintsOverlap({ length, height }, a, b) {
  const sides = ({ turn }) => [new THREE.Vector2(Math.cos(turn), Math.sin(turn)), new THREE.Vector2(-Math.sin(turn), Math.cos(turn))];
  const axes = [sides(a), sides(b)];
  const gap = new THREE.Vector2(b.x - a.x, b.y - a.y);
  const reach = (axis, { flat, thickness }, [x, y]) => (length * Math.abs(axis.dot(x)) + (flat ? height : thickness) * Math.abs(axis.dot(y))) / 2;
  return axes.flat().every((axis) => Math.abs(axis.dot(gap)) < reach(axis, a, axes[0]) + reach(axis, b, axes[1]));
}
