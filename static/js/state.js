// What outlives a restart of the room or a reload of the page: where everything is, what the robots know and do, and how the page is laid out.
// The server keeps it, see /api/state.
import * as THREE from 'three';
import RAPIER from 'rapier';

const EVERY = 1000;  // ms between looks at whether something has changed
const ADDRESS = '/api/state';

const round = (values) => [...values].map((v) => Math.round(v * 1e6) / 1e6);

/** A short number for a map, by which a room saved with another one is told. */
export function markOf(text) {
  let mark = 0;
  for (let i = 0; i < text.length; i++) mark = (mark * 31 + text.charCodeAt(i)) | 0;
  return mark;
}

/** What the server has kept: { room, page }, each of them only if it was saved before. */
export async function loadState() {
  try {
    const response = await fetch(ADDRESS);
    return response.ok ? await response.json() : {};
  } catch {
    return {};
  }
}

/** Saves what the functions `parts` return, { room, page }, whenever it has changed. It takes the `key` of the room to save that. */
export function keepState(parts, key) {
  const address = key ? `${ADDRESS}?key=${encodeURIComponent(key)}` : ADDRESS;
  const saved = Object.fromEntries(Object.entries(parts).map(([name, take]) => [name, JSON.stringify(take())]));
  let isBusy = false;
  const changes = () => Object.entries(parts).map(([name, take]) => [name, JSON.stringify(take())]).filter(([name, text]) => text !== saved[name]);
  const bodyOf = (changed) => `{${changed.map(([name, text]) => `"${name}":${text}`).join()}}`;
  setInterval(async () => {
    if (isBusy) return;
    const changed = changes();
    if (!changed.length) return;
    isBusy = true;
    try {
      const { ok } = await fetch(address, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: bodyOf(changed) });
      if (ok) for (const [name, text] of changed) saved[name] = text;
    } catch {
      // The server is away. It gets this the next time.
    } finally {
      isBusy = false;
    }
  }, EVERY);
  window.addEventListener('pagehide', () => {
    const changed = changes();
    if (!changed.length) return;
    navigator.sendBeacon(address, new Blob([bodyOf(changed)], { type: 'application/json' }));
    for (const [name, text] of changed) saved[name] = text;  // the browser may show this same page again
  });
}

/** All about the room that a reload would lose. */
export function saveRoom(sim, team) {
  return {
    map: sim.cell.mark,
    racks: sim.cell.realSides,
    jobs: team.pending,
    books: sim.books.map(({ object: { position, quaternion } }) => round([...position, ...quaternion])),
    peeled: sim.books.filter((book) => book.isPeeled).map(({ id }) => id),
    parcels: sim.parcels.map(({ object: { position, quaternion } }) => round([...position, ...quaternion])),
    things: sim.floor.things.map(({ person, x, y, turn, half, radius, from, to }) => ({ person, x, y, turn, half, radius, from, to })),
    robots: team.workers.map(({ machine, trayed, landmark, moving, taken }) => ({
      pose: round(machine.robot.pose), belief: round(machine.belief), angles: round(machine.robot.angles), grip: machine.robot.grip,
      closed: machine.gripperClosed, sucking: Boolean(machine.sucking),
      held: machine.held && { id: machine.held.book.id, pose: round(machine.held.pose.elements) },
      riding: [...machine.riding].map(([{ id }, pose]) => ({ id, pose: round(pose.elements) })),
      trayed: [...trayed], landmark, moving, taken,
    })),
    selected: team.selected.index,
    choices: { rack: team.rack, table: team.table, isPiling: team.isPiling },
    library: team.library.save(),
    solving: team.solver?.isOn ?? true,
    shelved: [...team.shelved],
    tabled: [...team.tabled],
  };
}

/** Whether a saved room is one of this map, with as many robots. */
export const fits = (room, mark, robots) => room?.map === mark && room.robots?.length === robots;

/** Puts everything back where it was. Nothing moves: the robots are as if somebody had stopped them there. */
export function restoreRoom(room, sim, team) {
  team.reset();
  const { books, cell, floor } = sim;
  const bookWith = (id) => books[id - 1];
  room.books.forEach(([x, y, z, ...turn], i) => {
    const { body } = books[i];
    body.setTranslation({ x, y, z }, true);
    body.setRotation(new THREE.Quaternion(...turn).normalize(), true);
    books[i].halt();
    books[i].sync();
  });
  for (const id of room.peeled ?? []) bookWith(id).isPeeled = true;
  for (const parcel of room.parcels ?? []) sim.addParcel(parcel);
  if (team.solver) team.solver.isOn = room.solving ?? true;
  for (const thing of room.things) floor.add({ ...thing, waited: 0 });

  for (const [map, list] of [[team.shelved, room.shelved], [team.tabled, room.tabled]]) {
    map.clear();
    for (const [key, value] of list) map.set(key, value);
  }
  room.robots.forEach((saved, i) => {
    const worker = team.workers[i], { machine } = worker, { robot } = machine;
    robot.setBase(saved.pose);
    robot.setAngles(saved.angles);
    robot.setGrip(saved.grip);
    Object.assign(machine, { belief: saved.belief, gripperClosed: saved.closed, sucking: saved.sucking });
    for (const { id, pose } of saved.riding) {
      machine.riding.set(bookWith(id), new THREE.Matrix4().fromArray(pose));
      bookWith(id).body.setBodyType(RAPIER.RigidBodyType.KinematicPositionBased, true);
    }
    if (saved.held) {
      machine.held = { book: bookWith(saved.held.id), pose: new THREE.Matrix4().fromArray(saved.held.pose) };
      machine.held.book.body.setBodyType(RAPIER.RigidBodyType.KinematicPositionBased, true);
    }
    machine.moveLinks(true);
    for (const [tray, id] of saved.trayed) worker.trayed.set(tray, id);
    worker.landmark = saved.landmark;
    worker.taken = saved.taken ?? null;
  });

  // A robot that was moving a book had not yet, or no longer, the right place for it on the lists.
  room.robots.forEach(({ held, moving }, i) => {
    const worker = team.workers[i], { machine } = worker;
    if (held) {
      const table = team.tabled.get(held.id)?.table;
      team.forget(held.id);
      if (table) team.tabled.set(held.id, { table, seen: null });  // should it be put back there by hand
    } else if (moving !== null) {
      const book = bookWith(moving), slot = sim.slotOf(book), at = machine.robot.base.worldToLocal(book.object.position.clone());
      team.forget(moving);
      if (slot >= 0) team.shelved.set(slot, moving);
      else if (machine.riding.has(book)) worker.trayed.set(nearest(cell.traySlots, at), moving);
      else {
        // It was just let go, so the robot knows where that was, as well as it knows its own place.
        const [x, y, heading] = machine.belief, off = heading - machine.robot.pose[2], c = Math.cos(heading), s = Math.sin(heading);
        const table = cell.tableAt(book.object.position), position = [x + c * at.x - s * at.y, y + s * at.x + c * at.y, at.z];
        const isThere = at.z > cell.table.top;
        team.tabled.set(moving, { table, seen: isThere ? { id: moving, position, yaw: book.turn + off, flat: book.flat, thickness: book.thickness, table, on_table: true, on_pile: false } : null });
      }
    }
  });
  for (const worker of team.workers) worker.settle();
  team.select(team.workers[room.selected] ?? team.workers[0]);
  Object.assign(team, room.choices);
  if (room.library) team.library.restore(room.library);
}

/** The index of the place closest to a point. */
const nearest = (places, point) => places.map((place) => point.distanceTo(place)).reduce((best, d, i, all) => (d < all[best] ? i : best), 0);
