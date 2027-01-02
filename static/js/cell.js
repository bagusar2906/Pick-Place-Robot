// The robot's surroundings: sizes and places from cell.json (the server reads it too), and their models.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { markOf } from './state.js';

const shadows = (mesh) => Object.assign(mesh, { castShadow: true, receiveShadow: true });
const box = (size, centre, material) => {
  const mesh = shadows(new THREE.Mesh(new THREE.BoxGeometry(...size), material));
  mesh.position.set(...centre);
  return mesh;
};

const RACK_SHIFT = 0.04, RACK_TURN = 2;  // m and degrees that a rack may stand off its place on the map

/** With a saved `room` the racks stand where they did then. */
export async function loadCell(room) {
  const text = await (await fetch('/static/assets/cell.json')).text();
  const cell = JSON.parse(text);
  cell.mark = markOf(text);
  const { rack, spots, table, tables, book } = cell;
  const radians = THREE.MathUtils.degToRad;

  /** Places in the racks, in the server's order: { rack, shelf, place, x, y, z, turn }. Places count from the left. */
  const slotsOf = (sides) => sides.flatMap(({ name, angle, position }) => {
    const turn = radians(angle), c = Math.cos(turn), s = Math.sin(turn);
    const d = rack.inset + book.length / 2;
    return rack.shelves.flatMap((top, shelf) => rack.columns.map((side, i) => ({
      rack: name, shelf: shelf + 1, place: rack.columns.length - i, turn,
      x: position[0] + c * d - s * side, y: position[1] + s * d + c * side, z: top + book.height / 2,
    })));
  });
  cell.slots = slotsOf(rack.sides);
  /** Where the racks and their slots really are. The robot is not told: cell.json is only its map. */
  const off = (most) => (2 * Math.random() - 1) * most;
  cell.realSides = room?.map === cell.mark ? room.racks : rack.sides.map(({ name, angle, position: [x, y] }) => (
    { name, angle: angle + off(RACK_TURN), position: [x + off(RACK_SHIFT), y + off(RACK_SHIFT)] }));
  cell.realSlots = slotsOf(cell.realSides);

  /** The tables, as the robot sees them from where it parks: { name, x, y, turn }. */
  cell.tables = tables.map(({ name, angle, parking: [x, y], reading = false }) => ({ name, x, y, turn: radians(angle), reading }));
  /** Whether people read at a table. Nothing is brought there unless somebody names it. */
  cell.isForReading = (name) => cell.tables.some((at) => at.name === name && at.reading);
  /** What the walls take up on the floor: { x, y, half }. They run along x or y. */
  const thick = cell.walls.thickness / 2;
  cell.wallPlaces = cell.walls.lines.map(([x0, y0, x1, y1]) => ({ x: (x0 + x1) / 2, y: (y0 + y1) / 2, half: [Math.abs(x1 - x0) / 2 + thick, Math.abs(y1 - y0) / 2 + thick] }));
  /** A place in the frame of a table, in the room. */
  cell.fromTable = ({ x, y, turn }, place) => {
    const c = Math.cos(turn), s = Math.sin(turn);
    return { ...place, x: x + c * place.x - s * place.y, y: y + s * place.x + c * place.y, turn: place.turn + turn };
  };
  const everyTable = (places) => cell.tables.flatMap((at) => places.map((place) => ({ ...cell.fromTable(at, place), table: at.name })));
  const middle = { x: (table.x[0] + table.x[1]) / 2, y: (table.y[0] + table.y[1]) / 2, turn: 0 };
  /** The middles of the tables. */
  cell.tableMiddles = everyTable([middle]);
  /** The name of the table closest to a place. */
  cell.tableAt = ({ x, y }) => cell.tableMiddles.reduce((a, b) => (Math.hypot(b.x - x, b.y - y) < Math.hypot(a.x - x, a.y - y) ? b : a)).table;
  cell.isTable = (name) => cell.tables.some((at) => at.name === name);

  /** Places on the tables, all facing the robot: the usual ones, then others for when those are taken. */
  const spot = (radius, angle) => (
    { x: radius * Math.cos(radians(angle)), y: radius * Math.sin(radians(angle)), z: table.top + book.height / 2, turn: radians(angle) });
  const onTable = spots.angles.map((angle) => spot(spots.radius, angle));
  for (const radius of [0.76, 0.84, 0.68]) for (let angle = -32; angle <= 32; angle += 4) onTable.push(spot(radius, angle));
  cell.spots = everyTable(onTable);

  /** Where the robot stops to work: at the tables and in front of each rack. */
  cell.parking = [...cell.tables, ...rack.sides.map(({ name, angle, position: [x, y] }) => {
    const turn = radians(angle);
    return { name, x: x - Math.cos(turn) * rack.parking, y: y - Math.sin(turn) * rack.parking, turn };
  })];

  /** Where each robot goes when it is in the way of the other one. */
  cell.waiting = cell.waiting.map(([x, y, angle]) => ({ x, y, turn: radians(angle) }));

  /** Whether two robots cannot be at both of these parking places at once, as their arms might touch. */
  cell.areClose = (one, other) => {
    const [a, b] = [one, other].map((name) => cell.parking.find((at) => at.name === name));
    return Math.hypot(a.x - b.x, a.y - b.y) < 2 * cell.base.folded_radius + 0.03;
  };

  /** Places on the robot's tray, in the frame of its base. */
  const { tray, base } = cell;
  cell.traySlots = tray.slots.map((x) => ({ x, y: 0, z: tray.top + book.height / 2, turn: radians(tray.angle) }));
  /** Boxes the tray is made of, as { size, centre } in the same frame. */
  const long = tray.x[1] - tray.x[0], wide = 2 * tray.half_width;
  cell.trayBoxes = [
    { size: [long, wide, tray.thickness], centre: [(tray.x[0] + tray.x[1]) / 2, 0, tray.top - tray.thickness / 2] },
    { size: [2 * tray.post[1], 2 * tray.post[1], tray.top - tray.thickness - base.top], centre: [tray.post[0], 0, (tray.top - tray.thickness + base.top) / 2] },
    ...tray.slots.slice(1).map((x, i) => (
      { size: [0.002, wide, tray.divider], centre: [(x + tray.slots[i]) / 2, 0, tray.top + tray.divider / 2] })),
  ];

  /** Where piles go. Books in them lie with the spine towards the robot. */
  cell.pileSpots = everyTable(cell.piles.angles.map((angle) => spot(cell.piles.radius, angle)));

  /** Boxes the racks are made of, as { rack index, size, centre } in the rack's frame: x leads into it, z is up. */
  const { width, depth, side, back, thickness } = rack;
  const height = rack.shelves.at(-1);
  cell.rackBoxes = [
    ...rack.shelves.map((top) => ({ size: [depth, width, thickness], centre: [depth / 2, 0, top - thickness / 2] })),
    ...[-1, 1].map((end) => ({ size: [depth, side, height], centre: [depth / 2, end * (width - side) / 2, height / 2] })),
    { size: [back, width, height], centre: [depth - back / 2, 0, height / 2] },
    { size: [0.02, width, rack.shelves[0]], centre: [0.03, 0, rack.shelves[0] / 2] },  // the plinth
  ];
  return cell;
}

