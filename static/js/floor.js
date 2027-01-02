// Things on the floor that are not on the robots' map, and the laser scanners in their bases that see them.
import * as THREE from 'three';
import { standRack } from './cell.js';

export const SCAN = { height: 0.07, rays: 360, range: 6, noise: 0.005 };  // m above the floor, rays per turn, m, m
const BOX = { half: [0.2, 0.15], height: 0.3 };
const PERSON = { radius: 0.17, speed: 0.6, patience: 2 };  // m, m/s, s
const ROBOT_ROOM = 0.8;    // m from the middle of the robot at which a person stops
const MOST_BOXES = 6;
// Where somebody walks: points on the floor, and from which to which.
const WALK = [[-2.4, 1.0], [-1.3, 0.45], [-1.3, -0.45], [-2.4, -1.0], [0.4, -1.4], [0.1, 1.05]];
const PATHS = [[1], [0, 2, 5], [1, 3, 4], [2], [2], [1]];
const any = (list) => list[Math.floor(Math.random() * list.length)];

export class Floor {
  constructor(robots, cell) {
    Object.assign(this, { robots, cell, things: [], visitors: [], time: 0, count: 0 });  // the visitors are those in library.js
    this.scans = new Map();          // robot -> { time, points } of its latest scan
    this.group = new THREE.Group();  // the models of the things
    /** What the scanner can see of the racks, the walls and the tables' legs, as line pieces [x, y, dx, dy]. */
    this.walls = cell.realSides.flatMap((side) => {
      const frame = standRack(new THREE.Object3D(), side);
      return cell.rackBoxes.filter(({ size, centre }) => Math.abs(centre[2] - SCAN.height) < size[2] / 2).flatMap(({ size, centre }) => {
        const at = new THREE.Vector3(...centre).applyEuler(frame.rotation).add(frame.position);
        return outline(at.x, at.y, frame.rotation.z, [size[0] / 2, size[1] / 2]);
      });
    });
    for (const { x, y, half } of cell.wallPlaces) this.walls.push(...outline(x, y, 0, half));
    const { x: [x0, x1], y: [y0, y1] } = cell.table;
    for (const x of [x0 + 0.04, x1 - 0.04]) for (const y of [y0 + 0.04, y1 - 0.04]) {
      for (const table of cell.tables) {
        const leg = cell.fromTable(table, { x, y, turn: 0 });
        this.walls.push(...outline(leg.x, leg.y, leg.turn, [0.02, 0.02]));
      }
    }
  }

  add(thing) {
    thing.id ??= ++this.count;
    thing.object = (thing.person ? makePerson : makeBox)();
    thing.object.userData.thing = thing;
    this.things.push(thing);
    this.group.add(thing.object);
    this.place(thing, thing.x, thing.y);
  }

  place(thing, x, y) {
    Object.assign(thing, { x, y });
    thing.object.position.set(x, y, 0);
    thing.object.rotation.z = thing.turn;
  }

  /** Puts a box where the robot drives, but not where it parks. Returns whether there was room. */
  addBox() {
    const keep = [...this.cell.parking, ...this.cell.waiting].flatMap(({ x, y, turn }) => [0, 0.6].map((back) => [x - back * Math.cos(turn), y - back * Math.sin(turn)]));
    if (this.things.filter(({ person }) => !person).length >= MOST_BOXES) return false;
    for (let tries = 0; tries < 3000; tries++) {
      const x = -4.5 + 5 * Math.random(), y = -2 + 4 * Math.random();
      if (keep.every(([a, b]) => Math.hypot(a - x, b - y) > 1) && this.robots.every(({ pose }) => Math.hypot(pose[0] - x, pose[1] - y) > 0.9)
        && this.things.every((thing) => Math.hypot(thing.x - x, thing.y - y) > 0.5) && !(x > 0.1 && Math.abs(y) < 0.9)) {
        this.add({ x, y, turn: Math.random() * Math.PI, half: BOX.half });
        return true;
      }
    }
    return false;
  }

  get person() { return this.things.find(({ person }) => person); }

  addPerson() {
    const from = any([0, 3, 4, 5]);
    this.add({ person: true, x: WALK[from][0], y: WALK[from][1], turn: 0, radius: PERSON.radius, from, to: PATHS[from][0], waited: 0 });
  }

  clear() {
    for (const thing of [...this.things]) this.remove(thing);
  }

  remove(thing) {
    this.things = this.things.filter((other) => other !== thing);
    this.group.remove(thing.object);
  }

  /** Lets the person walk on. People do not walk into robots or boxes: they stop, and turn around if that does not help. */
  step(seconds) {
    this.time += seconds;
    const person = this.person;
    if (!person || person.grabbed) return;
    const [x, y] = WALK[person.to];
    const dx = x - person.x, dy = y - person.y, left = Math.hypot(dx, dy);
    if (left < 0.02) {
      const next = PATHS[person.to].filter((i) => i !== person.from);
      [person.from, person.to] = [person.to, any(next.length ? next : PATHS[person.to])];
      return;
    }
    const way = Math.min(left, PERSON.speed * seconds);
    const nextX = person.x + (dx / left) * way, nextY = person.y + (dy / left) * way;
    const nears = ([a, b], room) => Math.hypot(nextX - a, nextY - b) < Math.min(room, Math.hypot(person.x - a, person.y - b));
    if (this.robots.some(({ pose }) => nears(pose, ROBOT_ROOM)) || this.things.some((thing) => thing !== person && nears([thing.x, thing.y], 0.5))) {
      person.waited += seconds;
      if (person.waited > PERSON.patience) {
        [person.from, person.to, person.waited] = [person.to, person.from, 0];
      }
      return;
    }
    person.waited = 0;
    person.turn = Math.atan2(dy, dx);
    this.walk(person, nextX, nextY);
  }

