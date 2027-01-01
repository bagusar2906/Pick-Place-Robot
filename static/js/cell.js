// The robot's surroundings: sizes and places from cell.json (the server reads it too), and their models.
import * as THREE from 'three';

const shadows = (mesh) => Object.assign(mesh, { castShadow: true, receiveShadow: true });
const box = (size, centre, material) => {
  const mesh = shadows(new THREE.Mesh(new THREE.BoxGeometry(...size), material));
  mesh.position.set(...centre);
  return mesh;
};

const RACK_SHIFT = 0.04, RACK_TURN = 2;  // m and degrees that a rack may stand off its place on the map

export async function loadCell() {
  const cell = await (await fetch('/static/assets/cell.json')).json();
  const { rack, spots, table, book } = cell;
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
  cell.realSides = rack.sides.map(({ name, angle, position: [x, y] }) => (
    { name, angle: angle + off(RACK_TURN), position: [x + off(RACK_SHIFT), y + off(RACK_SHIFT)] }));
  cell.realSlots = slotsOf(cell.realSides);

  /** Places on the table, all facing the robot: the usual ones, then others for when those are taken. */
  const spot = (radius, angle) => (
    { x: radius * Math.cos(radians(angle)), y: radius * Math.sin(radians(angle)), z: table.top + book.height / 2, turn: radians(angle) });
  cell.spots = spots.angles.map((angle) => spot(spots.radius, angle));
  for (const radius of [0.76, 0.84, 0.68]) for (let angle = -32; angle <= 32; angle += 4) cell.spots.push(spot(radius, angle));

  /** Where the robot stops to work: at the table and in front of each rack. */
  cell.parking = [{ name: 'table', x: 0, y: 0, turn: 0 }, ...rack.sides.map(({ name, angle, position: [x, y] }) => {
    const turn = radians(angle);
    return { name, x: x - Math.cos(turn) * rack.parking, y: y - Math.sin(turn) * rack.parking, turn };
  })];

  /** Where piles go. Books in them lie with the spine towards the robot. */
  cell.pileSpots = cell.piles.angles.map((angle) => spot(cell.piles.radius, angle));

  /** Boxes the racks are made of, as { rack index, size, centre } in the rack's frame: x leads into it, z is up. */
  const { width, depth, post, thickness } = rack;
  const height = rack.shelves.at(-1);
  cell.rackBoxes = [
    ...rack.shelves.map((top) => ({ size: [depth, width, thickness], centre: [depth / 2, 0, top - thickness / 2] })),
    ...[post / 2, depth - post / 2].flatMap((x) => [-1, 1].map((side) => (
      { size: [post, post, height], centre: [x, side * (width - post) / 2, height / 2] }))),
  ];
  return cell;
}

/** Puts an object made in a rack's frame where that rack stands. */
export function standRack(object, { angle, position }) {
  object.position.set(...position, 0);
  object.rotation.z = THREE.MathUtils.degToRad(angle);
  return object;
}

/** Steel shelving with punched corner posts, as sold for storerooms. */
export function makeRack(rack) {
  const { width, depth, post, thickness, shelves } = rack;
  const height = shelves.at(-1);
  const steel = new THREE.MeshStandardMaterial({ color: 0x24272c, roughness: 0.38, metalness: 0.35, side: THREE.DoubleSide });
  const bolt = new THREE.MeshStandardMaterial({ color: 0xc9ced6, roughness: 0.3, metalness: 0.6 });
  const model = new THREE.Group();

  for (const top of shelves) {
    model.add(box([depth - 0.004, width - 0.004, 0.003], [depth / 2, 0, top - 0.0015], steel));
    for (const x of [0.0035, depth - 0.0035]) model.add(box([0.003, width - 0.004, thickness], [x, 0, top - thickness / 2], steel));
    for (const side of [-1, 1]) model.add(box([depth - 0.006, 0.003, thickness], [depth / 2, side * (width / 2 - 0.0035), top - thickness / 2], steel));
  }

  // One flange of a post: a strip with a row of holes, in the x-y plane.
  const strip = new THREE.Shape([[0, 0], [post, 0], [post, height], [0, height]].map((p) => new THREE.Vector2(...p)));
  for (let y = 0.02; y < height - 0.01; y += 0.025) {
    strip.holes.push(new THREE.Path().absellipse(post * 0.6, y, 0.004, 0.0055, 0, 2 * Math.PI, true));
  }
  const brace = new THREE.Shape();
  brace.moveTo(0, 0);
  brace.lineTo(0.05, 0);
  brace.quadraticCurveTo(0.008, 0.008, 0, 0.05);
  const flange = new THREE.ExtrudeGeometry(strip, { depth: 0.002, bevelEnabled: false, curveSegments: 6 });
  const corner = new THREE.ExtrudeGeometry(brace, { depth: 0.002, bevelEnabled: false, curveSegments: 8 });
  const head = new THREE.CylinderGeometry(0.0055, 0.0055, 0.004, 12).rotateZ(Math.PI / 2);

  for (const back of [false, true]) {
    for (const side of [-1, 1]) {
      // Shape x runs from the post inwards, shape y up.
      const x = back ? depth : 0, y = side * width / 2;
      const face = new THREE.Matrix4().makeBasis(
        new THREE.Vector3(0, -side, 0), new THREE.Vector3(0, 0, 1), new THREE.Vector3(back ? -1 : 1, 0, 0)).setPosition(x, y, 0);
      const flank = new THREE.Matrix4().makeBasis(
        new THREE.Vector3(back ? -1 : 1, 0, 0), new THREE.Vector3(0, 0, 1), new THREE.Vector3(0, -side, 0)).setPosition(x, y, 0);
      for (const plane of [face, flank]) {
        const add = (geometry, local) => {
          const mesh = shadows(new THREE.Mesh(geometry, steel));
          mesh.applyMatrix4(plane.clone().multiply(local));
          model.add(mesh);
        };
        add(flange, new THREE.Matrix4());
        add(corner, new THREE.Matrix4().makeScale(1, -1, 1).setPosition(post, height - thickness, 0));
        add(corner, new THREE.Matrix4().makeScale(1, -1, 1).setPosition(post, shelves[0] - thickness, 0));
      }
      for (const top of shelves) {
        const mesh = new THREE.Mesh(head, bolt);
        mesh.position.set(back ? depth + 0.001 : -0.001, side * (width / 2 - post * 0.6), top - thickness / 2);
        model.add(mesh);
      }
    }
  }
  return model;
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

/** The wheeled base and the column that the arm stands on. Returns { model, wheels: [left, right] }. */
export function makeBase({ height, column }, { length, width, top, wheel }) {
  const steel = new THREE.MeshStandardMaterial({ color: 0x59616d, roughness: 0.5, metalness: 0.3 });
  const shell = new THREE.MeshStandardMaterial({ color: 0xe2e6ec, roughness: 0.45 });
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
  for (const x of [-1, 1]) for (const y of [-1, 1]) {  // castors, which only follow
    const ball = shadows(new THREE.Mesh(new THREE.SphereGeometry(0.022, 16, 12), rubber));
    ball.position.set(x * (length / 2 - 0.04), y * (width / 2 - tread - 0.05), 0.022);
    model.add(ball);
  }
  return { model, wheels };
}

/** The outline of the base, to draw on the floor where the robot thinks it is. */
export function makeOutline({ length, width }) {
  const paint = new THREE.MeshBasicMaterial({ color: 0x35c2ff });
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

/** A printed picture, w x h metres, whose right and up point along the given axes. */
function label(map, w, h, right = [1, 0, 0], up = [0, 1, 0]) {
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 8;
  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry(w, h), new THREE.MeshStandardMaterial({ map, roughness: 0.8, transparent: map.isCanvasTexture }));
  const x = new THREE.Vector3(...right), y = new THREE.Vector3(...up);
  mesh.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(x, y, x.clone().cross(y)));
  mesh.receiveShadow = true;
  return mesh;
}

