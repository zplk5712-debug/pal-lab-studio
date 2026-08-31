import fs from "node:fs";
import initOcct from "occt-import-js";
import { debugOccupancyStats } from "../src/vacuumCalculatorUtils.js";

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

let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
matches.forEach((p) => {
  for (let i = 0; i < p.positions.length; i += 3) {
    const x = p.positions[i], y = p.positions[i+1], z = p.positions[i+2];
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }
});
console.log(`bbox: x[${minX.toFixed(0)},${maxX.toFixed(0)}] y[${minY.toFixed(0)},${maxY.toFixed(0)}] z[${minZ.toFixed(0)},${maxZ.toFixed(0)}]`);
console.log(`extent: x=${(maxX-minX).toFixed(0)} y=${(maxY-minY).toFixed(0)} z=${(maxZ-minZ).toFixed(0)}`);

for (const cellMm of [4, 2]) {
  const stats = debugOccupancyStats(matches, cellMm, Math.max(20, cellMm*5), 1, true);
  console.log(`cell=${cellMm}mm 격자=${stats.dims.join("x")} solid=${(stats.solidFraction*100).toFixed(1)}% exterior=${(stats.exteriorFraction*100).toFixed(1)}% enclosed=${(stats.enclosedEmptyFraction*100).toFixed(1)}%`);
}
