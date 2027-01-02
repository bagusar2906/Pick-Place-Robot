// What one robot does: find its place, drive, and carry a book. It uses only what its cameras and its scanner saw, and
// the lists of what was put where. Who does what, and who may go where, is in team.js.
import * as THREE from 'three';
import { SCAN } from './floor.js';

const PILE_LIFT = 0.002;
const MOST_PLACES = 12;   // to try for a book. Finding out that one is in the way takes the server about 0.15 s
const SPOT_GAP = 0.17;   // m between a free spot on a table and the next book
const PILE_GAP = 0.22;   // the same for a new pile
const SAME_PILE = 0.12;  // m between the middles of two books in one pile, at most
const PEEKING = 0.25;    // m from a pile, at most, to where a book in it seems to be if only its edge is in sight
const NICE_PILE = 0.1;   // m, height of a pile before another one is started
const APPROACH = 0.6;    // m in front of a parking place, where the robot stops to look at the tags
const PARKED = { shift: 0.03, turn: 0.045 };  // how well it has to park, in m and rad
const IN_SIGHT = 1.1;    // m from a parking place, from which the robot believes what it sees of the tags there
const LIKELY = 0.3;      // m and rad by which its wheels may have misled it
const AT_PLACE = 0.35;   // m from a parking place or waiting place within which the robot takes it up
const ROOM = 0.57;       // m from the middle of the base that have to stay free: the folded arm turns in there
const ON_MAP = 0.25;     // m around the racks and the tables in which the scanner sees those
const TURNED = 0.2;      // rad that it turns without checking, before a long way
const LONG = 1.2;        // m that the robot drives straight without checking by its scanner where it is
const RAY = Math.cos(Math.PI / 180);  // of the angle between two directions in which the scanner measures
const MEMORY = 30;       // s for which the robot minds what it saw on a drive but cannot see from where it is now
const PATIENCE = 20;     // s to wait for something to get out of the way
const MOST_GLIMPSES = 8;  // pictures
const GLANCE = 0.3;      // s between looks at whether the other robot has made room
const SHELF_ORDER = [3, 2, 4, 1, 5], PLACE_ORDER = [3, 4, 2, 5, 1, 6];  // the easiest to see come first
export const DRAWN = 1;  // layer of what is drawn for the user only. The robots' cameras do not see it
const DEGREES = 180 / Math.PI;

const place = ({ x, y, z, turn }) => ({ position: [x, y, z], yaw: turn });
const placeOf = ({ position, yaw, flat, thickness }) => ({ position, yaw, flat, thickness });
const distance = ({ x, y }, { position }) => Math.hypot(position[0] - x, position[1] - y);
const spotOf = ({ position: [x, y] }) => ({ x, y });
const describe = ({ rack, shelf, place: at }) => `${rack} rack, shelf ${shelf}, place ${at}`;
const titleOf = (name) => (name.endsWith('table') ? name : `${name} rack`);

/** An error of which a picture may tell more, see solver.js. */
const problem = (message, more) => Object.assign(new Error(message), { isVisual: true, ...more });

export async function post(url, body) {
  const response = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }).catch(() => { throw new Error('The server is not answering. Is it still running?'); });
  const reply = await response.json().catch(() => ({}));
  if (response.ok) return reply;
  const error = new Error(reply.error ?? `The server failed (${response.status}).`);
  throw Object.assign(error, { noMotion: response.status === 422, target: reply.target, things: reply.things, slow: reply.slow, isVisual: Boolean(reply.target) });
}

/** Whether a point on the floor belongs to the racks, the walls or the tables of the map. */
function mapOf({ table, tableMiddles, rack, wallPlaces }) {
  const mapped = [
    ...wallPlaces.map((wall) => ({ ...wall, turn: 0 })),
    ...tableMiddles.map((at) => ({ ...at, half: [(table.x[1] - table.x[0]) / 2, (table.y[1] - table.y[0]) / 2] })),
    ...rack.sides.map(({ angle, position: [x, y] }) => {
      const turn = angle / DEGREES, middle = rack.depth / 2;
      return { x: x + middle * Math.cos(turn), y: y + middle * Math.sin(turn), turn, half: [middle, rack.width / 2] };
    })];
  return ([px, py]) => mapped.some(({ x, y, turn, half }) => {
    const c = Math.cos(turn), s = Math.sin(turn), dx = px - x, dy = py - y;
    return Math.abs(c * dx + s * dy) < half[0] + ON_MAP && Math.abs(c * dy - s * dx) < half[1] + ON_MAP;
  });
}

export class Worker {
  constructor(team, machine, cameras, color) {
    Object.assign(this, { team, machine, cameras, color, cell: team.cell, index: machine.index, number: machine.index + 1 });
    this.trayed = new Map();  // its list of what is on its tray: place on the tray -> book id
    this.text = '';           // what it is doing
    this.plans = new THREE.Group();  // the way it means to drive, and what it drives around
    this.way = null;                 // what is drawn there, see drawWay
    this.isOnMap = mapOf(this.cell);
    machine.isBlocked = (poses) => this.isBlocked(poses);
    machine.onStage = (index) => { this.stageAt = this.shown + this.firstStage + index; };
    cameras.wrist.query = () => ({ joints: machine.robot.angles.join(), base: machine.belief.join(), ...(this.over && { at: this.over }), ...(this.expected && { expect: this.expected.join() }) });
    this.reset();
  }

  reset() {
    this.trayed.clear();
    this.steady = null;    // where it has parked and not driven since. Then the arm need not fold in between
    this.isFresh = false;  // whether it has seen all of the table there as it is now
    this.leaning = null;   // the book that lies crooked on the one that it is to take away from under it
    this.over = null;      // the table it is looking at
    this.glimpses = [];    // its last pictures of where it is, should something go wrong: { shows, picture, reads }
    this.album = null;     // where it puts copies of what its gripper's camera sees, if somebody wants them
    this.expected = null;  // the book that should be in front of the gripper: its number, where it is, and how it is turned
    this.landmark = null;  // the table or rack by which it last found its place
    this.place = null;     // the parking place it takes up
    this.wants = null;     // the one it is waiting for
    this.heading = null;   // the one where the book is that it is about to take
    this.errand = null;    // the one it does, see team.js
    this.moving = null;    // the book that it has taken off the lists, until it is on them again
    this.taken = null;     // where on a table it took a lying book, until that table is looked at again. There may be more below
    this.isHolding = false;  // whether it only waits for somebody to take the book out of its gripper
    this.queued = false;   // whether it waits for the other one to have driven
    this.clearStages();
  }

