// 스풀/벨로우즈 체인 부품 하나만 떼어, 격자 해상도별로 내부% 확인.
import fs from "node:fs";
import initOcct from "occt-import-js";
import { computeAssemblyMeshMetrics } from "../src/vacuumCalculatorUtils.js";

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
console.log(`"${needle}" 일치 부품 ${matches.length}개:`, matches.map((p) => p.name).join(", "));
if (matches.length === 0) process.exit(1);

for (const cellMm of [8, 4, 2]) {
  const t0 = Date.now();
  const metrics = computeAssemblyMeshMetrics(matches, { capEnds: true, cellSizeMm: cellMm, paddingMm: Math.max(20, cellMm * 5) });
  const totalArea = metrics.reduce((s, m) => s + m.areaMm2, 0);
  const totalInward = metrics.reduce((s, m) => s + m.inwardAreaMm2, 0);
  console.log(`cell=${cellMm}mm: 내부% = ${((totalInward / totalArea) * 100).toFixed(1)} (${Date.now() - t0}ms)`);
}
