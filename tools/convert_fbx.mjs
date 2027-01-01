// One-off conversion of the table and cube FBX files to GLB. The results are committed.
//   npm i three && node convert_fbx.mjs <in.fbx> <out.glb> <scale>
import fs from 'node:fs';
globalThis.document = { createElementNS: () => ({ addEventListener() {}, removeEventListener() {} }) };
globalThis.FileReader = class {
  readAsArrayBuffer(blob) { blob.arrayBuffer().then((b) => { this.result = b; this.onloadend(); }); }
};
const THREE = await import('three');
const { FBXLoader } = await import('three/addons/loaders/FBXLoader.js');
const { GLTFExporter } = await import('three/addons/exporters/GLTFExporter.js');

const [input, output, scale] = process.argv.slice(2);
const bytes = fs.readFileSync(input);
const source = new FBXLoader().parse(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length), '');
source.updateMatrixWorld(true);
const scene = new THREE.Scene();
source.traverse((node) => {
  if (!node.isMesh) return;
  const geometry = node.geometry.clone().applyMatrix4(node.matrixWorld).scale(+scale, +scale, +scale);
  geometry.rotateX(Math.PI / 2); // Y-up source, Z-up app
  geometry.clearGroups();
  scene.add(new THREE.Mesh(geometry, new THREE.MeshStandardMaterial()));
});
fs.writeFileSync(output, Buffer.from(await new GLTFExporter().parseAsync(scene, { binary: true })));
