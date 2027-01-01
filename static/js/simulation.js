// Physics, gripper and trajectory playback. Knows nothing about the page around it.
import * as THREE from 'three';
import RAPIER from 'rapier';

export const TABLE_TOP = 0.63;
export const TABLE_RADIUS = 0.39;
export const CUBE_HALF = 0.0138;
export const CUBE_START = { x: -0.157, y: -0.216, turn: 0 };
export const PLACE_START = { x: -0.187, y: 0.216 };

const STEP = 1 / 120;
const FINGER_TRAVEL = 0.01;       // joint position when open; the negative is fully closed
const FINGER_SPEED = 0.05;        // m/s
const FINGER_INNER = { left: 0.0130, right: 0.0119 };  // inner faces at joint position 0
const STAGE_PAUSE = 0.2;          // s, after each stage
const SETTLE_TIMEOUT = 2;         // s, for the cube to come to rest at the end
const PLACEMENT = new THREE.Vector3(0.05, 0.05, 0.024);  // size of the trigger box
const PLACEMENT_Z = 0.64;
const STOPPED = 0.01;             // m/s, below this the cube counts as at rest

export async function createSimulation(robot) {
  await RAPIER.init();
  return new Simulation(robot);
}

class Simulation {
  constructor(robot) {
    this.robot = robot;
    this.cube = new THREE.Object3D();       // follows the physics body
    this.placement = new THREE.Vector3();
    this.gripperClosed = false;
    this.held = null;                       // cube pose relative to the gripper while it is held
    this.run = null;
    this.onStage = () => {};
    this.pendingTime = 0;

    this.world = new RAPIER.World({ x: 0, y: 0, z: -9.81 });
    this.world.timestep = STEP;
    this.world.lengthUnit = 0.05;           // the cube is about 3 cm wide
    const upright = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 2);
    this.world.createCollider(
      RAPIER.ColliderDesc.cylinder(TABLE_TOP / 2, TABLE_RADIUS).setTranslation(0, 0, TABLE_TOP / 2).setRotation(upright));
    this.world.createCollider(RAPIER.ColliderDesc.cuboid(20, 20, 0.1).setTranslation(0, 0, -0.1));

