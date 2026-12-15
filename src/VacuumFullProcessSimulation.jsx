import { memo, useState } from "react";

const CHART_WIDTH = 760;
const CHART_HEIGHT = 340;
const MARGIN = { top: 24, right: 56, bottom: 36, left: 56 };
const STAGE_COLORS = [
  "rgba(94,234,212,0.08)",
  "rgba(96,165,250,0.08)",
  "rgba(251,191,36,0.08)",
  "rgba(196,181,253,0.08)",
  "rgba(248,113,113,0.08)",
  "rgba(163,230,53,0.08)",
];

function safeLog10(value) {
  return Math.log10(Math.max(value, 1e-15));
}

function formatTorr(value) {
  if (!Number.isFinite(value)) {
    return "-";
  }
  return value.toExponential(2);
}

function formatHours(value) {
  if (!Number.isFinite(value)) {
    return "-";
  }
  if (value < 1) {
    return `${(value * 60).toFixed(0)}분`;
  }
  if (value < 48) {
    return `${value.toFixed(1)}시간`;
  }
  return `${(value / 24).toFixed(1)}일`;
}

// band: [{t, min, max}] — 불확실 상수 범위(여러 파라미터 세트)의 시점별 최소~최대 압력(선택)
function VacuumFullProcessSimulation({ simulation, band = null }) {
  const [sliderIndex, setSliderIndex] = useState(0);

  const { timeSeries, stageBoundaries, turboDetachHour, ionPumpActivationHour } = simulation;

  const maxT = timeSeries[timeSeries.length - 1]?.t ?? 1;
  const logValues = timeSeries.map((point) => safeLog10(point.pressure));
  (band ?? []).forEach((point) => {
    logValues.push(safeLog10(point.min), safeLog10(point.max));
  });
  const minLog = Math.min(...logValues);
  const maxLog = Math.max(...logValues, safeLog10(760));

  const temperatures = timeSeries.map((point) => point.temperature);
  const minTemp = Math.min(...temperatures);
  const maxTemp = Math.max(...temperatures, minTemp + 1);

  const plotWidth = CHART_WIDTH - MARGIN.left - MARGIN.right;
  const plotHeight = CHART_HEIGHT - MARGIN.top - MARGIN.bottom;

  const xScale = (t) => MARGIN.left + (t / maxT) * plotWidth;
  const yScale = (logP) => MARGIN.top + ((maxLog - logP) / (maxLog - minLog || 1)) * plotHeight;
  const tempScale = (temp) => MARGIN.top + ((maxTemp - temp) / (maxTemp - minTemp || 1)) * plotHeight;

  // 시뮬레이션 중간 수치를 눈으로 바로 읽을 수 있도록, 양 끝뿐 아니라 중간 눈금도 표시합니다.
  // 압력은 10⁻²/10⁻⁴/10⁻⁶/10⁻⁸ Torr, 온도는 24/50/80/100°C 고정 기준선(현재 데이터 범위
  // 안에 드는 값만 표시).
  // 실제 최저/최고 라벨과 값이 겹치면 텍스트가 중복 표시되므로, 그 근처(축 범위의 3% 이내)
  // 고정 눈금은 제외합니다.
  const logRangeGuard = Math.max(maxLog - minLog, 1e-6) * 0.03;
  const pressureTicks = [-2, -4, -6, -8].filter(
    (logTick) => logTick >= minLog + logRangeGuard && logTick <= maxLog - logRangeGuard,
  );
  const tempRangeGuard = Math.max(maxTemp - minTemp, 1e-6) * 0.03;
  const tempTicks = [24, 50, 80, 100].filter(
    (tempTick) => tempTick >= minTemp + tempRangeGuard && tempTick <= maxTemp - tempRangeGuard,
  );

  const pressurePath = timeSeries
    .map((point, index) => {
      const x = xScale(point.t);
      const y = yScale(safeLog10(point.pressure));
      return `${index === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");

  const temperaturePath = timeSeries
    .map((point, index) => {
      const x = xScale(point.t);
      const y = tempScale(point.temperature);
      return `${index === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");

  const bandPath = band?.length
    ? [
        ...band.map((point, index) => `${index === 0 ? "M" : "L"}${xScale(point.t).toFixed(1)},${yScale(safeLog10(point.max)).toFixed(1)}`),
        ...band
          .slice()
          .reverse()
          .map((point) => `L${xScale(point.t).toFixed(1)},${yScale(safeLog10(point.min)).toFixed(1)}`),
        "Z",
      ].join(" ")
    : null;

  const selectedPoint = timeSeries[sliderIndex] ?? timeSeries[0];
  const markerX = xScale(selectedPoint.t);
  const markerY = yScale(safeLog10(selectedPoint.pressure));

  // 마커 라벨 박스가 화면 밖으로 나가지 않도록 좌/우 중 여유 있는 쪽에 붙인다.
  const labelBoxWidth = 200;
  const labelBoxHeight = 84;
  const labelX = markerX + labelBoxWidth + 16 > CHART_WIDTH - MARGIN.right ? markerX - labelBoxWidth - 14 : markerX + 14;
  const labelY = Math.min(Math.max(markerY - labelBoxHeight / 2, MARGIN.top), CHART_HEIGHT - MARGIN.bottom - labelBoxHeight);

  return (
    <div className="vacuum-sim">
      <div className="vacuum-sim__legend">
        <span><span className="vacuum-sim__swatch" style={{ background: "#38bdf8" }} /> 압력 (좌측 축, 로그)</span>
        <span><span className="vacuum-sim__swatch" style={{ background: "#fb923c" }} /> 온도 (우측 축)</span>
        {bandPath ? (
          <span><span className="vacuum-sim__swatch" style={{ background: "rgba(56,189,248,0.3)" }} /> 불확실 상수 범위</span>
        ) : null}
        <span><span className="vacuum-sim__swatch" style={{ background: "#f87171" }} /> 터보 밸브 닫기 시작</span>
        <span><span className="vacuum-sim__swatch" style={{ background: "#5eead4" }} /> 이온펌프 액티베이션</span>
      </div>

      <svg viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`} className="vacuum-sim__chart" role="img">
        {stageBoundaries.map((stage, index) => (
          <rect
            key={stage.stageName + index}
            x={xScale(stage.startTime)}
            y={MARGIN.top}
            width={Math.max(xScale(stage.endTime) - xScale(stage.startTime), 0)}
            height={plotHeight}
            fill={STAGE_COLORS[index % STAGE_COLORS.length]}
          />
        ))}

        {/* 결과 시점: 베이크아웃(냉각 포함) 종료 / +24h / +48h */}
        {(simulation.checkpoints ?? []).map((checkpoint) => (
          <g key={checkpoint.offsetHours}>
            <circle
              cx={xScale(checkpoint.t)}
              cy={yScale(safeLog10(checkpoint.pressureTorr))}
              r="4"
              fill="#facc15"
              stroke="#0f172a"
              strokeWidth="1"
            />
            <text
              x={xScale(checkpoint.t)}
              y={yScale(safeLog10(checkpoint.pressureTorr)) - 8}
              textAnchor="middle"
              className="vacuum-sim__label"
            >
              {checkpoint.offsetHours === 0 ? "종료" : `+${checkpoint.offsetHours}h`} {formatTorr(checkpoint.pressureTorr)}
            </text>
          </g>
        ))}

        {turboDetachHour != null ? (
          <line x1={xScale(turboDetachHour)} y1={MARGIN.top} x2={xScale(turboDetachHour)} y2={CHART_HEIGHT - MARGIN.bottom} stroke="#f87171" strokeDasharray="4 3" />
        ) : null}
        {ionPumpActivationHour != null ? (
          <line x1={xScale(ionPumpActivationHour)} y1={MARGIN.top} x2={xScale(ionPumpActivationHour)} y2={CHART_HEIGHT - MARGIN.bottom} stroke="#5eead4" strokeDasharray="2 3" />
        ) : null}

        {/* 온도 곡선 (우측 축) */}
        <path d={temperaturePath} fill="none" stroke="#fb923c" strokeWidth="1.5" strokeDasharray="5 3" opacity="0.85" />
        {/* 압력 곡선 (좌측 축, 메인) */}
        {bandPath ? <path d={bandPath} fill="rgba(56,189,248,0.22)" stroke="none" /> : null}
        <path d={pressurePath} fill="none" stroke="#38bdf8" strokeWidth="2.5" />

        <line x1={xScale(selectedPoint.t)} y1={MARGIN.top} x2={xScale(selectedPoint.t)} y2={CHART_HEIGHT - MARGIN.bottom} stroke="#facc15" strokeWidth="1" strokeDasharray="2 2" opacity="0.6" />
        <circle cx={markerX} cy={markerY} r="6" fill="#facc15" stroke="#0b1220" strokeWidth="1.5" />
        <circle cx={xScale(selectedPoint.t)} cy={tempScale(selectedPoint.temperature)} r="5" fill="#fb923c" stroke="#0b1220" strokeWidth="1.5" />

        {/* 한눈에 보이는 마커 정보 박스 */}
        <g transform={`translate(${labelX}, ${labelY})`}>
          <rect width={labelBoxWidth} height={labelBoxHeight} rx="8" fill="#0f1b2d" stroke="#334155" />
          <text x="10" y="20" className="vacuum-sim__label vacuum-sim__label--strong">{formatHours(selectedPoint.t)} 경과</text>
          <text x="10" y="38" className="vacuum-sim__label">압력 {formatTorr(selectedPoint.pressure)} Torr</text>
          <text x="10" y="54" className="vacuum-sim__label">온도 {selectedPoint.temperature.toFixed(0)}°C</text>
          <text x="10" y="70" className="vacuum-sim__label">{selectedPoint.stageName}</text>
        </g>

        <line x1={MARGIN.left} y1={MARGIN.top} x2={MARGIN.left} y2={CHART_HEIGHT - MARGIN.bottom} stroke="#334155" />
        <line x1={MARGIN.left} y1={CHART_HEIGHT - MARGIN.bottom} x2={CHART_WIDTH - MARGIN.right} y2={CHART_HEIGHT - MARGIN.bottom} stroke="#334155" />
        <line x1={CHART_WIDTH - MARGIN.right} y1={MARGIN.top} x2={CHART_WIDTH - MARGIN.right} y2={CHART_HEIGHT - MARGIN.bottom} stroke="#3a2b1f" />

        {/* 좌측 축(압력, 로그): 실제 데이터의 최고/최저값 (항상 표시) */}
        <text x={MARGIN.left - 8} y={MARGIN.top + 4} textAnchor="end" className="vacuum-sim__label">{formatTorr(10 ** maxLog)}</text>
        <text x={MARGIN.left - 8} y={CHART_HEIGHT - MARGIN.bottom} textAnchor="end" className="vacuum-sim__label">{formatTorr(10 ** minLog)} Torr</text>

        {/* 우측 축(온도): 실제 데이터의 최고/최저값 (항상 표시) */}
        <text x={CHART_WIDTH - MARGIN.right + 8} y={MARGIN.top + 4} className="vacuum-sim__label" fill="#fb923c">{maxTemp.toFixed(0)}°C</text>
        <text x={CHART_WIDTH - MARGIN.right + 8} y={CHART_HEIGHT - MARGIN.bottom} className="vacuum-sim__label" fill="#fb923c">{minTemp.toFixed(0)}°C</text>

        {/* 좌측 축(압력, 로그): 2/4/6/8승 고정 기준선 (중간 수치 확인용) */}
        {pressureTicks.map((logTick, index) => {
          const y = yScale(logTick);
          const isEdge = index === 0 || index === pressureTicks.length - 1;
          return (
            <g key={`p-tick-${index}`}>
              <line
                x1={MARGIN.left}
                y1={y}
                x2={CHART_WIDTH - MARGIN.right}
                y2={y}
                stroke="#1e293b"
                strokeWidth="1"
                strokeDasharray={isEdge ? undefined : "3 4"}
              />
              <line x1={MARGIN.left - 4} y1={y} x2={MARGIN.left} y2={y} stroke="#334155" />
              <text x={MARGIN.left - 8} y={y + 3} textAnchor="end" className="vacuum-sim__label">
                {formatTorr(10 ** logTick)}
                {index === pressureTicks.length - 1 ? " Torr" : ""}
              </text>
            </g>
          );
        })}

        {/* 우측 축(온도): 24/50/80/100도 고정 기준선 (중간 수치 확인용) */}
        {tempTicks.map((tempTick, index) => {
          const y = tempScale(tempTick);
          return (
            <g key={`t-tick-${index}`}>
              <line x1={CHART_WIDTH - MARGIN.right} y1={y} x2={CHART_WIDTH - MARGIN.right + 4} y2={y} stroke="#3a2b1f" />
              <text x={CHART_WIDTH - MARGIN.right + 8} y={y + 3} className="vacuum-sim__label" fill="#fb923c">
                {tempTick.toFixed(0)}°C
              </text>
            </g>
          );
        })}

        <text x={MARGIN.left} y={CHART_HEIGHT - 6} className="vacuum-sim__label">0h</text>
        <text x={CHART_WIDTH - MARGIN.right} y={CHART_HEIGHT - 6} textAnchor="end" className="vacuum-sim__label">{formatHours(maxT)}</text>
      </svg>

      <input
        type="range"
        min={0}
        max={timeSeries.length - 1}
        value={sliderIndex}
        onChange={(event) => setSliderIndex(Number(event.target.value))}
        className="vacuum-sim__slider"
      />

      <div className="vacuum-sim__readout">
        <span>경과 시간: <strong>{formatHours(selectedPoint.t)}</strong></span>
        <span>압력: <strong>{formatTorr(selectedPoint.pressure)} Torr</strong></span>
        <span>온도: <strong>{selectedPoint.temperature.toFixed(0)}°C</strong></span>
        <span>활성 펌프: <strong>{selectedPoint.activePumpSet}</strong></span>
        <span>단계: <strong>{selectedPoint.stageName}</strong></span>
      </div>
    </div>
  );
}

// simulation은 "시뮬레이션 실행" 버튼을 누를 때만 바뀌므로, 다른 입력칸을 타이핑할 때마다
// 이 그래프(수백 개 포인트)를 다시 그릴 필요가 없습니다.
export default memo(
  VacuumFullProcessSimulation,
  (prev, next) => prev.simulation === next.simulation && prev.band === next.band,
);