/** Puts an object made in a rack's frame where that rack stands. */
export function standRack(object, { angle, position }) {
  object.position.set(...position, 0);
  object.rotation.z = THREE.MathUtils.degToRad(angle);
  return object;
}

/** A tileable picture of wood whose grain runs up. */
function woodGrain() {
  const canvas = new OffscreenCanvas(256, 512);
  const context = canvas.getContext('2d');
  context.fillStyle = '#a8703f';
  context.fillRect(0, 0, 256, 512);
  for (let i = 0; i < 170; i++) {
    const x = Math.random() * 256, sway = 2 + Math.random() * 5;
    context.strokeStyle = `rgba(${Math.random() < 0.7 ? '84, 46, 18' : '214, 160, 104'}, ${0.08 + Math.random() * 0.2})`;
    context.lineWidth = 0.5 + Math.random() * 2.5;
    for (const shift of [-256, 0, 256]) {
      context.beginPath();
      for (let y = 0; y <= 512; y += 16) context.lineTo(x + shift + sway * Math.sin((y / 512) * 2 * Math.PI + i), y);
      context.stroke();
    }
  }
  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  map.wrapS = map.wrapT = THREE.RepeatWrapping;
  map.anisotropy = 8;
  return map;
}

/** A wooden bookcase, from the boxes that loadCell made for it. */
export function makeRack({ rackBoxes }) {
  const wood = new THREE.MeshStandardMaterial({ map: woodGrain(), roughness: 0.6 });
  const model = new THREE.Group();
  for (const { size, centre } of rackBoxes) {
    const board = box(size.map((v) => v - 0.0005), centre, wood);
    // Every board is cut from another part of the wood, at the same scale.
    const { uv, normal } = board.geometry.attributes;
    const u0 = Math.random(), v0 = Math.random();
    for (let i = 0; i < uv.count; i++) {
      const along = Math.abs(normal.getX(i)) > 0.5 ? [size[2], size[1]] : Math.abs(normal.getY(i)) > 0.5 ? [size[0], size[2]] : [size[0], size[1]];
      uv.setXY(i, u0 + uv.getX(i) * along[0] / 0.35, v0 + uv.getY(i) * along[1] / 0.7);
    }
    model.add(board);
  }
  return model;
}

