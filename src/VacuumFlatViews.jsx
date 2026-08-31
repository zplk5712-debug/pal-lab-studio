// 3D WebGL 뷰어 대신 정면/평면/측면 2D 투영으로 형상을 간단히 보여줍니다.
// 정확한 은선처리(hidden-line removal)까지는 안 하고, 삼각형을 깊이순으로 정렬해 칠하는
// 화가 알고리즘(painter's algorithm)으로 "대략 이렇게 생겼다"만 보여주는 가벼운 방식입니다.
import { memo, useCallback, useMemo, useRef, useState } from "react";

const VIEW_SIZE = 420;
const PADDING = 20;
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 12;
const ZOOM_STEP_FACTOR = 1.3;

const INCLUDED_COLOR = "#5eead4"; // 내부(진공 노출면, 자동판정)
const INCLUDED_OUTWARD_COLOR = "#f0a868"; // 포함된 부품의 외부(대기면) — 진공면(teal)과 확실히 구분되는 주황 계열, 어두운 배경에서 잘 보임
const EXCLUDED_COLOR = "#64748b"; // 부품 전체 제외 — 회색 계열, 배경보다 확실히 밝게
const OPEN_STROKE_COLOR = "#f87171"; // 개방(닫힘 아님) 감지 부품 테두리

// 색상별 그리기 순서(z-우선순위). 숫자가 클수록 위에 그려집니다. 삼각형을 색상별로 하나의
// path로 합쳐 성능을 확보하는 대신 삼각형 단위 깊이정렬(화가 알고리즘)이 깨지므로, 대신
// "진공 노출면(teal)을 항상 맨 위"로 고정해 어떤 시점에서도 진공면이 대기면/제외면에 가려지지
// 않게 합니다(진공면 강조가 이 뷰의 핵심 목적). 정면/평면처럼 바깥면을 정면으로 바라보는
// 시점에서 어두운 바깥면이 화면을 다 덮어 "아무것도 안 보이는" 문제를 함께 해결합니다.
const COLOR_DRAW_PRIORITY = {
  [EXCLUDED_COLOR]: 0,
  [INCLUDED_OUTWARD_COLOR]: 1,
  [INCLUDED_COLOR]: 2,
};

// axis: 화면 가로/세로에 대응할 축, depthAxis: 깊이(화가 알고리즘 정렬 기준) 축
const VIEW_DEFS = {
  front: { label: "정면", horizontalAxis: 0, verticalAxis: 1, depthAxis: 2, flipVertical: true },
  top: { label: "평면", horizontalAxis: 0, verticalAxis: 2, depthAxis: 1, flipVertical: false },
  side: { label: "측면", horizontalAxis: 2, verticalAxis: 1, depthAxis: 0, flipVertical: true },
};

// 대형 빔라인 조립체(부품 수백 개, 삼각형 수백만 개)를 그대로 다 그리면 화가 알고리즘 정렬과
// path 문자열 생성 비용 때문에 브라우저 메인 스레드가 멈춰버립니다. 이 뷰는 "대략 이렇게
// 생겼다"만 보여주면 되므로, 렌더링할 삼각형 수에 상한을 두고 전체 조립체에 걸쳐 균등한
// 간격(stride)으로 샘플링합니다. 바운딩박스(minH/maxH/minV/maxV)는 정확도를 위해 샘플링 없이
// 전체 삼각형을 대상으로 계산합니다(할당 없는 단순 비교라 비용이 작습니다).
const MAX_RENDERED_TRIANGLES = 150_000;

