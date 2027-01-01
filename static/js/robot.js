// The arm with its gripper as a tree of three.js objects, built from robot.json and robot.glb.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { toCreasedNormals } from 'three/addons/utils/BufferGeometryUtils.js';

const BASE = '/static/assets/ur5e/';

export async function loadRobot(height) {
  const response = await fetch(`${BASE}robot.json`);
  if (!response.ok) throw new Error('robot.json could not be loaded');
  const [data, model] = await Promise.all([response.json(), new GLTFLoader().loadAsync(`${BASE}robot.glb`)]);
  return new Robot(data, model.scene, height);
}

const toMatrix = (rows) => new THREE.Matrix4().set(...rows.flat());

class Robot {
  constructor(data, model, height) {
    this.root = new THREE.Group();
    this.root.position.z = height;
    this.base = new THREE.Group();  // drives around with everything on it
    this.base.add(this.root);
    this.pose = [0, 0, 0];
    this.wheels = [];               // left, right
    this.links = {};
    this.hulls = {};
    this.arm = [];       // the six joints, from the foot up
    this.fingers = [];   // joints that turn with the gripper
    for (const { name, parent, matrix, joint, hull } of data.links) {
      const link = model.getObjectByName(name);
      link.traverse((node) => {
        if (!node.isMesh) return;
        node.geometry = toCreasedNormals(node.geometry, 0.6);
        node.castShadow = node.receiveShadow = true;
      });
      link.matrixAutoUpdate = false;
      link.matrix.copy(toMatrix(matrix));
      (parent ? this.links[parent] : this.root).add(link);
      this.links[name] = link;
      this.hulls[name] = hull.map((p) => new THREE.Vector3(...p));
      if (!joint) continue;
      const entry = {
        ...joint, link, value: 0, rest: link.matrix.clone(),
        axis: new THREE.Vector3(...joint.axis), pivot: new THREE.Vector3(...(joint.pivot ?? [0, 0, 0])),
      };
      (joint.gripper ? this.fingers : this.arm).push(entry);
    }
    this.tcp = new THREE.Group();
    this.tcp.applyMatrix4(toMatrix(data.tcp.matrix));
    this.links[data.tcp.link].add(this.tcp);
    this.grip = 0;
  }

  get angles() { return this.arm.map((joint) => joint.value); }

  setJoint(joint, value) {
    joint.value = value;
    const turn = new THREE.Matrix4().makeRotationAxis(joint.axis, value);
    const back = joint.pivot.clone().negate();
    joint.link.matrix.copy(joint.rest).multiply(turn.premultiply(new THREE.Matrix4().setPosition(joint.pivot)))
      .multiply(new THREE.Matrix4().setPosition(back));
    joint.link.matrixWorldNeedsUpdate = true;
  }

  setAngles(values) { this.arm.forEach((joint, i) => this.setJoint(joint, values[i])); }

  /** Puts the base at x, y, heading. If it drove there, the wheels turn by as much as they rolled. */
  setBase([x, y, heading], { wheel, width } = {}) {
    const [x0, y0, before] = this.pose;
    if (wheel) {
      const ahead = (x - x0) * Math.cos(heading) + (y - y0) * Math.sin(heading);
      const turned = (heading - before) * (width - 0.045) / 2;
      this.wheels.forEach((object, i) => { object.rotation.y += (ahead + (i ? turned : -turned)) / wheel; });
    }
    this.pose = [x, y, heading];
    this.base.position.set(x, y, 0);
    this.base.rotation.z = heading;
  }

  /** Turns the fingers' linkage: 0 is wide open. */
  setGrip(angle) {
    this.grip = angle;
    for (const joint of this.fingers) this.setJoint(joint, joint.gripper * angle);
  }

  /** Corners of every moving link, in the world. */
  corners() {
    this.base.updateMatrixWorld(true);
    return Object.entries(this.hulls).flatMap(([name, hull]) => (
      name === 'base' ? [] : hull.map((corner) => corner.clone().applyMatrix4(this.links[name].matrixWorld))));
  }
}