/** A frame around a whole bookcase and its books. `body` is the space inside, for finding out whether the mouse points there. */
export function makeHighlight({ rack: { width, depth, shelves }, book }) {
  const size = [depth + 0.04, width + 0.04, shelves.at(-1) + book.height + 0.02], middle = [depth / 2, 0, size[2] / 2], bar = 0.022;
  const model = new THREE.Group();
  const body = new THREE.Mesh(new THREE.BoxGeometry(...size), new THREE.MeshBasicMaterial({ color: 0xffd23f, transparent: true, opacity: 0.16, depthWrite: false }));
  body.position.set(...middle);
  model.add(body);
  const paint = new THREE.MeshBasicMaterial({ color: 0xffd23f });
  for (const along of [0, 1, 2]) {
    const [u, v] = [0, 1, 2].filter((axis) => axis !== along);
    for (const a of [-1, 1]) for (const b of [-1, 1]) {
      const lengths = [bar, bar, bar], centre = [...middle];
      lengths[along] += size[along];
      centre[u] += a * size[u] / 2;
      centre[v] += b * size[v] / 2;
      const edge = new THREE.Mesh(new THREE.BoxGeometry(...lengths), paint);
      edge.position.set(...centre);
      model.add(edge);
    }
  }
  return { model, body };
}

export function makeTable({ x: [x0, x1], y: [y0, y1], top, thickness }) {
  const wood = new THREE.MeshStandardMaterial({ color: 0xc8a477, roughness: 0.55 });
  const steel = new THREE.MeshStandardMaterial({ color: 0x3a3f47, roughness: 0.5, metalness: 0.3 });
  const model = new THREE.Group();
  model.add(box([x1 - x0, y1 - y0, thickness], [(x0 + x1) / 2, (y0 + y1) / 2, top - thickness / 2], wood));
  for (const x of [x0 + 0.04, x1 - 0.04]) {
    for (const y of [y0 + 0.04, y1 - 0.04]) {
      model.add(box([0.04, 0.04, top - thickness], [x, y, (top - thickness) / 2], steel));
    }
  }
  return model;
}