function computeProjection(parts, viewKey, includedNames, meshMetricsByName, openPartNames) {
  const def = VIEW_DEFS[viewKey];

  let totalTriangles = 0;
  parts.forEach((part) => {
    totalTriangles += part.index.length / 3;
  });
  const stride = Math.max(1, Math.ceil(totalTriangles / MAX_RENDERED_TRIANGLES));

  const triangles = [];

  let minH = Infinity;
  let maxH = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;
  let globalTriangleIndex = 0;

  parts.forEach((part) => {
    const { positions, index } = part;
    const included = includedNames.has(part.name);
    const isOpen = openPartNames.has(part.name);
    const inwardFlags = meshMetricsByName.get(part.name)?.inwardFlags;
    const triangleCount = index.length / 3;

    for (let t = 0; t < triangleCount; t += 1, globalTriangleIndex += 1) {
      const ia = index[t * 3];
      const ib = index[t * 3 + 1];
      const ic = index[t * 3 + 2];

      const ax = positions[ia * 3 + def.horizontalAxis];
      const ay = positions[ia * 3 + def.verticalAxis];
      const az = positions[ia * 3 + def.depthAxis];
      const bx = positions[ib * 3 + def.horizontalAxis];
      const by = positions[ib * 3 + def.verticalAxis];
      const bz = positions[ib * 3 + def.depthAxis];
      const cx = positions[ic * 3 + def.horizontalAxis];
      const cy = positions[ic * 3 + def.verticalAxis];
      const cz = positions[ic * 3 + def.depthAxis];

      minH = Math.min(minH, ax, bx, cx);
      maxH = Math.max(maxH, ax, bx, cx);
      minV = Math.min(minV, ay, by, cy);
      maxV = Math.max(maxV, ay, by, cy);

      if (globalTriangleIndex % stride !== 0) {
        continue;
      }

      let color = EXCLUDED_COLOR;
      if (included) {
        const isInward = inwardFlags ? inwardFlags[t] === 1 : true;
        color = isInward ? INCLUDED_COLOR : INCLUDED_OUTWARD_COLOR;
      }

      triangles.push({
        depth: (az + bz + cz) / 3,
        color,
        stroke: isOpen ? OPEN_STROKE_COLOR : null,
        points: [
          [ax, ay],
          [bx, by],
          [cx, cy],
        ],
      });
    }
  });

  triangles.sort((t1, t2) => t1.depth - t2.depth); // 먼 것부터 그려서 가까운 게 위에 덮이게

  return {
    triangles,
    bounds: Number.isFinite(minH) ? { minH, maxH, minV, maxV } : null,
    flipVertical: def.flipVertical,
    sampled: stride > 1,
  };
}

function clampZoom(value) {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value));
}

