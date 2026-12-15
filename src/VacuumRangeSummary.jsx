// 시뮬레이션 결과 요약: 목표 압력 기준 없이 압력 값만 보여줍니다.
// 베이크아웃 전체(냉각 포함) 종료 시점 / 그 후 24h / 48h 압력(불확실 상수 범위 포함), 전환 경고,
// 상수별 민감도(현장 로그 피팅 우선순위)와 현재 모델 파라미터 표.
import { VACUUM_MODEL_PARAMETERS } from "./vacuumCalculatorData";

function exp2(value) {
  return Number.isFinite(value) ? value.toExponential(2) : "-";
}

function hours(value) {
  return Number.isFinite(value) ? `${value.toFixed(1)}h` : "-";
}

function checkpointLabel(offsetHours) {
  return offsetHours === 0 ? "베이크아웃 종료 시점" : `종료 후 ${offsetHours}h`;
}

function formatParamValue(value) {
  if (!Number.isFinite(value)) {
    return "-";
  }
  if (Math.abs(value) < 1e-3) {
    return value.toExponential(1);
  }
  return Number(value.toFixed(3)).toString();
}

export default function VacuumRangeSummary({ result }) {
  const { nominal, envelope, sensitivity } = result;
  const errors = nominal.warnings.filter((w) => w.level === "error");
  const warns = nominal.warnings.filter((w) => w.level !== "error");

  return (
    <div>
      <div className="load-preview-grid">
        {nominal.checkpoints.map((checkpoint, i) => {
          const range = envelope.checkpoints[i];
          return (
            <div className="load-preview-metric" key={checkpoint.offsetHours}>
              <span>
                {checkpointLabel(checkpoint.offsetHours)} ({hours(checkpoint.t)}, 벽 {checkpoint.temperatureC.toFixed(1)}°C)
              </span>
              <strong>
                {exp2(checkpoint.pressureTorr)} Torr
                {range.min !== range.max ? ` (범위 ${exp2(range.min)} ~ ${exp2(range.max)})` : ""}
              </strong>
            </div>
          );
        })}
        <div className="load-preview-metric">
          <span>이온펌프 ON / 터보 밸브 닫기 (기준값)</span>
          <strong>
            {nominal.ionPumpActivationHour != null ? `${nominal.ionPumpActivationHour.toFixed(1)}h` : "안 켜짐"} /{" "}
            {nominal.turboDetachHour != null ? `${nominal.turboDetachHour.toFixed(1)}h` : "안 닫힘"}
          </strong>
        </div>
      </div>

      {errors.length || warns.length ? (
        <div className="note-box" style={{ marginTop: 8 }}>
          {errors.map((w) => (
            <p key={w.code + w.message} className="error" style={{ margin: "4px 0" }}>
              ✘ {w.message}
            </p>
          ))}
          {warns.map((w) => (
            <p key={w.code + w.message} style={{ margin: "4px 0" }}>
              ⚠ {w.message}
            </p>
          ))}
        </div>
      ) : null}

      <details style={{ marginTop: 8 }}>
        <summary>불확실 상수 민감도 · 모델 파라미터 (현장 로그 피팅 대상, {envelope.runCount}회 계산)</summary>
        <p className="graph-text">
          근거가 약한 상수는 vacuumCalculatorData.js의 VACUUM_MODEL_PARAMETERS 한곳에 하한/기본/상한으로 있습니다. 아래는 하나씩
          하한·상한으로 바꿨을 때 세 시점의 압력이며, 영향이 큰 순서가 피팅 우선순위입니다.
        </p>
        <div className="compare-table-wrap">
          <table className="compare-table">
            <thead>
              <tr>
                <th>상수</th>
                <th>하한 / 기본 / 상한</th>
                {nominal.checkpoints.map((checkpoint) => (
                  <th key={checkpoint.offsetHours}>{checkpointLabel(checkpoint.offsetHours)} (하한 → 상한)</th>
                ))}
                <th>근거</th>
              </tr>
            </thead>
            <tbody>
              {sensitivity.map((row) => (
                <tr key={row.key}>
                  <td>{row.label}</td>
                  <td>
                    {row.values.map(formatParamValue).join(" / ")} {row.unit}
                  </td>
                  {row.low.map((lowValue, i) => (
                    <td key={i}>
                      {exp2(lowValue)} → {exp2(row.high[i])}
                    </td>
                  ))}
                  <td>{row.basis}</td>
                </tr>
              ))}
              {Object.entries(VACUUM_MODEL_PARAMETERS)
                .filter(([, spec]) => spec.low === spec.high)
                .map(([key, spec]) => (
                  <tr key={key}>
                    <td>{spec.label}</td>
                    <td>
                      {formatParamValue(spec.nominal)} {spec.unit} (고정)
                    </td>
                    <td colSpan={nominal.checkpoints.length}>범위 미설정</td>
                    <td>{spec.basis}</td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
}