/** The walls of the reading room. */
export function makeWalls({ wallPlaces, walls: { height } }) {
  const paint = new THREE.MeshStandardMaterial({ color: 0xd9dde8, roughness: 0.9 });
  return new THREE.Group().add(...wallPlaces.map(({ x, y, half: [a, b] }) => box([2 * a, 2 * b, height], [x, y, height / 2], paint)));
}

/** Something to sit on. */
export function makeStool(height) {
  const wood = new THREE.MeshStandardMaterial({ color: 0xa9794a, roughness: 0.7 }), round = (radius, tall, z) => {
    const mesh = shadows(new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, tall, 24).rotateX(Math.PI / 2), wood));
    mesh.position.z = z;
    return mesh;
  };
  return new THREE.Group().add(round(0.17, 0.04, height - 0.02), round(0.035, height - 0.04, (height - 0.04) / 2), round(0.14, 0.02, 0.01));
}

/** The wheeled base and the column that the arm stands on, with the robot's `number` if it has one. Returns { model, wheels: [left, right] }. */
export function makeBase({ height, column }, { length, width, top, wheel }, number, color) {
  const steel = new THREE.MeshStandardMaterial({ color: 0x59616d, roughness: 0.5, metalness: 0.3 });
  const shell = new THREE.MeshStandardMaterial({ color, roughness: 0.45 });
  const rubber = new THREE.MeshStandardMaterial({ color: 0x1d2026, roughness: 0.85 });
  const light = new THREE.MeshStandardMaterial({ color: 0x35c2ff, emissive: 0x1598d8 });
  const tread = 0.045, low = 0.035;
  const model = new THREE.Group();
  model.add(
    box([length, width - 2 * tread - 0.01, top - low - 0.01], [0, 0, (top - 0.01 + low) / 2], shell),
    box([length, width, 0.01], [0, 0, top - 0.005], steel),
    box([0.004, width * 0.6, 0.012], [length / 2, 0, top - 0.04], light),  // the front
    box([1.5 * column, 1.5 * column, height - top], [0, 0, (height + top) / 2], steel),
    box([2.5 * column, 2.5 * column, 0.015], [0, 0, height - 0.0075], steel));
  const wheels = [1, -1].map((side) => {
    const turning = new THREE.Group();
    const tyre = shadows(new THREE.Mesh(new THREE.CylinderGeometry(wheel, wheel, tread, 32), rubber));
    turning.add(tyre, box([wheel * 1.5, tread + 0.002, 0.016], [0, 0, 0], shell), box([0.016, tread + 0.002, wheel * 1.5], [0, 0, 0], shell));
    turning.position.set(0, side * (width - tread) / 2, wheel);
    model.add(turning);
    return turning;
  });
  if (number) {  // on top, in front of the arm
    const canvas = new OffscreenCanvas(128, 128), context = canvas.getContext('2d');
    context.fillStyle = `#${color.toString(16).padStart(6, '0')}`;
    context.fillRect(0, 0, 128, 128);
    Object.assign(context, { fillStyle: '#1d2026', textAlign: 'center', textBaseline: 'middle', font: '700 104px "Segoe UI", system-ui, sans-serif' });
    context.fillText(number, 64, 70);
    model.add(new THREE.Mesh(labelGeometry(0.13, 0.13, [length / 2 - 0.08, 0, top + 0.001], [0, -1, 0], [1, 0, 0]), printed(canvas)));
  }
  for (const x of [-1, 1]) for (const y of [-1, 1]) {  // castors, which only follow
    const ball = shadows(new THREE.Mesh(new THREE.SphereGeometry(0.022, 16, 12), rubber));
    ball.position.set(x * (length / 2 - 0.04), y * (width / 2 - tread - 0.05), 0.022);
    model.add(ball);
  }
  return { model, wheels };
}

/** The tray that carries books behind the arm, from the boxes that loadCell made for it. */
export function makeTray({ trayBoxes }) {
  const steel = new THREE.MeshStandardMaterial({ color: 0x59616d, roughness: 0.5, metalness: 0.3 });
  const model = new THREE.Group();
  model.add(...trayBoxes.map(({ size, centre }) => box(size, centre, steel)));
  return model;
}

