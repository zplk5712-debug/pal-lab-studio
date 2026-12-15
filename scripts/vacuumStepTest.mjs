// 진공 계산기 자체 검증용 — 실제 STEP 파일로 전체 파이프라인(파싱→내부/외부 판정→시뮬레이션)을
// Node에서 그대로 돌려봅니다. 브라우저 없이 빠르게 회귀 검증하는 용도입니다.
//
// 사용법: node scripts/vacuumStepTest.mjs "<STEP 파일 경로>"
import fs from "node:fs";
import path from "node:path";
import initOcct from "occt-import-js";
import {
  computeAssemblyMeshMetrics,
  mm2ToCm2,
  mm3ToLiters,
  bboxMaxDimensionMm,
  simulateFullVacuumProcess,
  calculateLeakLoad,
  tubeConductance,
  effectivePumpingSpeed,
  debugOccupancyStats,
  buildAutoClosureCapTriangles,
  debugLeakLocations,
  debugPortCapCandidates,
} from "../src/vacuumCalculatorUtils.js";

const VACUUM_MESH_QUALITY_TIERS = [
  { linearDeflection: 1, angularDeflection: 0.5, linearDeflectionType: "absolute_value", linearUnit: "millimeter" },
  { linearDeflection: 0.3, angularDeflection: 0.35, linearDeflectionType: "absolute_value", linearUnit: "millimeter" },
  { linearDeflection: 0.1, angularDeflection: 0.25, linearDeflectionType: "absolute_value", linearUnit: "millimeter" },
];

function extractPartMeshes(result) {
  const parts = [];
  const nameCounts = new Map();
  function uniqueName(base) {
    const count = (nameCounts.get(base) ?? 0) + 1;
    nameCounts.set(base, count);
    return count === 1 ? base : `${base} #${count}`;
  }
  (result.meshes ?? []).forEach((mesh, index) => {
    const positions = mesh.attributes?.position?.array;
    const triangleIndex = mesh.index?.array;
    if (!positions || !triangleIndex) return;
    parts.push({
      name: uniqueName(mesh.name?.trim() || `부품 ${index + 1}`),
      positions: new Float32Array(positions),
      index: new Uint32Array(triangleIndex),
    });
  });
  return parts;
}

function computeBBox(parts) {
  let bbox = null;
  parts.forEach((part) => {
    for (let i = 0; i < part.positions.length; i += 3) {
      const x = part.positions[i], y = part.positions[i + 1], z = part.positions[i + 2];
      if (!bbox) { bbox = { x: [x, x], y: [y, y], z: [z, z] }; continue; }
      bbox.x[0] = Math.min(bbox.x[0], x); bbox.x[1] = Math.max(bbox.x[1], x);
      bbox.y[0] = Math.min(bbox.y[0], y); bbox.y[1] = Math.max(bbox.y[1], y);
      bbox.z[0] = Math.min(bbox.z[0], z); bbox.z[1] = Math.max(bbox.z[1], z);
    }
  });
  return bbox ?? { x: [0, 1], y: [0, 1], z: [0, 1] };
}