// 정밀 은선처리 없는 간단한 2D 투영이라도, 세밀한 부분(플랜지 볼트 자리 등)을 보려면 확대가
// 필요합니다. 휠로 커서 위치를 중심으로 확대/축소하고, 드래그로 화면을 이동할 수 있게 합니다.
// 확대/이동은 SVG 좌표계(<g transform>)에서만 처리하므로 삼각형 path 데이터 자체는 다시
// 계산하지 않습니다(투영 재계산 없이 순수 화면 이동/배율 조정만).
function FlatViewSvg({ projection, zoom, onZoomChange }) {
  const { triangles, bounds, flipVertical } = projection;
  const svgRef = useRef(null);
  const dragStateRef = useRef(null);

  const clientToViewBox = useCallback((clientX, clientY) => {
    const svg = svgRef.current;
    if (!svg) {
      return [VIEW_SIZE / 2, VIEW_SIZE / 2];
    }
    const rect = svg.getBoundingClientRect();
    const ratio = rect.width > 0 ? VIEW_SIZE / rect.width : 1;
    return [(clientX - rect.left) * ratio, (clientY - rect.top) * ratio];
  }, []);

  const handleWheel = useCallback(
    (event) => {
      event.preventDefault();
      const [cursorX, cursorY] = clientToViewBox(event.clientX, event.clientY);
      const factor = event.deltaY < 0 ? ZOOM_STEP_FACTOR : 1 / ZOOM_STEP_FACTOR;

      onZoomChange((current) => {
        const nextScale = clampZoom(current.scale * factor);
        const center = VIEW_SIZE / 2;
        // 커서가 가리키던 지점이 확대/축소 후에도 같은 화면 위치에 남도록 pan을 함께 보정
        const worldX = (cursorX - current.panX - center) / current.scale + center;
        const worldY = (cursorY - current.panY - center) / current.scale + center;
        const panX = cursorX - center - nextScale * (worldX - center);
        const panY = cursorY - center - nextScale * (worldY - center);
        return { scale: nextScale, panX, panY };
      });
    },
    [clientToViewBox, onZoomChange],
  );

  const handlePointerDown = useCallback((event) => {
    event.currentTarget.setPointerCapture(event.pointerId);
    dragStateRef.current = { startClientX: event.clientX, startClientY: event.clientY };
  }, []);

  const handlePointerMove = useCallback(
    (event) => {
      if (!dragStateRef.current) {
        return;
      }
      const svg = svgRef.current;
      const rect = svg?.getBoundingClientRect();
      const ratio = rect && rect.width > 0 ? VIEW_SIZE / rect.width : 1;
      const dx = (event.clientX - dragStateRef.current.startClientX) * ratio;
      const dy = (event.clientY - dragStateRef.current.startClientY) * ratio;
      dragStateRef.current = { startClientX: event.clientX, startClientY: event.clientY };
      onZoomChange((current) => ({ ...current, panX: current.panX + dx, panY: current.panY + dy }));
    },
    [onZoomChange],
  );

  const handlePointerUp = useCallback((event) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    dragStateRef.current = null;
  }, []);

  if (!bounds) {
    return null;
  }

  const spanH = Math.max(bounds.maxH - bounds.minH, 1e-6);
  const spanV = Math.max(bounds.maxV - bounds.minV, 1e-6);

  // ⭐ 긴 빔라인처럼 한 축이 다른 축보다 수십~수백 배 긴 형상은, 두 축을 같은 배율(균일 스케일)로
  // 맞추면 짧은 쪽이 1픽셀 미만으로 뭉개져 정면/평면 뷰가 "빈 화면"처럼 보입니다. 그래서 짧은
  // 축은 최소한 화면의 일정 비율(MIN_EXTENT) 이상은 차지하도록 축별로 배율을 따로 잡습니다.
  // 종횡비가 완만한(짧은 축이 이미 충분히 큰) 형상은 균일 스케일 그대로라 왜곡이 없고, 극단적으로
  // 긴 형상에서만 짧은 축을 살짝 늘려 보이게 합니다(정확한 비율보다 "형상이 보이는 것"이 우선).
  const drawSize = VIEW_SIZE - PADDING * 2;
  const uniformScale = drawSize / Math.max(spanH, spanV);
  const minExtentPx = drawSize * 0.5; // 짧은 축도 최소 화면 절반은 차지하도록(긴 형상도 형상이 보이게)
  function axisScale(span) {
    const fillScale = drawSize / span; // 이 축만으로 화면을 꽉 채우는 배율
    const neededScale = minExtentPx / span; // 이 축이 최소 가시 크기를 갖는 배율
    return Math.min(fillScale, Math.max(uniformScale, neededScale));
  }
  const scaleH = axisScale(spanH);
  const scaleV = axisScale(spanV);
  const offsetH = (VIEW_SIZE - spanH * scaleH) / 2;
  const offsetV = (VIEW_SIZE - spanV * scaleV) / 2;

  function toScreen([h, v]) {
    const sx = offsetH + (h - bounds.minH) * scaleH;
    const rawY = offsetV + (v - bounds.minV) * scaleV;
    const sy = flipVertical ? VIEW_SIZE - rawY : rawY;
    return [sx, sy];
  }

  // 색상별로 path를 합쳐서 DOM 노드 수를 최소화합니다 (삼각형이 수천 개일 수 있음).
  const pathByColor = new Map();
  const openStrokeSegments = [];

  triangles.forEach((tri) => {
    const [p0, p1, p2] = tri.points.map(toScreen);
    const d = `M${p0[0].toFixed(1)},${p0[1].toFixed(1)} L${p1[0].toFixed(1)},${p1[1].toFixed(1)} L${p2[0].toFixed(1)},${p2[1].toFixed(1)} Z `;
    pathByColor.set(tri.color, (pathByColor.get(tri.color) ?? "") + d);
    if (tri.stroke) {
      openStrokeSegments.push(d);
    }
  });

  const center = VIEW_SIZE / 2;
  const groupTransform =
    `translate(${zoom.panX.toFixed(2)} ${zoom.panY.toFixed(2)}) ` +
    `translate(${center} ${center}) scale(${zoom.scale.toFixed(4)}) translate(${-center} ${-center})`;

  return (
    <svg
      ref={svgRef}
      viewBox={`0 0 ${VIEW_SIZE} ${VIEW_SIZE}`}
      className="vacuum-flat-view__svg"
      role="img"
      onWheel={handleWheel}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerLeave={handlePointerUp}
      style={{ cursor: "grab", touchAction: "none" }}
    >
      <rect x="0" y="0" width={VIEW_SIZE} height={VIEW_SIZE} fill="#0b1220" />
      <g transform={groupTransform}>
        {[...pathByColor.entries()]
          .sort((a, b) => (COLOR_DRAW_PRIORITY[a[0]] ?? 0) - (COLOR_DRAW_PRIORITY[b[0]] ?? 0))
          .map(([color, d]) => (
            <path key={color} d={d} fill={color} />
          ))}
        {openStrokeSegments.length > 0 ? (
          <path d={openStrokeSegments.join(" ")} fill="none" stroke={OPEN_STROKE_COLOR} strokeWidth="1.5" opacity="0.85" />
        ) : null}
      </g>
    </svg>
  );
}