/** The outline of the base, to draw on the floor where the robot thinks it is. */
export function makeOutline({ length, width }, color) {
  const paint = new THREE.MeshBasicMaterial({ color });
  const model = new THREE.Group();
  const a = length + 0.12, b = width + 0.12;
  for (const side of [-1, 1]) {
    for (const [size, at] of [[[a, 0.02], [0, side * b / 2]], [[0.02, b], [side * a / 2, 0]]]) {
      const line = new THREE.Mesh(new THREE.PlaneGeometry(...size), paint);
      line.position.set(...at, 0.002);
      model.add(line);
    }
  }
  return model;
}


/** The suction cup on the side of the gripper, in the tool frame. It points along -z. */
export function makeSuctionCup({ x, z, radius }) {
  const steel = new THREE.MeshStandardMaterial({ color: 0x8a919c, roughness: 0.4, metalness: 0.5 });
  const rubber = new THREE.MeshStandardMaterial({ color: 0xd2572c, roughness: 0.7 });
  const cylinder = (top, bottom, from, to, material) => {
    const mesh = shadows(new THREE.Mesh(new THREE.CylinderGeometry(top, bottom, to - from, 24).rotateX(Math.PI / 2), material));
    mesh.position.set(x, 0, (from + to) / 2);
    return mesh;
  };
  const model = new THREE.Group();
  model.add(
    cylinder(0.007, 0.007, z + 0.018, -0.025, steel), cylinder(0.012, 0.012, z + 0.014, z + 0.022, steel),
    cylinder(radius * 0.55, radius, z, z + 0.008, rubber), cylinder(radius * 0.8, radius * 0.55, z + 0.008, z + 0.015, rubber));
  return model;
}

let patterns;
/** Draws tag `n` with its white border, as a square of 7.5 `module`s: 6 for the tag, the rest border. */
async function drawTag(context, n, x, y, module) {
  patterns ??= fetch('/static/assets/tags.json').then((response) => response.json());
  const bits = (await patterns)[n];
  context.fillStyle = '#fff';
  context.fillRect(x, y, 7.5 * module, 7.5 * module);
  context.fillStyle = '#000';
  context.fillRect(x + 0.75 * module, y + 0.75 * module, 6 * module, 6 * module);
  context.fillStyle = '#fff';
  for (let i = 0; i < 16; i++) {
    if (bits >> (15 - i) & 1) context.fillRect(x + (1.75 + i % 4) * module, y + (1.75 + Math.floor(i / 4)) * module, module, module);
  }
}

function printed(canvas) {
  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 8;
  return new THREE.MeshStandardMaterial({ map, roughness: 0.8 });
}

/** A flat label of w x h metres at `centre`, whose right and up point along the given axes, showing part of a picture. */
function labelGeometry(w, h, centre, right, up, [u0, v0, u1, v1] = [0, 0, 1, 1]) {
  const geometry = new THREE.PlaneGeometry(w, h);
  const { uv } = geometry.attributes;
  for (let i = 0; i < uv.count; i++) uv.setXY(i, u0 + uv.getX(i) * (u1 - u0), v0 + uv.getY(i) * (v1 - v0));
  const x = new THREE.Vector3(...right), y = new THREE.Vector3(...up);
  return geometry.applyMatrix4(new THREE.Matrix4().makeBasis(x, y, x.clone().cross(y)).setPosition(...centre));
}

/** The two plates with tags by which the robot finds a table or a rack, in that one's frame. `index` counts both, `side` is how far they are from the middle. */
export async function makeLandmarks({ first_tag: first, face, height }, index, side) {
  const plate = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.8 });
  const model = new THREE.Group();
  for (const k of [0, 1]) {
    const y = (k ? -1 : 1) * side;
    const canvas = new OffscreenCanvas(240, 240);
    await drawTag(canvas.getContext('2d'), first + 2 * index + k, 0, 0, 32);
    model.add(
      box([0.003, face, face], [-0.0015, y, height], plate),
      new THREE.Mesh(labelGeometry(face, face, [-0.004, y, height], [0, -1, 0], [0, 0, 1]), printed(canvas)));
  }
  return model;
}

