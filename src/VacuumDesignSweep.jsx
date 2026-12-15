// 설계 비교표(스윕): 베이크 유지시간 × 이온펌프 규격 × 터보 대수 조합별 최종압·도달시간.
// 목표를 맞추는 최소 유지시간(기준값 / 불확실 범위 전체 보수 판정)도 함께 찾습니다.
// 작업 가능한 시간이 한정돼 "얼마나 줄여도 되는지"를 보는 용도입니다.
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

const CELL_OK = { background: "rgba(34,197,94,0.14)" };
const CELL_PARTIAL = { background: "rgba(250,204,21,0.16)" };
const CELL_FAIL = { background: "rgba(248,113,113,0.12)" };

function SweepCell({ cell }) {
  const { nominal, envelope } = cell;
  const style = envelope.reachedAll ? CELL_OK : envelope.reachedAny ? CELL_PARTIAL : CELL_FAIL;
  return (
    <td style={{ ...style, whiteSpace: "nowrap" }}>
      {nominal.targetReached ? (
        <strong>✔ {nominal.targetReachedHoursFromBakeStart.toFixed(0)}h</strong>
      ) : (
        <strong>✘ ×{nominal.shortfallFactor?.toFixed(1)}</strong>
      )}
      <br />
      <span>{formatRange(envelope.finalPressureMin, envelope.finalPressureMax)}</span>
      {nominal.errorCount > 0 ? (
        <>
          <br />
          <span title={nominal.warnings.map((w) => w.code).join(", ")}>⚠ 전환 오류 {nominal.errorCount}</span>
        </>
      ) : null}
    </td>
  );
}

function MinHoldingCell({ found, maxHoldingHours }) {
  if (!found) {
    return <td>-</td>;
  }
  if (found.hours == null) {
    return <td style={CELL_FAIL}>{maxHoldingHours}h로도 미달</td>;
  }
  return (
    <td style={CELL_OK}>
      <strong>{found.hours}h</strong>
      {found.envelope.reachHoursFromBakeStartMax != null ? (
        <>
          <br />
          <span>도달 베이크+{found.envelope.reachHoursFromBakeStartMax.toFixed(0)}h</span>
        </>
      ) : null}
    </td>
  );
}

// props:
//   buildBaseConfig(): 현재 입력값으로 만든 시뮬레이션 조건(목표압력 포함)
//   ionTotalSpeedFor(unitSpeedLps, count, portSizeKey): 포트 컨덕턴스(+NEG) 반영 실효 합계
//   defaultIonCount, defaultPortSizeKey, defaultTurboCount, defaultHoldingHours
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
  const [maxHoldingHours, setMaxHoldingHours] = useState(96);
  const [resolutionHours, setResolutionHours] = useState(2);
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
        maxHoldingHours: Math.max(1, Number(maxHoldingHours) || 96),
        resolutionHours: Math.max(0.5, Number(resolutionHours) || 2),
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
        조합마다 전체 공정을 기준값 + 불확실 상수 낙관/비관 코너로 3번씩 돌립니다. 칸 색: 초록 = 범위 전체 도달, 노랑 = 일부만
        도달, 빨강 = 미달. ✔ 뒤 숫자는 베이크(가열) 시작부터 목표 도달까지 시간, ✘ 뒤 숫자는 최종압이 목표의 몇 배인지입니다.
        전환 조건·승온/냉각 시간·목표압력은 위 입력값을 그대로 씁니다.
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
        <div className="field">
          <span>최소 유지시간 탐색: 최대 / 간격 (h)</span>
          <div style={{ display: "flex", gap: 6 }}>
            <input type="number" min="1" value={maxHoldingHours} onChange={(event) => setMaxHoldingHours(event.target.value)} />
            <input type="number" min="0.5" step="0.5" value={resolutionHours} onChange={(event) => setResolutionHours(event.target.value)} />
          </div>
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
                <th>이온펌프 (실효 합계)</th>
                <th>터보</th>
                {result.holdingHoursList.map((hours) => (
                  <th key={hours}>유지 {hours}h</th>
                ))}
                <th>최소 유지시간 (기준값)</th>
                <th>최소 유지시간 (범위 전체)</th>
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
                  {row.cells.map((cell) => (
                    <SweepCell key={cell.holdingHours} cell={cell} />
                  ))}
                  <MinHoldingCell found={row.minHolding.nominal} maxHoldingHours={result.maxHoldingHours} />
                  <MinHoldingCell found={row.minHolding.conservative} maxHoldingHours={result.maxHoldingHours} />
                </tr>
              ))}
            </tbody>
          </table>
          <p className="graph-text">
            목표 {formatExp(result.targetPressureTorr)} Torr · 최소 유지시간은 {result.resolutionHours}h 간격 이분탐색(유지시간이 길수록
            유리하다는 단조성 가정). 터보 대수는 베이크 중 압력과 압력 조건 전환 시점에만 영향을 줍니다(모델상 탈기율은
            배기속도와 무관해, 터보를 닫은 뒤의 최종압은 이온펌프가 정함).
          </p>
        </div>
      ) : null}
    </div>
  );
}