  get stopped() { return this.team.job.stopped || Boolean(this.errand?.cancelled); }

  /** Makes it ready for something new, wherever it was stopped. */
  startAfresh() {
    if (!this.machine.held) {
      this.machine.setGripper(false);
      this.machine.setSuction(false);
    }
    this.drawWay();
    this.leave();
    this.settle();
  }

  get others() { return this.team.workers.filter((other) => other !== this); }

  say(text) { this.text = text; }

  isHome() { return this.machine.robot.angles.every((angle, i) => Math.abs(angle - this.cell.robot.home[i]) < 0.01); }

  /** What it knows by having parked does not hold any more. */
  leave() {
    this.steady = null;
    this.isFresh = false;
    this.glimpses = [];
  }

  /** Whether it is on its way, with the arm folded. It checks its place by the tags before the arm works again. */
  isRolling() { return this.steady === null && this.isHome() && Boolean(this.machine.run) && /^(Driving|Parking)/.test(this.text); }

  trayWith(id) { return [...this.trayed].find(([, other]) => other === id)?.[0]; }

  freeTray() { return this.cell.traySlots.map((_, tray) => ({ tray })).filter(({ tray }) => !this.trayed.has(tray)); }

  // --- carrying out plans -----------------------------------------------------------

  async look(camera) {
    const seen = await camera.look();
    if (this.team.solver?.isOn && camera === this.cameras.wrist) {
      const shows = this.over ? `${this.over} from above` : this.expected ? `in front of the gripper, where ${this.team.bookOf(this.expected[0])?.title} should be` : `shelves of the ${this.place} rack`;
      this.glimpses.push({ shows, picture: camera.copy(), reads: seen });
      if (this.glimpses.length > MOST_GLIMPSES) this.glimpses.shift();
    }
    if (this.album && camera === this.cameras.wrist) this.album.push({ picture: camera.copy(), reads: seen });
    if (camera.error) throw new Error(camera.error);
    return seen;
  }

  /** Whether book `id` stands at `place`, in front of the gripper. Resolves to { isThere, seen }. Without a tag to read the server goes by the look of its spine. */
  async check(id, place) {
    const { machine: { belief: [bx, by, heading] }, cell } = this, onTray = cell.traySlots[place.tray], at = cell.slots[place.i ?? place.slot] ?? place;
    const c = Math.cos(heading), s = Math.sin(heading);
    this.expected = [id, ...(onTray ? [bx + c * onTray.x - s * onTray.y, by + s * onTray.x + c * onTray.y, onTray.z, heading + onTray.turn]
      : at.position ? [...at.position, at.yaw] : [at.x, at.y, at.z, at.turn])];
    try {
      const seen = await this.look(this.cameras.wrist);
      return { isThere: seen.some((d) => d.id === id), seen };
    } finally {
      this.expected = null;
    }
  }

  requestPlan(body) { return post('/api/plan', { joints: this.machine.robot.angles, base: this.machine.belief, ...body }); }

  clearStages() {
    this.stages = [];  // of the current plan and those before it: { name, time }
    this.stageAt = 0;
    this.shown = 0;    // stages listed before those of the current plan
    this.firstStage = 0;
  }

  showStages(stages) {
    this.shown = this.stages.length;
    this.stages.push(...stages.map(({ name, points }) => ({ name, time: points.at(-1).t })));
  }

  /** Plays stages `from` to `to`. Returns false if stopped. */
  async play(stages, from = 0, to = stages.length) {
    this.firstStage = from;
    return !this.stopped && await this.machine.play(stages.slice(from, to)) === 'finished' && !this.stopped;
  }

  /** Waits. Returns false if stopped. */
  async pause(seconds = GLANCE) { return !this.stopped && await this.machine.wait(seconds) === 'finished' && !this.stopped; }

  /** What the arm has to keep clear of: all books but this one. */
  othersThan(id, seen) {
    const { shelved, thicknessOf } = this.team;
    return [
      ...seen.filter((book) => book.id !== id && book.on_table).map(placeOf),
      ...[...shelved].filter(([, other]) => other !== id).map(([slot, other]) => ({ slot, thickness: thicknessOf(other) })),
      ...[...this.trayed].filter(([, other]) => other !== id).map(([tray, other]) => ({ tray, thickness: thicknessOf(other) })),
    ];
  }

  /** Folds the arm. */
  async goHome(seen) {
    const { stages } = await this.requestPlan({ others: this.othersThan(null, seen) });
    if (this.stopped) return false;
    this.showStages(stages);
    return this.play(stages);
  }

  async fold() {
    return this.isHome() || Boolean(this.machine.held) || this.goHome(this.team.seenOnTables());
  }

  // --- finding its own place --------------------------------------------------------
  // The wheels slip and the racks are not quite where the map has them. What counts is where the robot
  // stands relative to the rack or table it works at, and that it sees from the two tags there.

  isNear({ x, y, turn }, { shift, turn: most } = PARKED) {
    const [a, b, heading] = this.machine.belief;
    return Math.hypot(a - x, b - y) < shift && Math.abs(Math.atan2(Math.sin(heading - turn), Math.cos(heading - turn))) < most;
  }

  /** Whether to believe a place worked out from tags. From far off the tags are too small in the picture to tell well. */
  isCredible({ at, base: [x, y, heading], tags }) {
    const goal = this.cell.parking.find(({ name }) => name === at);
    if (Math.hypot(x - goal.x, y - goal.y) > IN_SIGHT) return false;
    return tags === 2 || this.isNear({ x, y, turn: heading }, { shift: LIKELY, turn: LIKELY });
  }

