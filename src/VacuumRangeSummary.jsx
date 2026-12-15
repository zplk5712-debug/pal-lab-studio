// 시뮬레이션 결과 요약: 목표 도달 여부·도달 시간·부족 배수(불확실 상수 범위 포함), 전환 경고,
// 상수별 민감도(현장 로그 피팅 우선순위)와 현재 모델 파라미터 표.
import { VACUUM_MODEL_PARAMETERS } from "./vacuumCalculatorData";

function exp2(value) {
  return Number.isFinite(value) ? value.toExponential(2) : "-";
}

function hours(value) {
  return Number.isFinite(value) ? `${value.toFixed(1)}h` : "-";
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
  const target = nominal.targetPressureTorr;
  const errors = nominal.warnings.filter((w) => w.level === "error");
  const warns = nominal.warnings.filter((w) => w.level !== "error");

  let verdict;
  if (envelope.reachedAll) {
    verdict = (
      <>
        <strong style={{ color: "#16a34a" }}>도달</strong> — 베이크 시작 후 {hours(nominal.targetReachedHoursFromBakeStart)}
        {envelope.reachHoursFromBakeStartMin !== envelope.reachHoursFromBakeStartMax
          ? ` (범위 ${hours(envelope.reachHoursFromBakeStartMin)} ~ ${hours(envelope.reachHoursFromBakeStartMax)})`
          : ""}
      </>
    );
  } else if (envelope.reachedAny) {
    verdict = (
      <>
        <strong style={{ color: "#ca8a04" }}>불확실</strong> — 상수 범위 일부에서만 도달
        {nominal.targetReached ? ` (기준값: 베이크 시작 후 ${hours(nominal.targetReachedHoursFromBakeStart)})` : " (기준값: 미달)"}, 최악
        목표의 ×{envelope.shortfallFactorMax.toFixed(2)}
      </>
    );
  } else {
    verdict = (
      <>
        <strong style={{ color: "#dc2626" }}>미달</strong> — 최종압이 목표의 ×{nominal.shortfallFactor?.toFixed(2)}
        {envelope.finalPressureMin !== envelope.finalPressureMax ? ` (범위 ×${(envelope.finalPressureMin / target).toFixed(2)} ~ ×${envelope.shortfallFactorMax.toFixed(2)})` : ""}
      </>
    );
  }

  return (
    <div>
      <div className="load-preview-grid">
        <div className="load-preview-metric">
          <span>목표 {exp2(target)} Torr</span>
          <strong>{verdict}</strong>
        </div>
        <div className="load-preview-metric">
          <span>최종 압력 (관찰 구간 끝)</span>
          <strong>
            {exp2(nominal.finalPressureTorr)} Torr
            {envelope.finalPressureMin !== envelope.finalPressureMax
              ? ` (범위 ${exp2(envelope.finalPressureMin)} ~ ${exp2(envelope.finalPressureMax)})`
              : ""}
          </strong>
        </div>
        <div className="load-preview-metric">
          <span>이온펌프 ON / 터보 밸브 닫기 (기준값)</span>
          <strong>
            {nominal.ionPumpActivationHour != null ? `${nominal.ionPumpActivationHour.toFixed(1)}h` : "안 켜짐"} /{" "}
            {nominal.turboDetachHour != null ? `${nominal.turboDetachHour.toFixed(1)}h` : "안 닫힘"}
          </strong>
        </div>
        <div className="load-preview-metric">
          <span>전체 공정 시간 (관찰 포함)</span>
          <strong>{hours(nominal.totalTimeToUHVHours)}</strong>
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
          하한·상한으로 바꿨을 때 결과이며, 최종압 영향이 큰 순서가 피팅 우선순위입니다.
        </p>
        <div className="compare-table-wrap">
          <table className="compare-table">
            <thead>
              <tr>
                <th>상수</th>
                <th>하한 / 기본 / 상한</th>
                <th>최종압 (하한 → 상한)</th>
                <th>도달 시간 (하한 → 상한)</th>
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
                  <td>
                    {exp2(row.low.finalPressureTorr)} → {exp2(row.high.finalPressureTorr)} (×{row.finalPressureSpread.toFixed(2)})
                  </td>
                  <td>
                    {row.low.targetReached ? hours(row.low.reachHours) : "미달"} → {row.high.targetReached ? hours(row.high.reachHours) : "미달"}
                  </td>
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
                    <td colSpan={2}>범위 미설정</td>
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
