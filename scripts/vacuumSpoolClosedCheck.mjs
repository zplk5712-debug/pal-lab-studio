import fs from "node:fs";
import initOcct from "occt-import-js";
import { computePartMeshMetrics, mm2ToCm2 } from "../src/vacuumCalculatorUtils.js";

const buffer = fs.readFileSync(process.argv[2]);
const needle = process.argv[3];
const occt = await initOcct();
const result = occt.ReadStepFile(new Uint8Array(buffer), { linearDeflection: 1, angularDeflection: 0.5, linearDeflectionType: "absolute_value", linearUnit: "millimeter" });
const parts = (result.meshes ?? []).map((mesh, i) => ({
  name: mesh.name?.trim() || `부품 ${i + 1}`,
  positions: new Float32Array(mesh.attributes.position.array),
  index: new Uint32Array(mesh.index.array),
}));
const matches = parts.filter((p) => p.name.includes(needle));
matches.forEach((p) => {
  const m = computePartMeshMetrics(p, null);
  console.log(`${p.name}: 삼각형=${p.index.length/3} 표면적=${mm2ToCm2(m.areaMm2).toFixed(1)}cm² 부피=${(m.volumeMm3/1000).toFixed(1)}cm³ 닫힘=${m.isClosed} 경계엣지=${m.boundaryEdgeCount}`);
});