  /** Looks for tags, first of all those of the place `name`, and corrects the robot's idea of where it is. Resolves to the name of the place whose two tags it sees. */
  async findPlace(name = this.place) {
    this.cameras.base.query = () => (name === null ? {} : { at: name });
    await this.look(this.cameras.base);
    const fix = this.cameras.base.location;
    if (!fix || !this.isCredible(fix)) return null;
    this.machine.belief = fix.base;
    this.landmark = fix.at;
    return fix.tags === 2 ? fix.at : null;
  }

  /** Takes up the parking place where the robot stands, if any, and leaves all others to the other robot. */
  settle() {
    const { places } = this.team;
    for (const [name, worker] of places) if (worker === this) places.delete(name);
    const here = this.cell.parking.find((at) => this.isNear(at, { shift: AT_PLACE, turn: 4 }))?.name ?? null;
    this.place = here !== null && !this.holderOf(here) ? here : null;
    if (this.place !== null) places.set(this.place, this);
  }

  /** Whether the robot stands in the middle of the room, as it does after it was stopped on its way. */
  get isAstray() { return this.place === null && !this.isNear(this.cell.waiting[this.index], { shift: AT_PLACE, turn: 4 }); }

  // --- getting along with the other robot -------------------------------------------
  // The robots tell each other where they are and where they want to go. Only one works at a place at a time, and only
  // one drives at a time. Who stands where the other one has to go makes room as soon as it has nothing else to do there.

  /** Whether the other robot is at a parking place, or on its way there. */
  isTaken(name) { return this.others.some(({ heading }) => heading !== null && this.cell.areClose(heading, name)) || Boolean(this.holderOf(name)); }

  /** The other robot, or the person, if they have a parking place that is too close to this one to work at both. */
  holderOf(name) { return [...this.team.places].find(([taken, worker]) => worker !== this && this.cell.areClose(taken, name))?.[1]; }

  /** Whether the other robot waits for this one to leave. */
  get isInTheWay() { return this.place !== null && this.others.some(({ wants }) => wants !== null && this.cell.areClose(wants, this.place)); }

  /** Waits until the parking place `name` is free and takes it. Resolves to false if stopped. */
  async claim(name) {
    const { places } = this.team;
    this.wants = name;
    try {
      for (let holder; (holder = this.holderOf(name));) {
        this.say(`Waiting for ${holder.isPerson ? holder.name : `robot ${holder.number}`} to leave the ${titleOf(name)}…`);
        // If each wants to go where the other is, the second robot makes room.
        if (!await (this.isInTheWay && this.index > holder.index ? this.stepAside() : this.pause())) return false;
      }
      if (this.stopped) return false;
      places.set(name, this);
      return true;
    } finally {
      this.wants = null;
    }
  }

  /** Drives, as `work` says, while no other robot does. Resolves to false if stopped. */
  async inTraffic(work) {
    if (!await this.startDriving()) return false;
    try {
      return await work();
    } finally {
      if (this.team.driving === this) this.team.driving = null;
      this.settle();
    }
  }

  async startDriving() {
    this.queued = true;
    try {
      while (this.team.driving && this.team.driving !== this) {
        this.say(`Letting robot ${this.team.driving.number} pass…`);
        if (!await this.pause()) return false;
      }
      if (this.stopped) return false;
      this.team.driving = this;
      return true;
    } finally {
      this.queued = false;
    }
  }

  /** Goes to where the robot is in nobody's way. Resolves to false if stopped. */
  async stepAside() {
    const { x, y, turn } = this.cell.waiting[this.index];
    this.leave();
    if (!await this.fold()) return false;
    return this.inTraffic(async () => {
      this.say('Making room for the other robot…');
      if (!await this.driveTo([x, y, turn], [])) return false;
      await this.findPlace();
      return !this.stopped;
    });
  }

  /** Something to do for a robot without work: wait, and make room if the other one needs it. Resolves to false if stopped. */
  async standBy(text = 'Waiting.') {
    if (this.isAstray || this.isInTheWay) return this.stepAside();
    this.say(text);
    return this.pause();
  }

  // --- driving around things -------------------------------------------------------
  // The scanner in the base sees what stands on the floor. The server plans around what is not on its map. On the way the
  // robot goes on looking, brakes if something is where it is about to go, and plans again if that stays there.

  /** Points seen by the scanner, in the room as far as the robot knows where it is. */
  scanRoom() {
    const [x, y, heading] = this.machine.belief, c = Math.cos(heading), s = Math.sin(heading);
    return this.team.sim.floor.scan(this.machine.robot).map(([a, b]) => [x + c * a - s * b, y + s * a + c * b]);
  }

  /**
   * What the scanner sees, with the things in `before` that it saw earlier on this drive: [{ point, at }]. Without those the robot would turn back from
   * somebody, forget them once a rack hides them, and come again, for ever. What it can see to be gone is left out. The other robot
   * tells where it is, so that is not kept. Returns { points, known, hidden }, the last of which is how many it only remembers.
   */
  recall(before) {
    const points = this.scanRoom(), { time } = this.team.sim, [x, y] = this.machine.belief;
    const way = ([a, b]) => Math.atan2(b - y, a - x), off = ([a, b]) => Math.hypot(a - x, b - y);
    const rays = points.map((point) => [way(point), off(point)]);
    const isHidden = (point) => rays.some(([angle, length]) => Math.cos(angle - way(point)) > RAY && length < off(point) - 0.2);
    const old = before.filter(({ point, at }) => time - at < MEMORY && (off(point) > SCAN.range || isHidden(point)));
    const isRobot = (point) => this.others.some(({ machine: { belief } }) => Math.hypot(point[0] - belief[0], point[1] - belief[1]) < ROOM);
    const fresh = points.filter((point) => !this.isOnMap(point) && !isRobot(point)).map((point) => ({ point, at: time }));
    return { points: [...points, ...old.map(({ point }) => point)], known: [...old, ...fresh], hidden: old.length };
  }

  isBlocked(poses) {
    const [[x0, y0, turn0]] = poses;
    return this.scanRoom().some((point) => {
      const now = Math.hypot(point[0] - x0, point[1] - y0);
      if (now > 2.5 || this.isOnMap(point)) return false;
      return poses.some(([x, y, turn]) => {
        const then = Math.hypot(point[0] - x, point[1] - y);
        // Away from something that is too close already is fine, but not turning beside it.
        return then < ROOM && (then < now - 0.01 || Math.abs(turn - turn0) > 0.05);
      });
    });
  }

