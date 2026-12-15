// 설계 비교표(스윕): 베이크 유지시간 × 이온펌프 규격 × 터보 대수 조합별 압력.
// 목표 압력 기준 없이, 베이크아웃 전체(냉각 포함) 종료 시점 / 그 후 24h / 48h 압력(상수 범위 포함)만 보여줍니다.
import { useState } from "react";
import { CF_PORT_SIZES, ION_PUMPS } from "./vacuumCalculatorData";
import { sweepVacuumDesign } from "./vacuumCalculatorUtils";

function parseNumberList(text) {
  return String(text)
    .split(/[,\s]+/)
    .map((token) => Number(token))
    .filter((value) => Number.isFinite(value) && value >= 0);
}

function formatExp(value) {
  return Number.isFinite(value) ? value.toExponential(1) : "-";
}

function formatRange(min, max) {
  if (!Number.isFinite(min) || !Number.isFinite(max)) {
    return "-";
  }
  if (min / max > 0.95) {
    return formatExp(min);
  }
  return `${formatExp(min)}~${formatExp(max)}`;
}

function SweepCell({ cell, index }) {
  const value = cell.nominal.checkpoints[index].pressureTorr;
  const range = cell.envelope.checkpoints[index];
  return (
    <td style={{ whiteSpace: "nowrap" }}>
      <strong>{formatExp(value)}</strong>
      {range.min / range.max <= 0.95 ? (
        <>
          <br />
          <span>({formatRange(range.min, range.max)})</span>
        </>
      ) : null}
      {index === 0 && cell.nominal.errorCount > 0 ? (
        <>
          <br />
          <span title={cell.nominal.warnings.map((w) => w.message).join("\n")}>⚠ 전환 오류 {cell.nominal.errorCount}</span>
        </>
      ) : null}
    </td>
  );
}

function checkpointHeader(offsetHours) {
  return offsetHours === 0 ? "종료" : `+${offsetHours}h`;
}