  /** Moves a person there on their legs. */
  walk(person, x, y) {
    person.walked = (person.walked ?? 0) + Math.hypot(x - person.x, y - person.y);
    for (const [i, leg] of person.object.userData.legs.entries()) leg.rotation.y = (i ? 0.45 : -0.45) * Math.sin(person.walked * 7);
    this.place(person, x, y);
  }

  /** What the scanner of a robot sees: points [x, y] in its own frame. Good for `fresh` seconds. */
  scan(robot, fresh = 0.09) {
    const last = this.scans.get(robot);
    if (last && this.time - last.time < fresh) return last.points;
    const points = [];
    this.scans.set(robot, { time: this.time, points });
    const [x0, y0, heading] = robot.pose;
    const { length, width } = this.cell.base;
    const others = this.robots.filter((other) => other !== robot).flatMap(({ pose: [x, y, turn] }) => outline(x, y, turn, [length / 2, width / 2]));
    const walls = [...this.walls, ...others, ...this.things.flatMap(({ x, y, turn, half }) => (half ? outline(x, y, turn, half) : []))];
    const discs = [...this.things.filter(({ radius }) => radius), ...this.visitors];
    for (let i = 0; i < SCAN.rays; i++) {
      const angle = (2 * Math.PI * i) / SCAN.rays;
      const dx = Math.cos(heading + angle), dy = Math.sin(heading + angle);
      let nearest = SCAN.range;
      for (const [x, y, ex, ey] of walls) {
        const across = dx * ey - dy * ex;
        if (Math.abs(across) < 1e-9) continue;
        const fx = x - x0, fy = y - y0;
        const t = (fx * ey - fy * ex) / across, u = (fx * dy - fy * dx) / across;
        if (u >= 0 && u <= 1 && t > 0 && t < nearest) nearest = t;
      }
      for (const { x, y, radius } of discs) {
        const along = (x - x0) * dx + (y - y0) * dy, aside = (x - x0) * dy - (y - y0) * dx;
        const t = along - Math.sqrt(radius ** 2 - aside ** 2);  // NaN if the ray misses
        if (t > 0 && t < nearest) nearest = t;
      }
      if (nearest === SCAN.range) continue;
      const measured = nearest + SCAN.noise * (Math.random() + Math.random() + Math.random() - 1.5) * 2;
      points.push([measured * Math.cos(angle), measured * Math.sin(angle)]);
    }
    return points;
  }

  /** How far the nearest thing really is from the middle of a robot. */
  nearest(robot) {
    const [x, y] = robot.pose;
    return Math.min(Infinity, ...this.things.map((thing) => {
      if (thing.radius) return Math.hypot(thing.x - x, thing.y - y) - thing.radius;
      const c = Math.cos(thing.turn), s = Math.sin(thing.turn), dx = x - thing.x, dy = y - thing.y;
      return Math.hypot(Math.max(0, Math.abs(c * dx + s * dy) - thing.half[0]), Math.max(0, Math.abs(c * dy - s * dx) - thing.half[1]));
    }));
  }
}

/** The sides of a rectangle as [x, y, dx, dy]. */
function outline(x, y, turn, [a, b]) {
  const c = Math.cos(turn), s = Math.sin(turn);
  const corners = [[-a, -b], [a, -b], [a, b], [-a, b]].map(([u, v]) => [x + c * u - s * v, y + s * u + c * v]);
  return corners.map((from, i) => {
    const to = corners[(i + 1) % 4];
    return [...from, to[0] - from[0], to[1] - from[1]];
  });
}

const solid = (geometry, color, [x, y, z]) => {
  const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ color, roughness: 0.8 }));
  mesh.position.set(x, y, z);
  return Object.assign(mesh, { castShadow: true, receiveShadow: true });
};

function makeBox() {
  const [a, b] = BOX.half, { height } = BOX;
  return new THREE.Group().add(
    solid(new THREE.BoxGeometry(2 * a, 2 * b, height), 0xb98a56, [0, 0, height / 2]),
    solid(new THREE.BoxGeometry(2 * a + 0.002, 0.05, height + 0.002), 0xd9bf93, [0, 0, height / 2]));
}

/** The model of a person, in a shirt of this color. */
export function makePerson(shirt = 0xe39a4a) {
  const model = new THREE.Group();
  const upright = (top, bottom, height) => new THREE.CylinderGeometry(top, bottom, height, 20).rotateX(Math.PI / 2);
  const legs = [1, -1].map((side) => {
    const leg = new THREE.Group();
    leg.position.set(0, side * 0.085, 0.84);  // swings from the hip
    leg.add(solid(upright(0.075, 0.055, 0.8), 0x2f3b52, [0, 0, -0.4]), solid(new THREE.BoxGeometry(0.24, 0.09, 0.07), 0x22252b, [0.04, 0, -0.805]));
    return leg;
  });
  const arms = [1, -1].map((side) => solid(upright(0.045, 0.035, 0.6), new THREE.Color(shirt).multiplyScalar(0.8), [0, side * 0.22, 1.12]));
  model.add(...legs, ...arms, solid(upright(0.17, 0.14, 0.6), shirt, [0, 0, 1.14]), solid(new THREE.SphereGeometry(0.11, 24, 16), 0xe7bd97, [0, 0, 1.57]));
  model.userData.legs = legs;
  return model;
}