const covers = new Map();  // colour -> material
const paper = new THREE.MeshStandardMaterial({ color: 0xf3ead8, roughness: 0.9 });

/** A hardback whose spine faces -x and its front cover -y, with tags on spine, top edge and covers. */
export async function makeBook({ length, height, cover_tag: coverTag, most }, { id, title, color, thickness }) {
  if (!covers.has(color)) covers.set(color, new THREE.MeshStandardMaterial({ color, roughness: 0.6 }));
  const board = 0.003, lip = 0.004;
  const part = (size, centre) => new THREE.BoxGeometry(...size).translate(...centre);
  const cover = shadows(new THREE.Mesh(mergeGeometries([
    ...[-1, 1].map((side) => part([length, board, height], [0, side * (thickness - board) / 2, 0])),
    part([board, thickness, height], [(board - length) / 2, 0, 0])]), covers.get(color)));
  const pages = box([length - board - lip, thickness - 2 * board, height - 2 * lip], [(board - lip) / 2, 0, 0], paper);

  // One picture holds all labels: three tags in the corners and the title in the fourth.
  const size = 180;
  const canvas = new OffscreenCanvas(2 * size, 2 * size);
  const context = canvas.getContext('2d');
  await drawTag(context, id, 0, 0, size / 7.5);
  await drawTag(context, most + id, size, 0, size / 7.5);
  await drawTag(context, 2 * most + id, 0, size, size / 7.5);
  context.fillStyle = `#${color.toString(16).padStart(6, '0')}`;
  context.fillRect(size, size, size, size);
  context.translate(1.5 * size, 1.5 * size);
  context.rotate(Math.PI / 2);
  Object.assign(context, { fillStyle: '#fff', textAlign: 'center', textBaseline: 'middle', font: '600 38px Georgia, serif' });
  context.fillText(title, 0, 0, size - 12);
  const tag = thickness - 0.0025, strip = thickness - 0.005;  // widths of the labels on the spine
  const spine = -length / 2 - 0.0003, out = thickness / 2 + 0.0003;
  const labels = new THREE.Mesh(mergeGeometries([
    labelGeometry(tag, tag, [0, 0, height / 2 + 0.0003], [1, 0, 0], [0, 1, 0], [0, 0.5, 0.5, 1]),
    labelGeometry(tag, tag, [spine, 0, 0], [0, -1, 0], [0, 0, 1], [0, 0.5, 0.5, 1]),
    labelGeometry(strip, 0.07, [spine, 0, 0.064], [0, -1, 0], [0, 0, 1], [0.75 - strip / 0.28, 0, 0.75 + strip / 0.28, 0.5]),
    // On the front cover right is x, on the back cover -x. Up is z on both.
    labelGeometry(0.075, 0.075, [0, -out, coverTag], [1, 0, 0], [0, 0, 1], [0.5, 0.5, 1, 1]),
    labelGeometry(0.075, 0.075, [0, out, coverTag], [-1, 0, 0], [0, 0, 1], [0, 0, 0.5, 0.5])]), printed(canvas));
  labels.receiveShadow = true;
  // What is left where the tag on the spine was, if somebody peels it off.
  const bare = new THREE.Mesh(labelGeometry(tag, tag, [spine - 0.0004, 0, 0], [0, -1, 0], [0, 0, 1], [0, 0, 1, 1]),
    new THREE.MeshStandardMaterial({ color: new THREE.Color(color).lerp(paper.color, 0.15), roughness: 0.9 }));
  bare.receiveShadow = true;
  bare.visible = false;
  const model = new THREE.Group();
  model.bare = bare;
  model.add(cover, pages, labels, bare);
  return model;
}