// props:
//   buildBaseConfig(): 현재 입력값으로 만든 시뮬레이션 조건
//   ionTotalSpeedFor(unitSpeedLps, count, portSizeKey): 포트 컨덕턴스(+NEG) 반영 실효 합계
//   defaultIonCount, defaultPortSizeKey, defaultTurboCount, defaultHoldingHours
// (목표 압력 기준·최소 유지시간 탐색은 두지 않습니다 — 압력 값만 비교)
export default function VacuumDesignSweep({
  buildBaseConfig,
  ionTotalSpeedFor,
  defaultIonCount,
  defaultPortSizeKey,
  defaultTurboCount,
  defaultHoldingHours,
}) {
  const [holdingText, setHoldingText] = useState(() =>
    Array.from(new Set([12, 24, 36, 48, 72, Number(defaultHoldingHours) || 48])).sort((a, b) => a - b).join(", "),
  );
  const [ionSpecText, setIonSpecText] = useState("240, 320, 480");
  const [ionCount, setIonCount] = useState(Math.max(1, defaultIonCount || 1));
  const [portSizeKey, setPortSizeKey] = useState(defaultPortSizeKey);
  const [turboCountText, setTurboCountText] = useState(() => Array.from(new Set([1, 2, defaultTurboCount || 1])).sort().join(", "));
  const [progress, setProgress] = useState(null);
  const [result, setResult] = useState(null);
  const [error, setError] = useState("");

  const running = progress != null;

  async function handleRun() {
    setError("");
    const holdingHoursList = parseNumberList(holdingText);
    const ionSpecs = parseNumberList(ionSpecText).filter((v) => v > 0);
    const turboCounts = parseNumberList(turboCountText).map((v) => Math.round(v));
    const count = Math.max(1, Math.round(Number(ionCount) || 1));
    if (!holdingHoursList.length || !ionSpecs.length || !turboCounts.length) {
      setError("유지시간·이온펌프 규격·터보 대수 목록을 숫자로 입력하세요 (쉼표로 구분).");
      return;
    }
    const port = CF_PORT_SIZES.find((p) => p.key === portSizeKey) ?? CF_PORT_SIZES[0];
    const ionOptions = ionSpecs.map((spec) => ({
      label: `${spec} L/s × ${count} (${port.label})`,
      ionPumpSpeedLpsTotal: ionTotalSpeedFor(spec, count, port.key),
    }));
    setProgress({ done: 0, total: 1 });
    setResult(null);
    try {
      const sweep = await sweepVacuumDesign(buildBaseConfig(), {
        holdingHoursList,
        ionOptions,
        turboCounts,
        onProgress: (done, total) => setProgress({ done, total }),
      });
      setResult(sweep);
    } catch (sweepError) {
      setError(sweepError instanceof Error ? sweepError.message : "비교표 계산 중 오류가 발생했습니다.");
    } finally {
      setProgress(null);
    }
  }

  const nonCatalogSpecs = parseNumberList(ionSpecText).filter((v) => v > 0 && !ION_PUMPS.some((p) => p.speedLps === v));

  return (
    <div>
      <p className="graph-text">
        조합마다 전체 공정을 기준값 + 불확실 상수 낙관/비관 코너로 3번씩 돌립니다. 각 유지시간마다 베이크아웃(냉각 포함) 종료
        시점, 그 후 24h, 48h 압력(Torr)을 보여주고, 괄호는 상수 범위입니다. 전환 조건·승온/냉각 시간은 위 입력값을 그대로 씁니다.
      </p>
      <div className="load-shape-fields">
        <div className="field">
          <span>베이크 유지시간 목록 (h)</span>
          <input type="text" value={holdingText} onChange={(event) => setHoldingText(event.target.value)} />
        </div>
        <div className="field">
          <span>이온펌프 1대 규격 목록 (L/s)</span>
          <input type="text" value={ionSpecText} onChange={(event) => setIonSpecText(event.target.value)} />
        </div>
        <div className="field">
          <span>이온펌프 대수</span>
          <input type="number" min="1" value={ionCount} onChange={(event) => setIonCount(event.target.value)} />
        </div>
      </div>
      <div className="load-shape-fields">
        <div className="field">
          <span>이온펌프 포트</span>
          <select value={portSizeKey} onChange={(event) => setPortSizeKey(event.target.value)}>
            {CF_PORT_SIZES.map((port) => (
              <option key={port.key} value={port.key}>
                {port.label}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <span>터보 대수 목록</span>
          <input type="text" value={turboCountText} onChange={(event) => setTurboCountText(event.target.value)} />
        </div>
      </div>
      {nonCatalogSpecs.length ? (
        <p className="graph-text">참고: {nonCatalogSpecs.join(", ")} L/s는 카탈로그 목록에 없는 규격입니다(계산은 그대로 진행).</p>
      ) : null}
      <button type="button" className="button" onClick={handleRun} disabled={running}>
        {running ? `계산 중… ${progress.done}/${progress.total}` : "비교표 계산"}
      </button>
      {error ? <p className="error">{error}</p> : null}

      {result ? (
        <div className="compare-table-wrap" style={{ marginTop: 12 }}>
          <table className="compare-table">
            <thead>
              <tr>
                <th rowSpan={2}>이온펌프 (실효 합계)</th>
                <th rowSpan={2}>터보</th>
                {result.holdingHoursList.map((hours) => (
                  <th key={hours} colSpan={result.checkpointHours.length}>
                    유지 {hours}h
                  </th>
                ))}
              </tr>
              <tr>
                {result.holdingHoursList.map((hours) =>
                  result.checkpointHours.map((offset) => <th key={`${hours}-${offset}`}>{checkpointHeader(offset)}</th>),
                )}
              </tr>
            </thead>
            <tbody>
              {result.rows.map((row) => (
                <tr key={`${row.ionLabel}-${row.turboCount}`}>
                  <td>
                    {row.ionLabel}
                    <br />
                    <span>{row.ionPumpSpeedLpsTotal.toFixed(0)} L/s</span>
                  </td>
                  <td>×{row.turboCount}</td>
                  {row.cells.map((cell) =>
                    result.checkpointHours.map((offset, index) => (
                      <SweepCell key={`${cell.holdingHours}-${offset}`} cell={cell} index={index} />
                    )),
                  )}
                </tr>
              ))}
            </tbody>
          </table>
          <p className="graph-text">
            "종료" = 승온·유지·냉각이 모두 끝난 시점. 터보 대수는 베이크 중 압력과 압력 조건 전환 시점에만 영향을 줍니다(모델상
            탈기율은 배기속도와 무관해, 터보를 닫은 뒤의 압력은 이온펌프가 정함).
          </p>
        </div>
      ) : null}
    </div>
  );
}
