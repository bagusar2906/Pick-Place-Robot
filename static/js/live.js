// How the room gets from the browser that runs it to the pages that show it.
//
// room -> pages   {"type": "room", "map", "racks", "robots"}   what it is made of
//                 {"type": "frame", "robots", "books", "parcels", "things", "people", "info"}   where everything is. All but the robots only if they have changed
//                 binary: the number of a robot, that of a camera in CAMERAS, and a JPEG picture
// page -> room    {"do", ...}, see host.js
// server          {"type": "host", "up", "trouble"}   whether there is a room
//                 {"type": "ai", "helper", "eyes", "uses"}   which AI there is, and what it does right now
import * as THREE from 'three';

export const CAMERAS = ['wrist', 'base'];
const RETRY = 1000;     // ms before the page connects again
const INFO_EVERY = 4;   // frames between looks at whether the robots know or do something else

const round = (values) => values.map((v) => Math.round(v * 1e5) / 1e5);

/** A connection to the room. `onMessage` gets what comes, `onLost` is called when it ends. Returns { send }, which tells whether that was possible. */
export function connect(query, onMessage, onLost) {
  let socket;
  const open = () => {
    socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/live${query}`);
    socket.binaryType = 'arraybuffer';
    socket.onmessage = ({ data }) => onMessage(typeof data === 'string' ? JSON.parse(data) : data);
    socket.onclose = () => { if (onLost() !== false) setTimeout(open, RETRY); };
  };
  open();
  return {
    send(message) {
      if (socket.readyState !== WebSocket.OPEN) return false;
      socket.send(message instanceof ArrayBuffer ? message : JSON.stringify(message));
      return true;
    },
  };
}

/** Makes the frames. */
export class Reporter {
  constructor(sim, team) {
    Object.assign(this, { sim, team });
    this.startAfresh();
  }

  /** The next frame has everything in it. */
  startAfresh() {
    this.books = this.sim.books.map(() => null);
    this.parcels = this.things = this.people = this.info = null;
    this.frames = 0;
  }

  /** `words` are those for the page to show as they are. */
  take(status, words) {
    const { sim, team } = this, frame = { type: 'frame' };
    frame.robots = team.workers.map(({ machine: { robot, belief } }) => ({ pose: round(robot.pose), belief: round(belief), angles: round(robot.angles), grip: robot.grip }));
    const books = [];
    sim.books.forEach(({ object: { position: p, quaternion: q } }, i) => {
      const now = [p.x, p.y, p.z, q.x, q.y, q.z, q.w], before = this.books[i];
      if (before && now.every((v, k) => Math.abs(v - before[k]) < 1e-5)) return;
      this.books[i] = now;
      books.push([i, ...round(now)]);
    });
    if (books.length) frame.books = books;
    const parcels = sim.parcels.map(({ object: { position, quaternion } }) => round([...position, ...quaternion])), lying = JSON.stringify(parcels);
    if (lying !== this.parcels) [frame.parcels, this.parcels] = [parcels, lying];
    const things = sim.floor.things.map(({ id, person, x, y, turn, half, radius }) => ({ id, person, x, y, turn, half, radius }));
    const text = JSON.stringify(things);
    if (text !== this.things) [frame.things, this.things] = [things, text];
    const { people } = team.library, those = JSON.stringify(people);
    if (those !== this.people) [frame.people, this.people] = [people, those];
    if (this.frames++ % INFO_EVERY === 0) {
      const info = infoOf(team, status, words), known = JSON.stringify(info);
      if (known !== this.info) [frame.info, this.info] = [info, known];
    }
    return frame;
  }
}

/** What the robots know and do, as far as the page shows it. */
function infoOf(team, status, words) {
  return {
    status, ...words, busy: team.busy, stopped: team.job.stopped, said: team.said, selected: team.selected.index,
    choices: { rack: team.rack, table: team.table, isPiling: team.isPiling },
    library: team.library.info,
    peeled: team.sim.books.filter((book) => book.isPeeled).map(({ id }) => id),
    queue: team.queue.map(({ name, kind, book }) => ({ name, kind, book })),
    shelved: [...team.shelved], tabled: [...team.tabled].map(([id, { table, seen }]) => [id, { table, seen }]),
    workers: team.workers.map(({ text, stages, stageAt, trayed, landmark, errand, way, machine }) => ({
      text, stages, stageAt, trayed: [...trayed], landmark, way, errand: errand && { book: errand.book, cancelled: errand.cancelled },
      closed: machine.gripperClosed, sucking: Boolean(machine.sucking), held: machine.held?.book.id ?? null, riding: [...machine.riding.keys()].map(({ id }) => id),
    })),
  };
}

/** Shows a frame in a room that does not run itself. */
export function show({ robots, books = [], parcels, things, people, info }, sim, team) {
  const { cell, floor } = sim, bookWith = (id) => sim.books[id - 1];
  robots.forEach(({ pose, belief, angles, grip }, i) => {
    const { machine } = team.workers[i], { robot } = machine;
    const jumps = Math.hypot(pose[0] - robot.pose[0], pose[1] - robot.pose[1]) > 0.2;
    robot.setBase(pose, jumps ? undefined : cell.base);
    robot.setAngles(angles);
    robot.setGrip(grip);
    machine.belief = belief;
  });
  for (const [i, x, y, z, ...turn] of books) {
    const { object } = sim.books[i];
    object.position.set(x, y, z);
    object.quaternion.set(...turn);
    object.updateMatrixWorld();
  }
  if (parcels) {
    sim.removeParcels();
    for (const parcel of parcels) sim.addParcel(parcel);
  }
  if (things) {
    for (const thing of [...floor.things]) if (!things.some(({ id }) => id === thing.id)) floor.remove(thing);
    for (const now of things) {
      const thing = floor.things.find(({ id }) => id === now.id);
      if (!thing) {
        floor.add({ ...now });
        continue;
      }
      thing.turn = now.turn;
      if (thing.person) floor.walk(thing, now.x, now.y);
      else floor.place(thing, now.x, now.y);
    }
  }
  if (people) team.library.showPeople(people);
  if (!info) return;
  team.library.showInfo(info.library);
  Object.assign(team, { busy: info.busy, job: { stopped: info.stopped }, said: info.said, queue: info.queue, shelved: new Map(info.shelved), tabled: new Map(info.tabled) }, info.choices);
  for (const book of sim.books) book.isPeeled = Boolean(info.peeled?.includes(book.id));
  info.workers.forEach(({ text, stages, stageAt, trayed, landmark, errand, way, closed, sucking, held, riding }, i) => {
    const worker = team.workers[i], { machine } = worker;
    Object.assign(worker, { text, stages, stageAt, trayed: new Map(trayed), landmark, errand });
    Object.assign(machine, {
      gripperClosed: closed, sucking, held: held && { book: bookWith(held), pose: new THREE.Matrix4() }, riding: new Map(riding.map((id) => [bookWith(id), null])),
    });
    if (JSON.stringify(way) !== JSON.stringify(worker.way)) worker.drawWay(way ?? undefined);
  });
}