  showWay(stages, things) {
    this.drawWay({ drives: stages.filter(({ points }) => points[0].base).map(({ points }) => points.map(({ base }) => base)), things });
  }

  /** Draws the ways of `drives`, lists of [x, y, heading], and the `things` it drives around. Without any it only wipes the old ones off. */
  drawWay(way = { drives: [], things: [] }) {
    const { drives, things } = this.way = way;
    this.plans.clear();
    const line = (points, color) => {
      const drawn = new THREE.Line(
        new THREE.BufferGeometry().setFromPoints(points.map(([x, y]) => new THREE.Vector3(x, y, 0.012))), new THREE.LineBasicMaterial({ color }));
      drawn.layers.set(DRAWN);
      this.plans.add(drawn);
    };
    for (const drive of drives) line(drive, this.color);
    for (const { centre, yaw, half } of things) {
      const c = Math.cos(yaw), s = Math.sin(yaw), a = half[0] + 0.03, b = half[1] + 0.03;
      line([[-a, -b], [a, -b], [a, b], [-a, b], [-a, -b]].map(([u, v]) => [centre[0] + c * u - s * v, centre[1] + s * u + c * v]), 0xffb020);
    }
  }

  planDrive(pose, seen, scanned = []) {
    const [x, y] = this.machine.belief;
    return this.requestPlan({
      drive: pose, seen: scanned, 
      // On the last bit it goes by the tags of the rack, as that may stand a little off the map.
      locate: Math.hypot(pose[0] - x, pose[1] - y) > LONG, robots: this.others.map(({ machine }) => machine.belief), others: this.othersThan(null, seen) });
  }

  /** Goes straight back from something that is too close to turn beside it, forwards if it is behind. */
  async backOff(seen) {
    const [x, y, heading] = this.machine.belief;
    const near = this.scanRoom().filter((point) => !this.isOnMap(point)).map(([px, py]) => [px - x, py - y])
      .sort((a, b) => Math.hypot(...a) - Math.hypot(...b))[0];
    const room = near ? Math.hypot(...near) : Infinity;
    if (room > ROOM + 0.05) return;
    const way = (near[0] * Math.cos(heading) + near[1] * Math.sin(heading) > 0 ? -1 : 1) * Math.max(0.1, ROOM + 0.1 - room);
    try {
      await this.machine.play((await this.planDrive([x + way * Math.cos(heading), y + way * Math.sin(heading), heading], seen)).stages);
    } catch (e) {
      console.warn('No room to back off:', e.message);
    }
  }

  /**
   * The first part of a way, up to where the robot should check where it is, or null if it can go on to the end. The wheels
   * slip, so after a turn it may miss the next corner if the way there is long.
   */
  firstLeg(points) {
    const poses = points.map(({ base }) => base);
    const moved = (i) => Math.hypot(poses[i][0] - poses[i - 1][0], poses[i][1] - poses[i - 1][1]) > 1e-4;
    for (let i = 1; i < poses.length;) {
      const from = i, straight = moved(i);
      while (i < poses.length && moved(i) === straight) i += 1;
      if (!straight) continue;
      const [x0, y0, before] = poses[from - 1], [x, y] = poses[i - 1];
      if (Math.hypot(x - x0, y - y0) < LONG) continue;
      const end = Math.abs(before - poses[0][2]) > TURNED || from > 1 && Math.hypot(x0 - poses[0][0], y0 - poses[0][1]) > 0.01 ? from : i;
      return end < points.length ? points.slice(0, end) : null;
    }
    return null;
  }

  /** Drives to a base pose, around what is in the way. Resolves to false if stopped. */
  async driveTo(pose, seen) {
    const doing = this.text;
    for (let waited = 0, known = []; ;) {
      let trouble = null;
      const now = this.recall(known);
      known = now.known;
      try {
        const { stages, things, base } = await this.planDrive(pose, seen, now.points);
        if (this.stopped) return false;
        this.machine.belief = base;
        const drive = stages.at(-1), leg = this.firstLeg(drive.points);
        this.showWay(stages, things);
        this.say(things.length && waited ? 'Driving around what is in the way…' : doing);
        this.showStages(stages);
        this.firstStage = 0;
        const end = await this.machine.play(leg ? [...stages.slice(0, -1), { ...drive, points: leg }] : stages);
        if (this.stopped || end === 'stopped') return false;
        if (end === 'finished' && leg) continue;
        if (end === 'finished') return true;
        this.say('Something is in the way. Looking for another way…');
        await this.backOff(seen);
        if (this.stopped) return false;
        waited += 1;
      } catch (e) {
        if (e.target !== 'floor') throw e;
        known = [];
        if (now.hidden) continue;  // what it remembers may have gone
        this.showWay([], e.things);
        trouble = e;
      }
      // With a book in the gripper it waits on, since it could do nothing else with its hand full. There is always Stop.
      if (waited > PATIENCE && !this.machine.held) throw problem(trouble?.message ?? 'Something stays in the way of the robot.');
      if (!trouble) continue;
      this.say(`${trouble.message} Waiting for it to go away…`);
      // It may be the other robot, which then has to drive first.
      if (this.others.some(({ queued }) => queued)) this.team.driving = null;
      if (!await this.pause(1) || !await this.startDriving()) return false;
      waited += 1;
    }
  }

  /** Drives to the parking place `name` and makes sure by its tags that it stands there. Resolves to false if stopped. */
  async park(name, seen) {
    this.leave();
    // The arm may be in front of the camera on the base.
    if (!this.isHome() && !this.machine.held && !await this.goHome(seen)) return false;
    if (!await this.claim(name)) return false;
    return this.inTraffic(() => this.driveAndPark(name, seen));
  }