    this.body = this.world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setCcdEnabled(true));
    this.world.createCollider(
      RAPIER.ColliderDesc.cuboid(CUBE_HALF, CUBE_HALF, CUBE_HALF).setFriction(0.7).setMass(0.05), this.body);

    this.linkBodies = Object.entries(robot.hulls).map(([name, hull]) => {
      const body = this.world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased());
      const shape = RAPIER.ColliderDesc.convexHull(new Float32Array(hull.flatMap((p) => p.toArray())));
      this.world.createCollider(shape, body);
      return { link: robot.links[name], body };
    });
    this.reset();
  }

  reset() {
    this.stop();
    this.release();
    this.gripperClosed = false;
    this.robot.setAngles([0, 0, 0, 0, 0, 0]);
    this.robot.setJoint(this.robot.joints.gripper_joint_left, FINGER_TRAVEL);
    this.robot.setJoint(this.robot.joints.gripper_joint_right, -FINGER_TRAVEL);
    this.moveLinks(true);
    this.placement.set(PLACE_START.x, PLACE_START.y, PLACEMENT_Z);
    this.setCube(CUBE_START);
  }

  // --- cube and placement ---------------------------------------------------------

  setCube({ x, y, turn }) {
    this.body.setTranslation({ x, y, z: TABLE_TOP + CUBE_HALF + 0.0005 }, true);
    this.body.setRotation(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), turn), true);
    this.body.setLinvel({ x: 0, y: 0, z: 0 }, true);
    this.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
    this.syncCube();
  }

  syncCube() {
    this.cube.position.copy(this.body.translation());
    this.cube.quaternion.copy(this.body.rotation());
    this.cube.updateMatrixWorld();
  }

  /** Rotation about the vertical, whichever face the cube lies on. */
  get cubeTurn() {
    const axis = new THREE.Vector3(1, 0, 0).applyQuaternion(this.cube.quaternion);
    if (Math.abs(axis.z) > 0.7) axis.set(0, 1, 0).applyQuaternion(this.cube.quaternion);
    return Math.atan2(axis.y, axis.x);
  }

  get cubeOnTable() {
    const { x, y, z } = this.cube.position;
    return !this.held && Math.abs(z - TABLE_TOP - CUBE_HALF) < 0.004 && Math.hypot(x, y) < TABLE_RADIUS;
  }

  get cubeAtRest() {
    return !this.held && new THREE.Vector3().copy(this.body.linvel()).length() < STOPPED;
  }

  /** 'outside', 'floating' (touching the area, or moving in it) or 'placed'. */
  get placementState() {
    const box = new THREE.Box3().setFromCenterAndSize(this.placement, PLACEMENT);
    const reach = extentAlongAxes(this.cube.quaternion);
    const bounds = new THREE.Box3().setFromCenterAndSize(this.cube.position, reach.multiplyScalar(2));
    if (!box.intersectsBox(bounds)) return 'outside';
    return this.cubeAtRest && box.containsPoint(this.cube.position) ? 'placed' : 'floating';
  }

  // --- gripper --------------------------------------------------------------------

  setGripper(closed) {
    this.gripperClosed = closed;
    if (!closed) this.release();
  }

  release() {
    if (!this.held) return;
    this.held = null;
    this.body.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
    this.body.setLinvel({ x: 0, y: 0, z: 0 }, true);
    this.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
  }

  /** Joint positions at which the fingers touch the cube, or null if it is not between them. */
  fingerContact() {
    const local = this.robot.tcp.worldToLocal(this.cube.position.clone());
    if (Math.abs(local.x) > 0.018 || Math.abs(local.z) > 0.018) return null;
    const base = this.robot.links.gripper_base;
    const centre = base.worldToLocal(this.cube.position.clone()).x;
    const relative = base.getWorldQuaternion(new THREE.Quaternion()).invert().multiply(this.cube.quaternion);
    const half = extentAlongAxes(relative).x;
    const left = centre + half - FINGER_INNER.left;
    const right = centre - half + FINGER_INNER.right;
    return left < FINGER_TRAVEL + 0.001 && right > -FINGER_TRAVEL - 0.001 ? { left, right } : null;
  }

  /** Moves the fingers. Returns true once they have stopped. */
  moveFingers() {
    if (this.held) return true;
    const { gripper_joint_left: left, gripper_joint_right: right } = this.robot.joints;
    const contact = this.gripperClosed ? this.fingerContact() : null;
    const goal = this.gripperClosed ? -FINGER_TRAVEL : FINGER_TRAVEL;
    const goalLeft = contact ? contact.left : goal;
    const goalRight = contact ? contact.right : -goal;
    const approach = (joint, target) =>
      this.robot.setJoint(joint, joint.value + THREE.MathUtils.clamp(target - joint.value, -FINGER_SPEED * STEP, FINGER_SPEED * STEP));
    approach(left, goalLeft);
    approach(right, goalRight);
    const stopped = Math.abs(left.value - goalLeft) < 1e-6 && Math.abs(right.value - goalRight) < 1e-6;
    if (stopped && contact) {
      // Both fingers touch the cube. It is carried rigidly from here on: friction between
      // kinematic fingers and a 3 cm cube is not something a real-time solver does reliably.
      this.held = this.robot.tcp.matrixWorld.clone().invert().multiply(this.cube.matrixWorld);
      this.body.setBodyType(RAPIER.RigidBodyType.KinematicPositionBased, true);
    }
    return stopped;
  }

  // --- manual control -------------------------------------------------------------

  /** Sets one arm joint, unless that would push the arm further into the table. */
  jog(index, value) {
    const joint = this.robot.arm[index];
    const before = { value: joint.value, height: this.lowestPoint() };
    this.robot.setJoint(joint, value);
    const height = this.lowestPoint();
    if (height < TABLE_TOP && height < before.height) {
      this.robot.setJoint(joint, before.value);
      return false;
    }
    return true;
  }

  lowestPoint() {
    const arm = this.robot.lowestPoint();
    if (!this.held) return arm;
    const cube = this.robot.tcp.matrixWorld.clone().multiply(this.held);
    const reach = extentAlongAxes(new THREE.Quaternion().setFromRotationMatrix(cube)).z;
    return Math.min(arm, new THREE.Vector3().setFromMatrixPosition(cube).z - reach);
  }

  // --- running a plan -------------------------------------------------------------

  /** Plays the stages. Resolves to 'finished', or 'stopped' if interrupted. */
  play(stages) {
    this.stop();
    return new Promise((resolve) => {
      this.run = { stages, index: 0, time: 0, pause: 0, acted: false, resolve };
      this.onStage(0);
    });
  }

  stop() {
    const run = this.run;
    this.run = null;
    run?.resolve('stopped');
  }

  advanceRun(fingersStopped) {
    const run = this.run;
    run.time += STEP;
    if (run.index === run.stages.length) {
      if (this.cubeAtRest || run.time > SETTLE_TIMEOUT) {
        this.run = null;
        run.resolve('finished');
      }
      return;
    }
    const { points, gripper } = run.stages[run.index];
    this.robot.setAngles(sampleTrajectory(points, run.time));
    if (run.time < points.at(-1).t) return;
    if (gripper && !run.acted) {
      run.acted = true;
      this.setGripper(gripper === 'close');
      return;
    }
    if (!fingersStopped) return;
    run.pause += STEP;
    if (run.pause < STAGE_PAUSE) return;
    Object.assign(run, { index: run.index + 1, time: 0, pause: 0, acted: false });
    this.onStage(run.index);
  }

  // --- stepping -------------------------------------------------------------------

  moveLinks(teleport = false) {
    this.robot.root.updateMatrixWorld(true);
    const position = new THREE.Vector3(), rotation = new THREE.Quaternion(), scale = new THREE.Vector3();
    for (const { link, body } of this.linkBodies) {
      link.matrixWorld.decompose(position, rotation, scale);
      if (teleport) {
        body.setTranslation(position, true);
        body.setRotation(rotation, true);
      }
      body.setNextKinematicTranslation(position);
      body.setNextKinematicRotation(rotation);
    }
    if (this.held) {
      this.robot.tcp.matrixWorld.clone().multiply(this.held).decompose(position, rotation, scale);
      this.body.setNextKinematicTranslation(position);
      this.body.setNextKinematicRotation(rotation);
    }
  }

  step() {
    const fingersStopped = this.moveFingers();
    if (this.run) this.advanceRun(fingersStopped);
    this.moveLinks();
    this.world.step();
    this.syncCube();
  }

  /** Advances by `seconds` of real time in fixed steps. */
  update(seconds) {
    this.pendingTime += seconds;
    while (this.pendingTime >= STEP) {
      this.pendingTime -= STEP;
      this.step();
    }
  }
}

function sampleTrajectory(points, time) {
  const next = points.findIndex((p) => p.t > time);
  if (next === -1) return points.at(-1).q;
  if (next === 0) return points[0].q;
  const a = points[next - 1], b = points[next];
  const f = (time - a.t) / (b.t - a.t);
  return a.q.map((v, i) => v + (b.q[i] - v) * f);
}

/** Half the size of the turned cube along each axis. */
function extentAlongAxes(quaternion) {
  const m = new THREE.Matrix4().makeRotationFromQuaternion(quaternion).elements;
  return new THREE.Vector3(...[0, 1, 2].map((i) => CUBE_HALF * (Math.abs(m[i]) + Math.abs(m[i + 4]) + Math.abs(m[i + 8]))));
}
