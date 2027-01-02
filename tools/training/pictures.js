// Takes pictures with the gripper's camera of racks in which the books stand in a random order, for take_pictures.py.
import * as THREE from 'three';
import { loadCell } from '/static/js/cell.js';
import { furnish } from '/static/js/room.js';
import { createViewer } from '/static/js/viewer.js';

const EMPTY = 0.12;                          // share of the places without a book
const ASTRAY = { along: 0.004, turn: 0.03 };  // m and radians by which a book is not quite in its place
const between = (low, high) => low + Math.random() * (high - low);

async function main() {
  const viewer = createViewer(document.getElementById('view'), { eye: [3.6, -2.8, 8.6], target: [-3.6, -0.3, 0.3], extent: 5, light: [1.1, -0.5, 1.7] });
  const cell = await loadCell({ map: NaN });
  // Here the racks are where the map has them. How far off the robot is comes with the views.
  const exact = { ...cell, realSides: cell.rack.sides, realSlots: cell.slots };
  const { sim, team } = await furnish(viewer, exact, 1, () => new OffscreenCanvas(1, 1), { say() {}, tell() {} });
  const { machine: { robot }, cameras: { wrist } } = team.workers[0];
  const lights = viewer.scene.children.filter((object) => object.isLight), strengths = lights.map(({ intensity }) => intensity);
  const sun = lights.find((light) => light.isDirectionalLight), noon = sun.position.clone();
  const away = new THREE.Vector3(0, 0, -50);

  await fetch('/training/books', { method: 'POST', body: JSON.stringify(sim.books.map(({ id, title, colorName, thickness }) => ({ id, title, color: colorName, thickness }))) });
  for (;;) {
    const job = await (await fetch('/training/job')).json();
    if (!job.views) break;
    const order = sim.books.map(({ id }) => id).sort(() => Math.random() - 0.5), places = {};
    for (const book of sim.books) book.object.position.copy(away);
    cell.slots.forEach((slot, i) => {
      if (Math.random() < EMPTY) return;
      const { object } = sim.books[order[i] - 1];
      object.position.set(slot.x + between(-1, 1) * ASTRAY.along, slot.y + between(-1, 1) * ASTRAY.along, slot.z);
      object.rotation.set(0, 0, slot.turn + between(-1, 1) * ASTRAY.turn);
      places[i] = order[i];
    });
    lights.forEach((light, i) => { light.intensity = strengths[i] * between(0.7, 1.3); });
    sun.position.copy(noon).add(new THREE.Vector3(between(-4, 4), between(-4, 4), 0));
    for (const { base, q, name } of job.views) {
      robot.setBase(base);
      robot.setAngles(q);
      viewer.scene.updateMatrixWorld(true);
      const body = await wrist.takePicture();
      await fetch(`/training/picture?name=${name}&places=${encodeURIComponent(JSON.stringify(places))}`, { method: 'POST', body });
    }
  }
  await fetch('/training/done', { method: 'POST' });
}

main().catch((e) => fetch('/training/done', { method: 'POST', body: e.stack }));