  async driveAndPark(name, seen) {
    const goal = this.cell.parking.find((at) => at.name === name), title = titleOf(name);
    let at = await this.findPlace(name);
    for (let tries = 0; tries < 4; tries++) {
      if (at === name && this.isNear(goal)) return !this.stopped;
      this.say(tries ? `Not parked well at the ${title}. Trying again…` : `Driving to the ${title}…`);
      const x = goal.x - APPROACH * Math.cos(goal.turn), y = goal.y - APPROACH * Math.sin(goal.turn);
      at = null;
      for (let looks = 0; at !== name; looks++) {
        if (looks === 9) throw problem(`The camera on the base does not find the tags of the ${title}.`);
        if (looks) this.say(`Looking around for the tags of the ${title}…`);
        if (!await this.driveTo([x, y, goal.turn + looks * Math.PI / 4], seen)) return false;
        at = await this.findPlace(name);
      }
      this.say(`Parking at the ${title}…`);
      if (!await this.driveTo([goal.x, goal.y, goal.turn], seen)) return false;
      at = await this.findPlace(name);
    }
    if (at === name && this.isNear(goal)) return !this.stopped;
    throw new Error(`The robot could not park at the ${title}.`);
  }

  // --- moving books ---------------------------------------------------------------

  /**
   * What is known of the books on the tables. If the robot is parked at one and something may have changed there, it first
   * looks at all of it with the camera on its gripper. Where a book is follows from where the arm is, so it is right for the arm
   * even if the robot is not quite where it thinks.
   */
  async survey() {
    const { team, cameras, place: table } = this;
    if (table === null || !this.cell.isTable(table) || this.steady !== table || this.isFresh || this.machine.held) return team.seenOnTables();
    this.say(`Looking at the ${table}…`);
    const { stages } = await this.requestPlan({ look: table, others: this.othersThan(null, team.seenOnTables()) });
    if (this.stopped) return team.seenOnTables();
    this.showStages(stages);
    const found = new Map();
    this.glimpses = [];
    this.over = table;
    try {
      for (let i = 0; i < stages.length; i++) {
        if (!await this.play(stages, i, i + 1)) return team.seenOnTables();
        for (const book of await this.look(cameras.wrist)) {
          const { on_table: isGood, size } = found.get(book.id) ?? { size: 0 };
          // Of two looks the better one counts.
          if (!found.has(book.id) || (book.on_table === isGood ? book.size > size : book.on_table)) found.set(book.id, book);
        }
      }
    } finally {
      this.over = null;
    }
    team.noteTable(table, [...found.values()]);
    this.isFresh = true;
    return team.seenOnTables();
  }

  /** Parks at the table `name`, if it is not there already, and looks at it. Resolves to false if stopped. */
  async visit(name) {
    if (this.steady !== name) {
      if (!await this.park(name, this.team.seenOnTables())) return false;
      this.steady = name;
    }
    await this.survey();
    return !this.stopped;
  }

  /** Looks for book `id` on the tables, first where the list has it: there also under others, if it is to `dig`. Resolves to false if stopped. */
  async search(id, dig, everywhere) {
    const { team } = this, first = team.rackOf(id), canAsk = !everywhere && team.solver?.canHelp(id);
    const order = this.cell.tables.map(({ name }) => name).sort((a, b) => (b === first) - (a === first));
    for (const name of order) {
      if (!await this.visit(name)) return false;
      if (dig && name === first && !team.tabled.get(id)?.seen?.on_table && !await this.uncover(id)) return false;
      if (team.tabled.get(id)?.seen) break;
      // Instead of looking everywhere it can find out what there is to see where the book was.
      if (canAsk && name === first && team.isShrouded(id)) throw problem(`${team.nameOf(id)} is not in sight on the ${name}, where it lay before.`, { unseen: true });
    }
    return true;
  }

  /**
   * Looks for book `id` under the others on the table where the list has it, and sets those aside on that table. Begins with the pile where it was last seen.
   * Resolves to false if stopped.
   */
  async uncover(id) {
    const { team } = this, { table } = team.tabled.get(id) ?? {};
    if (!table) return true;
    const searched = [];  // places of piles that do not hide it
    for (let pile = null; ;) {
      if (!await this.visit(table)) return false;
      const { seen: own, last } = team.tabled.get(id) ?? {};
      if (own?.on_table) return true;
      if (team.isShrouded(id)) return true;  // it is not under a book
      // Its edge may be in sight under the others. Then where it seems to be is only roughly right.
      const near = own ?? last;
      const covers = team.seenOnTables().filter((d) => d.table === table && d.flat && d.on_table && d.on_pile && !searched.some((at) => distance(at, d) < SAME_PILE));
      let cover = pile && covers.find((d) => distance(pile, d) < SAME_PILE);
      if (pile && !cover) {
        searched.push(pile);
        pile = null;
        continue;
      }
      cover ??= covers.filter((d) => !own || distance(spotOf(own), d) < PEEKING)
        .sort((a, b) => (near ? distance(spotOf(near), a) - distance(spotOf(near), b) : 0))[0];
      if (!cover) return true;
      pile ??= spotOf(cover);
      const seen = team.seenOnTables().filter((d) => d.id !== cover.id), choose = (on) => this.standingPlaces([...on, cover], true, table);
      const where = () => `Setting ${team.nameOf(cover.id)} aside, to look for ${team.nameOf(id)}.`;
      if (!await this.standUp(cover, choose, where, seen)) return false;
    }
  }

  /** Stands up a `book` that lies on a table, like `carry`. If it fits nowhere, makes room instead. Resolves to false if stopped. */
  async standUp(book, choose, where, seen) {
    if (choose(seen).length) {
      try {
        return Boolean(await this.carry(book.id, { ...placeOf(book), table: book.table }, choose, place, where, seen));
      } catch (e) {
        if (e.target !== 'put' || this.machine.held) throw e;
      }
    }
    return this.makeRoom(book.table, spotOf(book));
  }