const DEFAULT_ZOOM = { scale: 1, panX: 0, panY: 0 };

function VacuumFlatViews({ parts, includedNames, openPartNames, meshMetricsByName }) {
  const [viewKey, setViewKey] = useState("front");
  const [zoom, setZoom] = useState(DEFAULT_ZOOM);

  const projection = useMemo(
    () => computeProjection(parts, viewKey, includedNames, meshMetricsByName, openPartNames),
    [parts, viewKey, includedNames, meshMetricsByName, openPartNames],
  );

  function selectView(key) {
    setViewKey(key);
    setZoom(DEFAULT_ZOOM); // 뷰가 바뀌면 형상이 화면에서 차지하는 자리도 바뀌므로 확대/이동을 초기화
  }

  function zoomByFactor(factor) {
    setZoom((current) => ({ ...current, scale: clampZoom(current.scale * factor) }));
  }

  if (!parts || parts.length === 0) {
    return null;
  }

  return (
    <div className="vacuum-flat-view">
      <div className="load-model-viewer-view-buttons">
        {Object.entries(VIEW_DEFS).map(([key, def]) => (
          <button
            key={key}
            type="button"
            className={key === viewKey ? "is-active" : ""}
            onClick={() => selectView(key)}
          >
            {def.label}
          </button>
        ))}
        <span className="vacuum-flat-view__zoom-controls">
          <button type="button" onClick={() => zoomByFactor(1 / ZOOM_STEP_FACTOR)} title="축소">
            −
          </button>
          <button type="button" onClick={() => zoomByFactor(ZOOM_STEP_FACTOR)} title="확대">
            +
          </button>
          <button type="button" onClick={() => setZoom(DEFAULT_ZOOM)} title="원래대로">
            초기화
          </button>
        </span>
      </div>

      <FlatViewSvg projection={projection} zoom={zoom} onZoomChange={setZoom} />

      <div className="load-model-viewer-legend">
        <span className="load-model-viewer-legend__item">
          <span className="load-model-viewer-legend__swatch" style={{ background: INCLUDED_COLOR }} />
          내부(진공 노출면, 자동판정)
        </span>
        <span className="load-model-viewer-legend__item">
          <span className="load-model-viewer-legend__swatch" style={{ background: INCLUDED_OUTWARD_COLOR }} />
          외부(대기면, 자동판정 — 계산 제외)
        </span>
        <span className="load-model-viewer-legend__item">
          <span className="load-model-viewer-legend__swatch" style={{ background: EXCLUDED_COLOR }} />
          부품 전체 제외
        </span>
        <span className="load-model-viewer-legend__item">
          <span className="load-model-viewer-legend__swatch" style={{ background: OPEN_STROKE_COLOR }} />
          개방(닫힘 아님) 감지
        </span>
      </div>
      <p className="load-model-viewer__hint">
        간단한 2D 투영입니다(정밀 은선처리 없음). 마우스 휠로 확대/축소, 드래그로 이동할 수
        있습니다. 부품 포함/제외는 위 목록의 체크박스로 조정하세요.
        {projection.sampled ? " (조립체가 커서 일부 면만 샘플링해 표시했습니다.)" : ""}
      </p>
    </div>
  );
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

export default memo(
  VacuumFlatViews,
  (prev, next) =>
    prev.parts === next.parts &&
    prev.meshMetricsByName === next.meshMetricsByName &&
    areSetsEqual(prev.includedNames, next.includedNames) &&
    areSetsEqual(prev.openPartNames, next.openPartNames),
);
