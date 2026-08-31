// 부품 포함/제외 체크리스트. 조립체가 크면(빔라인 전체 등) 부품이 수백 개일 수 있어, 이 목록을
// 부모(VacuumCalculator)와 같은 컴포넌트에 그대로 두면 배이킹 설정 등 무관한 입력칸에 타이핑할
// 때마다 매번 다시 그려져 심하게 느려집니다. memo()로 감싸 목록/포함상태/닫힘override가 실제로
// 바뀔 때만 다시 그리도록 분리했습니다.
import { memo } from "react";
import { mm2ToCm2 } from "./vacuumCalculatorUtils";

function formatNumber(value, digits = 1) {
  const n = Number(value);
  if (!Number.isFinite(n)) {
    return "-";
  }
  return n.toLocaleString("ko-KR", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

function areSetsEqual(a, b) {
  if (a === b) {
    return true;
  }
  if (a.size !== b.size) {
    return false;
  }
  for (const value of a) {
    if (!b.has(value)) {
      return false;
    }
  }
  return true;
}

// ⭐ isClosed는 메시 위상(naked edge 유무)만 봅니다 — 빔라인이 잘려서 보어가 뚫린 채로
// 끝나는 경우(CF 플랜지에 펌프/게이지가 안 붙은 자리 등)는 메시 자체는 멀쩡히 닫혀 있어도
// (구멍 둘레에 벽이 다 있음) 물리적으로는 열려 있습니다. 그래서 "닫힘으로 표시" 버튼은
// isClosed가 아니라 실제 계산된 외부(대기)면 비율로 노출 여부를 판단합니다.
const OPEN_AREA_FRACTION_THRESHOLD = 0.05; // 전체 면적의 5% 넘게 외부로 판정되면 "열림 후보"

function VacuumPartChecklist({ meshMetrics, includedNames, closedOverrideNames, onToggleIncluded, onToggleClosedOverride, disabled = false }) {
  return (
    <div className="load-item-stack">
      {meshMetrics.map((metric) => {
        const overridden = closedOverrideNames.has(metric.name);
        const outwardFraction = metric.areaMm2 > 0 ? 1 - metric.inwardAreaMm2 / metric.areaMm2 : 0;
        const hasOpenArea = outwardFraction > OPEN_AREA_FRACTION_THRESHOLD;
        const showOpenWarning = hasOpenArea && !overridden;
        return (
          <label key={metric.name} className="load-item-chip" style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <input
              type="checkbox"
              checked={includedNames.has(metric.name)}
              onChange={() => onToggleIncluded(metric.name)}
              disabled={disabled}
            />
            <span style={{ flex: 1 }}>
              {metric.name}
              {" — 내부 "}
              {formatNumber(mm2ToCm2(metric.inwardAreaMm2), 1)} cm²
              {" / 전체 "}
              {formatNumber(mm2ToCm2(metric.areaMm2), 1)} cm²
              {showOpenWarning ? " · 개방 감지" : ""}
              {overridden ? " · 닫힘으로 표시됨(수동)" : ""}
            </span>
            {hasOpenArea || overridden ? (
              <button
                type="button"
                className="ghost-button ghost-button--small"
                disabled={disabled}
                onClick={(event) => {
                  event.preventDefault();
                  onToggleClosedOverride(metric.name);
                }}
              >
                {overridden ? "개방 표시로 되돌리기" : "닫힘으로 표시"}
              </button>
            ) : null}
          </label>
        );
      })}
    </div>
  );
}

export default memo(
  VacuumPartChecklist,
  (prev, next) =>
    prev.meshMetrics === next.meshMetrics &&
    areSetsEqual(prev.includedNames, next.includedNames) &&
    areSetsEqual(prev.closedOverrideNames, next.closedOverrideNames) &&
    prev.onToggleIncluded === next.onToggleIncluded &&
    prev.onToggleClosedOverride === next.onToggleClosedOverride &&
    prev.disabled === next.disabled,
);