  /** Lays down a book that stands on the `table`, so that another one can stand there, but not on the pile at `keep`. Resolves to false if stopped. */
  async makeRoom(table, keep) {
    const { team } = this, seen = team.seenOnTables();
    for (const book of seen.filter((d) => d.table === table && d.on_table && !d.flat)) {
      const others = seen.filter((d) => d.id !== book.id);
      const choose = (on) => this.lyingPlaces(on, team.thicknessOf(book.id), table).filter((spot) => distance(spot, { position: [keep.x, keep.y] }) > SAME_PILE);
      if (!choose(others).length) continue;
      const where = () => `Laying ${team.nameOf(book.id)} down to make room.`;
      try {
        return Boolean(await this.carry(book.id, { ...placeOf(book), table }, choose, (target) => ({ ...place(target), flat: 'any' }), where, others));
      } catch (e) {
        if (!e.noMotion || this.machine.held) throw e;  // otherwise try the next book
      }
    }
    throw problem(`The arm cannot stand that book up, and there is nothing on the ${table} that it could lay down to make room.`, { noMotion: true });
  }

  /** Free slots, best first: a rack where no other robot works, the emptiest one, then the shelves and places that are easiest to see. */
  freeSlots(only) {
    const { shelved, reserved, unclear } = this.team;
    const filled = (rack) => [...shelved.keys()].filter((i) => this.cell.slots[i].rack === rack).length;
    const costs = Object.fromEntries(this.cell.rack.sides.map(({ name }) => [name, filled(name) * 100 + this.isTaken(name) * 10000]));
    const cost = ({ rack, shelf, place: at }) => costs[rack] + SHELF_ORDER.indexOf(shelf) * 10 + PLACE_ORDER.indexOf(at);
    return this.cell.slots.map((slot, i) => ({ ...slot, i }))
      .filter((slot) => !shelved.has(slot.i) && !unclear.has(slot.i) && (reserved.get(slot.i) ?? this) === this && (!only || slot.rack === only))
      .sort((a, b) => cost(a) - cost(b));
  }

  /** Puts places on the tables in order: first where the robot is, last where the other one is. Only those on the table `only`, if given, else none where people read. */
  byTable(all, only) {
    const hidden = this.team.hiddenSpots(), places = all.filter((spot) => hidden.every((at) => distance(spot, at) > PILE_GAP));
    const cost = ({ table }) => (table === this.place ? 0 : this.isTaken(table) ? 2 : 1);
    return places.filter(({ table }) => (only ? table === only : !this.cell.isForReading(table))).sort((a, b) => cost(a) - cost(b));
  }

  /** Free places for a standing book, on any table or `only` on one. With `roomy`, those furthest from everything come first. */
  standingPlaces(seen, roomy, only) {
    const room = (spot) => Math.min(1, ...seen.map((book) => distance(spot, book) - (book.flat ? 0.05 : 0)));
    const free = this.cell.spots.filter((spot) => room(spot) > SPOT_GAP);
    return this.byTable(roomy ? free.sort((a, b) => room(b) - room(a)) : free, only);
  }

  /** Where a book of this thickness can lie: on low piles first, then where a new pile can start, then on higher piles. */
  lyingPlaces(seen, thickness, only) {
    const { table: { top }, piles, pileSpots } = this.cell;
    const tops = seen.filter((book) => book.flat && book.on_table)
      .map((book) => ({ book, height: book.position[2] + book.thickness / 2 - top }))
      .filter(({ height }) => height + thickness <= piles.height)
      // The height is measured to a few mm, so the book is let go a little above it.
      .map(({ book, height }) => ({
        x: book.position[0], y: book.position[1], z: top + height + PILE_LIFT + thickness / 2, turn: book.yaw, table: book.table,
        cost: height < NICE_PILE ? 0 : 1 + height }));
    const starts = pileSpots.filter((spot) => seen.every((book) => distance(spot, book) > PILE_GAP))
      .map((spot) => ({ ...spot, z: top + thickness / 2, cost: 1 }));
    return this.byTable([...tops, ...starts].sort((a, b) => a.cost - b.cost), only);
  }

  /** The first of `targets` for which `plan` finds a motion: { target, stages, hold }. */
  async firstPossible(targets, plan) {
    for (const left = targets.slice(0, MOST_PLACES); ;) {
      const target = left.shift();
      try {
        return { target, ...await plan(target) };
      } catch (e) {
        if (e.target !== 'put' || !left.length) throw e;  // otherwise try the next place
      }
    }
  }

  /**
   * Makes one move of book `id` to the first place of `choose(books seen)` that the arm can reach, driving there if need be.
   * Leaves the arm where it let go of the book. Resolves to that place, or null if stopped. Throws with a message if it cannot.
   */
  async carry(id, take, choose, toPut, where, seen) {
    const { team, cell, machine, cameras } = this;
    try {
      return await this.carryOnce(id, take, choose, toPut, where, seen, { team, cell, machine, cameras });
    } finally {
      this.moving = null;
      for (const [slot, worker] of team.reserved) if (worker === this) team.reserved.delete(slot);
    }
  }

