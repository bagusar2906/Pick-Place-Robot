// The arm as a tree of three.js objects, built from robot.json.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

const BASE = '/static/assets/niryo_one/';

export async function loadRobot() {
  const response = await fetch(`${BASE}robot.json`);
  if (!response.ok) throw new Error('robot.json could not be loaded');
  const data = await response.json();
  const loader = new GLTFLoader().setPath(BASE);
  const links = {};
  await Promise.all(Object.entries(data.links).map(async ([name, { mesh }]) => {
    links[name] = new THREE.Group();
    links[name].name = name;
    if (!mesh) return;
    const model = (await loader.loadAsync(mesh)).scene;
    model.traverse((node) => {
      if (!node.isMesh) return;
      node.castShadow = node.receiveShadow = true;
      node.material.roughness = 0.55;
      node.material.metalness = 0.1;
    });
    links[name].add(model);
  }));
  return new Robot(data, links);
}

class Robot {
  constructor(data, links) {
    this.links = links;
    this.hulls = Object.fromEntries(
      Object.entries(data.links).filter(([, link]) => link.hull)
        .map(([name, link]) => [name, link.hull.map((p) => new THREE.Vector3(...p))]));
    this.joints = {};
    for (const joint of data.joints) {
      const link = links[joint.child];
      link.position.set(...joint.xyz);
      link.rotation.set(...joint.rpy, 'ZYX');
      links[joint.parent].add(link);
      this.joints[joint.name] = { ...joint, link, origin: link.position.clone(), rest: link.quaternion.clone(), value: 0 };
    }
    this.root = links.world;
    this.arm = data.arm_joints.map((name) => this.joints[name]);
    this.tcp = new THREE.Group();
    this.tcp.position.set(...data.tcp.xyz);
    links[data.tcp.link].add(this.tcp);
    this.root.updateMatrixWorld(true);
  }

  get angles() { return this.arm.map((joint) => joint.value); }

  setJoint(joint, value) {
    joint.value = value;
    const axis = new THREE.Vector3(...joint.axis);
    if (joint.type === 'revolute') {
      joint.link.quaternion.copy(joint.rest).multiply(new THREE.Quaternion().setFromAxisAngle(axis, value));
    } else {
      joint.link.position.copy(joint.origin).add(axis.multiplyScalar(value).applyQuaternion(joint.rest));
    }
  }

  setAngles(values) { this.arm.forEach((joint, i) => this.setJoint(joint, values[i])); }

  /** Height of the lowest point of the moving links. */
  lowestPoint() {
    this.root.updateMatrixWorld(true);
    let lowest = Infinity;
    const point = new THREE.Vector3();
    for (const [name, hull] of Object.entries(this.hulls)) {
      if (name === 'base_link') continue;
      for (const corner of hull) lowest = Math.min(lowest, point.copy(corner).applyMatrix4(this.links[name].matrixWorld).z);
    }
    return lowest;
  }
}
