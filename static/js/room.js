// What the room looks like, both where it runs (host.js) and where it is shown (main.js).
import * as THREE from 'three';
import { loadRobot } from './robot.js';
import { createCameras } from './camera.js';
import { makeBase, makeBook, makeLandmarks, makeRack, makeSuctionCup, makeStool, makeTable, makeTray, makeWalls, standRack } from './cell.js';
import { Library, SEAT, seatsOf } from './library.js';
import { createSimulation } from './simulation.js';
import { Team } from './team.js';

export const PAINT = [{ shell: 0xe2e6ec, lines: 0x35c2ff }, { shell: 0xf2a65a, lines: 0xff9a3c }];  // of each robot, and of its way and outline
const DEGREES = 180 / Math.PI;

/** Fills the scene of `viewer`. `canvasOf(name, robot)` is for the pictures of the cameras, `hooks` is what a Team needs. Resolves to { sim, team, robots }. */
export async function furnish(viewer, cell, count, canvasOf, hooks) {
  const robots = await Promise.all(PAINT.slice(0, count).map(() => loadRobot(cell.robot.height)));
  const sim = await createSimulation(robots, cell);
  await Promise.all(sim.books.map(async (book) => {
    book.model = await makeBook(cell.book, book);
    book.object.add(book.model);
  }));
  viewer.scene.add(
    ...robots.map(({ base }) => base), ...cell.tables.map((at) => standRack(makeTable(cell.table), { angle: at.turn * DEGREES, position: [at.x, at.y] })),
    ...sim.books.map((book) => book.object), ...cell.realSides.map((side) => standRack(makeRack(cell), side)));
  // The main table has the first tags, then come the racks, then the other tables.
  const [first, ...more] = cell.tables.map((at) => {
    const { x, y } = cell.fromTable(at, { x: cell.table.x[0], y: 0, turn: 0 });
    return { angle: at.turn * DEGREES, position: [x, y], side: cell.landmarks.table };
  });
  const marked = [first, ...cell.realSides.map((side) => ({ ...side, side: cell.landmarks.rack })), ...more];
  viewer.scene.add(...await Promise.all(marked.map(async (at, i) => standRack(await makeLandmarks(cell.landmarks, i, at.side), at))));
  viewer.scene.add(sim.floor.group, sim.parcelGroup, makeWalls(cell), ...seatsOf(cell).map(({ x, y }) => {
    const stool = makeStool(SEAT);
    stool.position.set(x, y, 0);
    return stool;
  }));
  const cameras = await createCameras(viewer, robots, canvasOf);
  const team = new Team(sim, cell, cameras, PAINT.map(({ lines }) => lines), hooks);
  team.library = new Library(sim, team);
  robots.forEach((robot, i) => {
    const { model: chassis, wheels } = makeBase(cell.robot, cell.base, count > 1 ? i + 1 : 0, PAINT[i].shell);
    robot.base.add(chassis, makeTray(cell));
    robot.wheels = wheels;
    robot.tcp.add(makeSuctionCup(cell.suction));
  });
  return { sim, team, robots };
}