  async carryOnce(id, take, choose, toPut, where, seen, { team, cell, machine, cameras }) {
    const name = team.nameOf(id), fromTray = take.tray !== undefined;
    const placeName = ({ i, slot = i, table }) => (slot === undefined ? table : cell.slots[slot].rack);
    const reserve = ({ i }) => { if (i !== undefined) team.reserved.set(i, this); };  // so that the other robot does not fill it
    const forget = () => {
      team.forget(id);
      if (take.table) team.tabled.set(id, { table: take.table, seen: null });  // should it be put back there by hand
    };
    this.clearStages();
    let targets = choose(seen);
    reserve(targets[0]);
    const station = placeName(fromTray ? targets[0] : take);
    if (this.steady !== station) {
      if (!await this.park(station, seen)) return null;
      this.steady = station;
      // The other robot may have been busy meanwhile, and somebody at the table.
      seen = (await this.survey()).filter((book) => book.id !== id);
      if (this.stopped) return null;
      targets = choose(seen);
    }
    if (fromTray) targets = targets.filter((at) => placeName(at) === station);
    if (!targets.length) throw new Error(`There is no free place for ${name} any more.`);
    this.say(`Planning for ${name}…`);
    let others = this.othersThan(id, seen);
    const crooked = take.flat && seen.find((book) => book.id !== null && book.id === this.leaning && book.flat);
    if (crooked) others = this.othersThan(id, seen.filter((book) => book !== crooked));
    const leaning = crooked ? { leaning: placeOf(crooked) } : {};
    let { target, stages, hold, flat } = await this.firstPossible(targets, (at) => this.requestPlan({ take, put: toPut(at), others, ...leaning }));
    if (this.stopped) return null;
    reserve(target);
    this.showStages(stages);
    this.say(where(target));

    const byFingers = stages.some((stage) => stage.gripper === 'close');
    // What is under a book comes to light when the cup takes it. Where a book lands has to be seen.
    if (!byFingers || target.table) this.isFresh = false;
    const grip = stages.findIndex((stage) => stage.name === 'reach');
    if (!await this.play(stages, 0, grip)) return null;
    if (byFingers) {
      const { isThere, seen: ahead } = await this.check(id, take);
      if (!isThere) {
        forget();
        const other = ahead[0] ? `${team.nameOf(ahead[0].id)} instead of ${name}` : `no book where ${name} should be`;
        await this.goHome(seen);
        throw problem(`The gripper's camera sees ${other}. Take stock to correct the list.`);
      }
    }
    if (take.flat) this.taken = take;
    if (!await this.play(stages, grip, grip + 1)) {
      if (machine.held) forget();
      return null;
    }
    if (!machine.held) {
      this.isFresh = false;
      await this.goHome(seen);
      throw problem(`The gripper could not get hold of ${name}.`);
    }
    forget();
    this.moving = id;

    let next = grip + 1;
    if (hold !== null) {
      // The rest is planned once the robot has parked and measured where it stands.
      if (!await this.play(stages, next)) return null;
      const goal = placeName(target);
      if (!await this.park(goal, seen)) return null;
      this.steady = goal;
      seen = team.seenOnTables().filter((book) => book.id !== id);  // with a book in the gripper it cannot look again
      others = this.othersThan(id, seen);
      const there = choose(seen).filter((at) => placeName(at) === goal);
      const same = there.findIndex((at) => at.i !== undefined && at.i === target.i);
      if (same > 0) there.unshift(...there.splice(same, 1));
      if (!there.length) throw new Error(`There is no free place for ${name} any more.`);
      ({ target, stages, flat } = await this.firstPossible(there, (at) => this.requestPlan({ hold, put: { ...toPut(at), thickness: team.thicknessOf(id) }, others })));
      if (this.stopped) return null;
      this.showStages(stages);
      this.say(where(target));
      next = 0;
    }
    const backedOff = stages.findIndex((stage) => stage.name === 'retreat') + 1;
    const enlist = () => {
      team.forget(id);
      this.moving = null;
      if (target.i !== undefined) team.shelved.set(target.i, id);
      else if (target.tray !== undefined) this.trayed.set(target.tray, id);
      else {
        // Until it looks again, this is where the book should be.
        const { x, y, z, turn, table } = target;
        team.tabled.set(id, { table, seen: { id, position: [x, y, z], yaw: turn, flat: flat ?? null, thickness: team.thicknessOf(id), table, on_table: true } });
      }
    };
    if (!await this.play(stages, next, backedOff)) {
      if (!machine.held) enlist();  // stopped after it had let go
      return null;
    }
    const placed = !byFingers || (await this.check(id, target)).isThere;
    if (placed) enlist();
    if (!placed) throw problem(`The gripper's camera does not see ${name} where it was put down.`);
    return target;
  }

  /**
   * Takes book `id` `to` the "racks" (if given, to this `rack` or `slot`), a table, given by its name or as "table" for any, or its "tray", in several moves: only
   * a standing book fits in a rack or on the tray, and only a standing one can be laid down. On the way to a table it rides on the tray, so that
   * the robot has its gripper free to look at the table first. Unless told not to `dig`, it looks for the book under others too.
   * Resolves to where it is now, or null if stopped.
   */
  async moveOnce(id, to, { rack = this.team.rack, slot: only, dig = true, everywhere = false } = {}) {
    const { team } = this;
    const name = team.nameOf(id), piling = team.isPiling;
    const toTable = to !== 'racks' && to !== 'tray', goal = this.cell.isTable(to) ? to : '';
    const room = () => {
      if (to === 'tray') return this.freeTray();
      const free = this.freeSlots(only === undefined ? rack : '').filter(({ i }) => only === undefined || i === only);
      // From the tray first to the rack where the robot is.
      return this.trayWith(id) === undefined ? free : free.sort((a, b) => (b.rack === this.landmark) - (a.rack === this.landmark));
    };
    const full = to === 'tray' ? 'The tray is full.' : rack ? `The ${rack} rack is full.` : 'The racks are full.';
    if (!toTable && !room().length) throw new Error(full);
    if (!team.isStored(id) && !await this.search(id, dig, everywhere)) return null;
    for (let moves = 0; moves < 7; moves++) {
      const seen = await this.survey();
      if (this.stopped) return null;
      const slot = team.slotWith(id), tray = this.trayWith(id);
      const others = seen.filter((d) => d.id !== id);
      const book = team.isStored(id) ? null : seen.find((d) => d.id === id);
      if (book !== null) {
        if (!book) throw Object.assign(new Error(`${name} is not in sight on the tables${dig ? `, nor under the books on the ${team.rackOf(id)}. Take stock finds it if it is in a rack` : ''}.`), { unseen: true, isVisual: true });
        if (!book.on_table) throw problem(`${name} is neither standing nor lying flat on a table.`);
        if (toTable && Boolean(book.flat) === piling && (!goal || book.table === goal)) return book.table;
      }
      const isMoving = book && goal && book.table !== goal;  // to another table
      const take = book ? { ...placeOf(book), table: book.table } : { ...(tray === undefined ? { slot } : { tray }), thickness: team.thicknessOf(id) };
      let choose, toPut, where;
      if (book?.flat) {
        const places = (on) => this.standingPlaces(book.on_pile ? [...on, book] : on, !toTable, book.table);
        if (!await this.standUp(book, places, () => `Standing ${name} up.`, others)) return null;
        continue;
      } else if (to === 'tray' || (toTable && tray === undefined && (!book || isMoving) && this.freeTray().length)) {
        [choose, toPut, where] = [() => this.freeTray(), (target) => target, () => `Taking ${name} to the tray.`];
      } else if (to === 'racks') {
        [choose, toPut, where] = [room, ({ i }) => ({ slot: i }), (target) => `Taking ${name} to the ${describe(target)}.`];
      } else if (book && !isMoving) {
        [choose, toPut, where] = [(on) => this.lyingPlaces(on, team.thicknessOf(id), book.table), (target) => ({ ...place(target), flat: 'any' }), () => `Laying ${name} down.`];
      } else {
        [choose, toPut, where] = [(on) => this.standingPlaces(on, piling, goal), place, (target) => `Taking ${name} to the ${target.table}.`];
      }
      if (!choose(others).length) throw new Error(!toTable ? full : `There is no free place on the ${goal || 'tables'}.`);
      const target = await this.carry(id, take, choose, toPut, where, others);
      if (!target) return null;
      if (target.i !== undefined) return describe(target);
      if (to === 'tray' && target.tray !== undefined) return 'the tray';
    }
    throw new Error(`${name} did not end up where it should.`);
  }

