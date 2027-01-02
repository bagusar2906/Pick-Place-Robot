// One robot in the simulation: its gripper, its wheels and how it plays a plan. What it does is decided in worker.js.
import * as THREE from 'three';
import RAPIER from 'rapier';
import { standRack } from './cell.js';

export const STEP = 1 / 120;
export const SEATED = 0.015;      // m, a book this close to a slot's centre stands in it
const GRIP_SPEED = 0.6;           // rad/s
const STAGE_PAUSE = 0.15;         // s, after each stage
const SETTLE_TIMEOUT = 2;         // s, for the books to come to rest at the end
const CUP_GIVE = 0.008;           // m, how far off the cup may be and still seal: it is soft
// How badly the base drives: what the wheels really do compared with what they count.
const SLIP = { ahead: 0.02, turn: 0.025, drift: 0.02 };  // share of the way, share of the turn, rad per m
const PUT_DOWN = { shift: 0.03, turn: 0.05 };            // m and rad that the robot starts off its parking place
const BRAKE = 0.5;                // s from full speed to standing still
const WATCH = { every: 0.1, ahead: 2, step: 0.15 };  // s between looks at what the scanner sees, and how far ahead
const GIVE_UP = 1.5;              // s of standing still before the robot looks for another way
const FINGERS = /driver|spring_link|follower/;
export const off = (most) => (2 * Math.random() - 1) * most;

export class Machine {
  /** The first robot starts at the main table, others at their waiting place. */
  constructor(sim, robot, index) {
    Object.assign(this, { sim, robot, index, cell: sim.cell });
    const { cell } = this;
    this.gripperClosed = false;
    this.belief = [0, 0, 0];                // where the robot thinks its base is. robot.pose is where it really is
    this.slip = null;                       // how the current drive goes wrong
    this.held = null;                       // { book, pose relative to the gripper } while holding one
    this.isBlocked = () => false;           // whether something stands where the base is about to go, set by worker.js
    this.riding = new Map();                // book on the tray -> its pose relative to the base
    this.run = null;
    this.onStage = () => {};

    // The fingers are left out: a book they touch is carried rigidly, see moveFingers.
    this.linkBodies = Object.entries(robot.hulls).filter(([name]) => name !== 'base' && !FINGERS.test(name)).map(([name, hull]) => {
      const body = sim.world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased());
      const shape = RAPIER.ColliderDesc.convexHull(new Float32Array(hull.flatMap((p) => p.toArray())));
      sim.world.createCollider(shape, body);
      return { link: robot.links[name], body };
    });
    const { length: long, width, top: high } = cell.base;
    const chassis = sim.world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased());
    sim.world.createCollider(RAPIER.ColliderDesc.cuboid(long / 2, width / 2, high / 2 - 0.005).setTranslation(0, 0, high / 2 + 0.005), chassis);
    for (const { size, centre } of cell.trayBoxes) {
      sim.world.createCollider(RAPIER.ColliderDesc.cuboid(...size.map((v) => v / 2)).setTranslation(...centre), chassis);
    }
    this.linkBodies.push({ link: robot.base, body: chassis });
    this.chassis = [{ size: [long, width, high], centre: [0, 0, high / 2] }, ...cell.trayBoxes].map(({ size, centre }) => (
      new THREE.Box3().setFromCenterAndSize(new THREE.Vector3(...centre), new THREE.Vector3(...size))));
  }

  reset() {
    this.stop();
    this.release();
    for (const book of [...this.riding.keys()]) this.unload(book);
    this.gripperClosed = false;
    this.sucking = false;
    const { x, y, turn } = this.index ? this.cell.waiting[this.index] : this.cell.parking[0];
    this.belief = [x, y, turn];
    this.robot.setBase([x + off(PUT_DOWN.shift), y + off(PUT_DOWN.shift), turn + off(PUT_DOWN.turn)]);
    this.robot.setAngles(this.cell.robot.home);
    this.robot.setGrip(this.cell.gripper.open);
    this.moveLinks(true);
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
    return this.sim.books.find(({ object, thickness }) => {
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
    return this.sim.books.find(({ object }) => {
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
    return this.sim.solids.some(({ box, toLocal }) => points.some((p) => box.containsPoint(local.copy(p).applyMatrix4(toLocal))));
  }

  // --- running a plan -------------------------------------------------------------

  /** Plays the stages. Resolves to 'finished', to 'stopped' if interrupted, or to 'blocked' if something stays in the base's way. */
  play(stages, quiet = false) {
    this.stop();
    this.slip = null;
    return new Promise((resolve) => {
      this.run = { stages, index: 0, time: 0, pause: 0, acted: false, resolve, rate: 1, blocked: false, looked: Infinity, stood: 0, quiet };
      if (!quiet) this.onStage(0);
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
    return this.play([{ points: [{ t: 0, q }, { t: seconds, q }] }], true);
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
      if (run.quiet || this.sim.books.every((book) => book.atRest || this.sim.isHeld(book) || this.sim.isRiding(book)) || run.time > SETTLE_TIMEOUT) {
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
    if (!run.quiet) this.onStage(run.index);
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
    const fingersStopped = this.moveFingers();
    if (this.run) this.advanceRun(fingersStopped);
    this.moveLinks();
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