async function main() {
  const filePath = process.argv[2];
  if (!filePath) {
    console.error("사용법: node scripts/vacuumStepTest.mjs <STEP 파일 경로>");
    process.exit(1);
  }
  const resolved = path.resolve(filePath);
  console.log("파일:", resolved);
  const buffer = fs.readFileSync(resolved);

  console.log("occt-import-js 로딩 중...");
  const occt = await initOcct();

  let result = null;
  for (const quality of VACUUM_MESH_QUALITY_TIERS) {
    const attempt = occt.ReadStepFile(new Uint8Array(buffer), quality);
    if (attempt?.success) {
      result = attempt;
      const triCount = (attempt.meshes ?? []).reduce((s, m) => s + (m.index?.array?.length ?? 0) / 3, 0);
      console.log(`파싱 성공 (품질 tier linearDeflection=${quality.linearDeflection}, 삼각형 ${triCount}개)`);
      break;
    }
  }
  if (!result) {
    console.error("STEP 파싱 실패");
    process.exit(1);
  }

  const parts = extractPartMeshes(result);
  const bbox = computeBBox(parts);
  console.log(`\n부품 수: ${parts.length}`);
  console.log(`바운딩박스 최대 길이: ${(bboxMaxDimensionMm(bbox) / 1000).toFixed(2)} m`);

  if (process.argv.includes("--dilate-sweep")) {
    for (const iters of [1, 2, 3, 4]) {
      const t0 = Date.now();
      const dbgD = debugOccupancyStats(parts, 8, 40, iters);
      console.log(`[디버그-dilate=${iters}] solid=${(dbgD.solidFraction * 100).toFixed(1)}% exterior=${(dbgD.exteriorFraction * 100).toFixed(1)}% enclosed=${(dbgD.enclosedEmptyFraction * 100).toFixed(1)}% (${Date.now() - t0}ms)`);
    }
    process.exit(0);
  }

  if (process.argv.includes("--find-leaks")) {
    const t0 = Date.now();
    const leaks = debugLeakLocations(parts);
    console.log(`\n[디버그-leaks] 후보 ${leaks.length}개 부품 (${Date.now() - t0}ms):`);
    leaks.slice(0, 20).forEach((l) => {
      console.log(`  ${l.name}: 새는 면적 ${l.leakAreaCm2.toFixed(1)}cm², 위치(mm)=[${l.centroid.map((v) => v.toFixed(0)).join(", ")}]`);
    });
    process.exit(0);
  }

  if (process.argv.includes("--port-cap-debug")) {
    const cands = debugPortCapCandidates(parts);
    console.log(`\n[디버그-port-cap] 후보 ${cands.length}개:`);
    cands.slice(0, 25).forEach((c) => {
      console.log(`  ${c.name}: area=${c.areaCm2.toFixed(1)}cm² coherence=${c.coherence.toFixed(2)} localExtent=${c.localExtentMm.toFixed(0)}mm`);
    });
    process.exit(0);
  }

  if (process.argv.includes("--cap-ends")) {
    const t0 = Date.now();
    const dbgC = debugOccupancyStats(parts, 8, 40, 1, true);
    console.log(`[디버그-capEnds] 격자=${dbgC.dims.join("x")} solid=${(dbgC.solidFraction * 100).toFixed(1)}% exterior=${(dbgC.exteriorFraction * 100).toFixed(1)}% enclosed=${(dbgC.enclosedEmptyFraction * 100).toFixed(1)}% (${Date.now() - t0}ms)`);
    process.exit(0);
  }

  const forceCapArgIdx = process.argv.indexOf("--force-cap");
  if (forceCapArgIdx !== -1) {
    const needles = process.argv[forceCapArgIdx + 1].split(",");
    const forceNames = new Set(parts.filter((p) => needles.some((n) => p.name.includes(n))).map((p) => p.name));
    console.log(`\n[디버그-force-cap] 강제 캡 대상 ${forceNames.size}개: ${[...forceNames].join(", ")}`);
    const t0 = Date.now();
    const m = computeAssemblyMeshMetrics(parts, { capEnds: true, forceCapPartNames: forceNames });
    const totalArea = m.reduce((s, x) => s + x.areaMm2, 0);
    const totalInward = m.reduce((s, x) => s + x.inwardAreaMm2, 0);
    console.log(`[디버그-force-cap] 내부(진공) 비율: ${((totalInward / totalArea) * 100).toFixed(1)}% (${Date.now() - t0}ms)`);
    process.exit(0);
  }

  const capTris = buildAutoClosureCapTriangles(parts);
  console.log(`\n[디버그] 자동 캡 삼각형 개수: ${capTris.length}`);

  const dbg = debugOccupancyStats(parts);
  console.log(`\n[디버그] 복셀 격자: ${dbg.dims.join("x")} = ${dbg.totalVoxels}개`);
  console.log(`[디버그] solid=${(dbg.solidFraction * 100).toFixed(1)}% exterior=${(dbg.exteriorFraction * 100).toFixed(1)}% enclosed=${(dbg.enclosedEmptyFraction * 100).toFixed(1)}%`);

  const isolateArgIdx = process.argv.indexOf("--isolate");
  if (isolateArgIdx !== -1) {
    const needle = process.argv[isolateArgIdx + 1];
    const match = parts.find((p) => p.name.includes(needle));
    if (!match) {
      console.log(`\n[디버그-isolate] "${needle}" 이름을 가진 부품을 못 찾음`);
      process.exit(1);
    }
    console.log(`\n[디버그-isolate] 단독 테스트: ${match.name} (정점 ${match.positions.length / 3}개)`);
    for (const cellMm of [8, 4, 2]) {
      const t0 = Date.now();
      const dbgSolo = debugOccupancyStats([match], cellMm, Math.max(20, cellMm * 5));
      console.log(`[디버그-isolate] cell=${cellMm}mm 격자=${dbgSolo.dims.join("x")} solid=${(dbgSolo.solidFraction * 100).toFixed(1)}% exterior=${(dbgSolo.exteriorFraction * 100).toFixed(1)}% enclosed=${(dbgSolo.enclosedEmptyFraction * 100).toFixed(1)}% (${Date.now() - t0}ms)`);
    }
    process.exit(0);
  }

  console.log("\n내부/외부 판정 계산 중(복셀 격자 + flood-fill)...");
  const t0 = Date.now();
  const metrics = computeAssemblyMeshMetrics(parts);
  console.log(`소요 시간: ${Date.now() - t0}ms`);

  const totalVolumeMm3 = metrics.reduce((s, m) => s + m.volumeMm3, 0);
  const totalAreaMm2 = metrics.reduce((s, m) => s + m.areaMm2, 0);
  const totalInwardMm2 = metrics.reduce((s, m) => s + m.inwardAreaMm2, 0);
  const totalOutwardMm2 = metrics.reduce((s, m) => s + m.outwardAreaMm2, 0);
  console.log(`\n총 부피: ${mm3ToLiters(totalVolumeMm3).toFixed(2)} L`);
  console.log(`전체 표면적: ${mm2ToCm2(totalAreaMm2).toFixed(1)} cm²`);
  console.log(`내부(진공) 표면적: ${mm2ToCm2(totalInwardMm2).toFixed(1)} cm² (${((totalInwardMm2/totalAreaMm2)*100).toFixed(1)}%)`);
  console.log(`외부(대기) 표면적: ${mm2ToCm2(totalOutwardMm2).toFixed(1)} cm² (${((totalOutwardMm2/totalAreaMm2)*100).toFixed(1)}%)`);

  console.log("\n--- 부품별 내부 비율 상위/하위 몇 개 ---");
  const sorted = [...metrics].sort((a, b) => b.areaMm2 - a.areaMm2).slice(0, 10);
  sorted.forEach((m) => {
    const pct = m.areaMm2 > 0 ? ((m.inwardAreaMm2 / m.areaMm2) * 100).toFixed(0) : "0";
    console.log(`  ${m.name}: 내부 ${pct}% (전체 ${mm2ToCm2(m.areaMm2).toFixed(0)}cm², 닫힘=${m.isClosed})`);
  });

  // --- 기본 펌프 조건으로 시뮬레이션 실행 ---
  const surfaces = metrics.map((m) => ({ areaCm2: mm2ToCm2(m.inwardAreaMm2), materialKey: "stainless_steel_polished" }));
  const volumeLiters = Math.max(mm3ToLiters(totalVolumeMm3), 0.1);

  const pipeDiameterCm = 10, pipeLengthCm = 10; // 기본값(내경100mm/길이100mm)
  const turboSpeedLps = 500, roughingSpeedLps = 5, ionPumpSpeedLpsTotal = 640;
  const cond = tubeConductance(pipeDiameterCm, pipeLengthCm);
  console.log(`\n터보 배관 컨덕턴스: ${cond.toFixed(1)} L/s, 실효 터보속도: ${effectivePumpingSpeed(turboSpeedLps, cond).toFixed(1)} L/s`);

  const leakLoadTorrLps = calculateLeakLoad("cf_metal_gasket", 4);

  const cfg = {
    volumeLiters,
    surfaces,
    roughingSpeedLps,
    turboUnitSpeedLps: turboSpeedLps,
    turboCount: 1,
    pipeDiameterCm,
    pipeLengthCm,
    ionPumpSpeedLpsTotal,
    baking: {
      heating: { startTemp: 24, targetTemp: 120, duration: 6 },
      holding: { temperature: 120, duration: 48 },
      cooling: { targetTemp: 24, duration: 24 },
    },
    targetPressureTorr: 2e-9,
    leakLoadTorrLps,
    preBakeTurboHours: 1,
  };

  console.log("\n--- 시뮬레이션 실행 (러핑300L/min, 터보500L/s, 이온640L/s, 48h/120도 베이킹) ---");
  const result2 = simulateFullVacuumProcess(cfg);

  console.log("\n주요 지점:");
  const picks = [0, 1, 3, 6, 9, 15, 25, 40, 55, 60, 65, 70, 79, 90, 103];
  picks.forEach((h) => {
    const p = result2.timeSeries.reduce((best, x) => (Math.abs(x.t - h) < Math.abs(best.t - h) ? x : best));
    console.log(`  t=${p.t.toFixed(1)}h T=${p.temperature.toFixed(0)}C P=${p.pressure.toExponential(2)} ${p.stageName}`);
  });

  console.log(`\n이온펌프 활성화: ${result2.ionPumpActivationHour?.toFixed(2)}h`);
  console.log(`터보 밸브 닫기: ${result2.turboDetachHour?.toFixed(2)}h (전환 조건은 기본값: 이온 2e-6@유지시작, 터보 냉각시작+8h)`);
  console.log(`최종 압력: ${result2.finalPressureTorr.toExponential(2)} Torr`);
  console.log(
    result2.targetReached
      ? `목표 ${cfg.targetPressureTorr.toExponential(1)} 도달: 베이크 시작 후 ${result2.targetReachedHoursFromBakeStart.toFixed(1)}h`
      : `목표 ${cfg.targetPressureTorr.toExponential(1)} 미달: ×${result2.shortfallFactor.toFixed(2)}`,
  );
  result2.warnings.forEach((w) => console.log(`  [${w.level}] ${w.message}`));

  // 냉각 구간에서 계단/평평한 구간이 있는지 자동 점검
  const cooling = result2.timeSeries.filter((p) => p.stageName === "냉각");
  let flatRun = 0, maxFlatRun = 0;
  for (let i = 1; i < cooling.length; i++) {
    const ratio = cooling[i].pressure / cooling[i - 1].pressure;
    if (ratio > 0.999 && ratio < 1.001) {
      flatRun++;
      maxFlatRun = Math.max(maxFlatRun, flatRun);
    } else {
      flatRun = 0;
    }
  }
  console.log(`\n냉각 구간 연속 평평 샘플 최대치: ${maxFlatRun} (5개 이상이면 계단/평평 구간 의심)`);
}

main().catch((err) => {
  console.error("에러:", err);
  process.exit(1);
});