  /** Like `moveOnce`. If something is wrong there, it has somebody clever look at it, and tries again. Unless `patient`, that is also if the arm just does not get there, or the book is not in sight. */
  async move(id, to, { patient = false, ...options } = {}) {
    const { solver } = this.team;
    let found = null;
    for (;;) {
      try {
        const where = await this.moveOnce(id, to, { ...options, everywhere: found?.everywhere });
        if (found) solver.close(found, where === null ? 'stopped' : 'solved');
        return where;
      } catch (e) {
        const canWait = patient && (e.noMotion || e.unseen) && !found;
        if (!e.isVisual || canWait || this.machine.held || this.stopped || !(found || solver?.canHelp(id))) {
          if (found) solver.close(found, this.stopped ? 'stopped' : 'failed');
          throw e;
        }
        found ??= solver.open(id, to, e);
        if (await solver.help(this, found, e) === 'again') continue;
        solver.close(found, this.stopped ? 'stopped' : 'failed');
        if (this.stopped) return null;
        throw found.steps.length ? new Error(`${e.message} ${found.steps.at(-1).wrong}`) : e;
      }
    }
  }

  /** Puts the book it holds on its tray, or if that is full into a rack, wherever the arm is with it. One at the suction cup it puts on the table. */
  async putAway() {
    const { team, machine, cell } = this, { book: { id, thickness }, pose } = machine.held;
    const name = team.nameOf(id), grasp = pose.elements.map((v) => Math.round(v * 1e6) / 1e6), seen = team.seenOnTables().filter((book) => book.id !== id);
    const plan = (put) => this.requestPlan({ grasp, thickness, put: put && { ...put, thickness }, others: this.othersThan(id, seen) });
    this.clearStages();
    this.say(`Planning for ${name}…`);
    let choices = this.freeTray().map(({ tray }) => ({ put: { tray } }));
    if (machine.sucking) {
      const table = this.place ?? cell.tableAt({ x: machine.belief[0], y: machine.belief[1] });
      choices = [
        ...this.standingPlaces(seen, true, table).slice(0, 6).map((spot) => ({ put: place(spot), spot })),
        ...this.lyingPlaces(seen, thickness, table).slice(0, 6).map((spot) => ({ put: { ...place(spot), flat: 'any' }, spot }))];
    } else if (!choices.length) {
      const [slot] = this.freeSlots();
      if (!slot) throw new Error(`There is no place for ${name} any more.`);
      const { stages } = await plan();
      this.showStages(stages);
      if (this.stopped || !await this.play(stages) || !await this.park(slot.rack, seen)) return;
      this.steady = slot.rack;
      choices = this.freeSlots(slot.rack).slice(0, 6).map(({ i }) => ({ put: { slot: i } }));
    }
    for (const { put, spot } of choices) {
      let stages, flat;
      try {
        ({ stages, flat } = await plan(put));
      } catch (e) {
        if (!e.noMotion) throw e;
        continue;  // try the next place
      }
      if (this.stopped) return;
      this.showStages(stages);
      this.say(`Putting ${name} away.`);
      this.moving = id;
      this.isFresh = false;
      await this.play(stages, 0, stages.findIndex((stage) => stage.name === 'retreat') + 1);
      if (!machine.held) {
        team.forget(id);
        if (put.tray !== undefined) this.trayed.set(put.tray, id);
        else if (put.slot !== undefined) team.shelved.set(put.slot, id);
        else team.tabled.set(id, { table: spot.table, seen: { id, position: put.position, yaw: put.yaw, flat: flat ?? null, thickness, table: spot.table, on_table: true } });
      }
      this.moving = null;
      return;
    }
    throw new Error(`There is no place where the arm can put ${name} down.`);
  }

  /** Looks at the table `name`, or passes the gripper's camera along the shelves of that rack, and corrects the list of books. Resolves to false if stopped. */
  async checkRack(name) {
    const { team, cameras } = this;
    this.clearStages();
    if (this.cell.isTable(name)) return this.visit(name);
    const seen = team.seenOnTables();
    if (!await this.fold() || !await this.park(name, seen)) return false;
    this.say(`Looking at the books in the ${name} rack…`);
    const { stages } = await this.requestPlan({ scan: name, others: this.othersThan(null, seen) });
    if (this.stopped) return false;
    this.showStages(stages);
    const inView = new Set(), unclear = new Set(), found = new Map();  // slot index -> book id
    for (let i = 0; i < stages.length; i++) {
      if (!await this.play(stages, i, i + 1)) return false;
      if (stages[i].name !== 'look') continue;
      for (const { id, slot } of await this.look(cameras.wrist)) if (slot !== undefined) found.set(slot, id);
      for (const slot of cameras.wrist.slots) inView.add(slot);
      for (const slot of cameras.wrist.unclear) unclear.add(slot);
    }
    for (const slot of inView) team.shelved.delete(slot);
    for (const [slot, id] of found) {
      team.forget(id);  // it is not where the list had it
      team.shelved.set(slot, id);
    }
    for (const slot of [...inView, ...found.keys()]) team.unclear.delete(slot);
    for (const slot of unclear) if (!inView.has(slot) && !team.shelved.has(slot)) team.unclear.add(slot);
    return true;
  }
}