const loadTag = (n) => new THREE.TextureLoader().loadAsync(`/static/assets/tag${n}.png`);

/** The two plates with tags by which the robot finds the table (index 0) or a rack (from 1), in that one's frame. */
export async function makeLandmarks({ first_tag: first, face, height, rack, table }, index) {
  const plate = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.8 });
  const model = new THREE.Group();
  const maps = await Promise.all([0, 1].map((k) => loadTag(first + 2 * index + k)));
  maps.forEach((map, k) => {
    const y = (k ? -1 : 1) * (index ? rack : table);
    const mesh = label(map, face, face, [0, -1, 0], [0, 0, 1]);
    mesh.position.set(-0.004, y, height);
    model.add(box([0.003, face, face], [-0.0015, y, height], plate), mesh);
  });
  return model;
}

/** A hardback whose spine faces -x and its front cover -y, with tags on spine, top edge and covers. */
export async function makeBook({ length, thickness, height, cover_tag: coverTag }, { id, title, color }) {
  const cover = new THREE.MeshStandardMaterial({ color, roughness: 0.6 });
  const paper = new THREE.MeshStandardMaterial({ color: 0xf3ead8, roughness: 0.9 });
  const model = new THREE.Group();
  const board = 0.003, lip = 0.004;
  for (const side of [-1, 1]) model.add(box([length, board, height], [0, side * (thickness - board) / 2, 0], cover));
  model.add(
    box([board, thickness, height], [(board - length) / 2, 0, 0], cover),
    box([length - board - lip, thickness - 2 * board, height - 2 * lip], [(board - lip) / 2, 0, 0], paper));

  const [tag, front, back] = await Promise.all([loadTag(id), loadTag(10 + id), loadTag(20 + id)]);
  const top = label(tag, 0.0425, 0.0425);
  top.position.z = height / 2 + 0.0003;
  // On the spine, right is -y and up is z.
  const onSpine = (map, w, h, z) => {
    const mesh = label(map, w, h, [0, -1, 0], [0, 0, 1]);
    mesh.position.set(-length / 2 - 0.0003, 0, z);
    return mesh;
  };
  for (const [map, side] of [[front, 1], [back, -1]]) {
    // On the front cover right is x, on the back cover -x. Up is z on both.
    const mesh = label(map, 0.075, 0.075, [side, 0, 0], [0, 0, 1]);
    mesh.position.set(0, -side * (thickness / 2 + 0.0003), coverTag);
    model.add(mesh);
  }
  const canvas = new OffscreenCanvas(128, 224);
  const context = canvas.getContext('2d');
  context.translate(64, 112);
  context.rotate(Math.PI / 2);
  Object.assign(context, { fillStyle: '#fff', textAlign: 'center', textBaseline: 'middle', font: '600 46px Georgia, serif' });
  context.fillText(title, 0, 0, 210);
  model.add(top, onSpine(tag, 0.0425, 0.0425, 0), onSpine(new THREE.CanvasTexture(canvas), 0.04, 0.07, 0.064));
  return model;
}
