// 실제 3D(WebGL) 뷰어. 2D 투영(VacuumFlatViews)이 긴 빔라인·플랜지처럼 한 방향으로 납작한
// 형상에서 형상이 잘 안 보이는 문제가 있어, 드래그로 자유롭게 돌려볼 수 있는 3D 뷰어로
// 대체합니다. 면 색으로 진공 노출면(안쪽)/대기면(바깥쪽)/제외 부품을 구분합니다.
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Canvas, useThree } from "@react-three/fiber";
import { OrbitControls } from "@react-three/drei";
import * as THREE from "three";

const INWARD_COLOR = "#5eead4"; // 내부(진공 노출면, 자동판정)
const OUTWARD_COLOR = "#f0a868"; // 외부(대기면, 자동판정 — 계산 제외)
const EXCLUDED_COLOR = "#64748b"; // 부품 전체 제외

const VIEW_PRESETS = {
  front: { label: "정면", dir: [0, 0, 1], up: [0, 1, 0] },
  back: { label: "후면", dir: [0, 0, -1], up: [0, 1, 0] },
  left: { label: "좌측면", dir: [-1, 0, 0], up: [0, 1, 0] },
  right: { label: "우측면", dir: [1, 0, 0], up: [0, 1, 0] },
  top: { label: "평면", dir: [0, 1, 0], up: [0, 0, -1] },
  bottom: { label: "저면", dir: [0, -1, 0], up: [0, 0, 1] },
};

// 지금 보고 있는 화면을 그대로 시계/반시계 방향으로 90도 돌립니다(카메라 위치·바라보는
// 방향은 그대로 두고, 카메라가 바라보는 축을 기준으로 up 벡터만 회전).
function rollCamera(camera, target, degrees) {
  const viewDirection = target.clone().sub(camera.position).normalize();
  const rad = THREE.MathUtils.degToRad(degrees);

  camera.up.applyAxisAngle(viewDirection, rad);
  camera.lookAt(target);
}

function AutoCamera({ bbox }) {
  const { camera } = useThree();

  useMemo(() => {
    if (!bbox) {
      return;
    }
    const cx = (bbox.x[0] + bbox.x[1]) / 2;
    const cy = (bbox.y[0] + bbox.y[1]) / 2;
    const cz = (bbox.z[0] + bbox.z[1]) / 2;
    const size = Math.max(bbox.x[1] - bbox.x[0], bbox.y[1] - bbox.y[0], bbox.z[1] - bbox.z[0]) || 1;

    camera.position.set(cx + size * 1.4, cy + size * 0.9, cz + size * 1.4);
    camera.lookAt(cx, cy, cz);
    /* eslint-disable react-hooks/immutability */
    camera.near = size * 0.001;
    camera.far = size * 100;
    /* eslint-enable react-hooks/immutability */
    camera.updateProjectionMatrix();
  }, [bbox, camera]);

  return null;
}

function ViewController({ bbox, request, controlsRef }) {
  const { camera } = useThree();

  useEffect(() => {
    if (!bbox || !request) {
      return;
    }

    if (request.type === "roll") {
      const target = controlsRef.current
        ? controlsRef.current.target.clone()
        : new THREE.Vector3((bbox.x[0] + bbox.x[1]) / 2, (bbox.y[0] + bbox.y[1]) / 2, (bbox.z[0] + bbox.z[1]) / 2);
      rollCamera(camera, target, request.deg);
      camera.updateProjectionMatrix();

      if (controlsRef.current) {
        controlsRef.current.update();
      }
      return;
    }

    const preset = VIEW_PRESETS[request.dir];
    if (!preset) {
      return;
    }
    const cx = (bbox.x[0] + bbox.x[1]) / 2;
    const cy = (bbox.y[0] + bbox.y[1]) / 2;
    const cz = (bbox.z[0] + bbox.z[1]) / 2;
    const size = Math.max(bbox.x[1] - bbox.x[0], bbox.y[1] - bbox.y[0], bbox.z[1] - bbox.z[0]) || 1;
    const distance = size * 2;

    camera.position.set(cx + preset.dir[0] * distance, cy + preset.dir[1] * distance, cz + preset.dir[2] * distance);
    camera.up.set(preset.up[0], preset.up[1], preset.up[2]);
    camera.lookAt(cx, cy, cz);
    camera.updateProjectionMatrix();

    if (controlsRef.current) {
      controlsRef.current.target.set(cx, cy, cz);
      controlsRef.current.update();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request]);

  return null;
}

// 부품들을 하나의 지오메트리로 합쳐 드로우콜을 최소화합니다. 진공면/대기면은 삼각형마다
// 다를 수 있으므로, 인덱스를 펼쳐(non-indexed) 삼각형별로 정점 색을 따로 부여합니다.
function buildColoredGeometry(parts, includedNames, meshMetricsByName) {
  const inward = new THREE.Color(INWARD_COLOR);
  const outward = new THREE.Color(OUTWARD_COLOR);
  const excluded = new THREE.Color(EXCLUDED_COLOR);

  let totalTriangles = 0;
  parts.forEach((part) => {
    totalTriangles += part.index.length / 3;
  });
  if (totalTriangles === 0) {
    return null;
  }

  const positions = new Float32Array(totalTriangles * 9);
  const colors = new Float32Array(totalTriangles * 9);
  let v = 0;

  parts.forEach((part) => {
    const isIncluded = includedNames.has(part.name);
    const inwardFlags = meshMetricsByName.get(part.name)?.inwardFlags;
    const pos = part.positions;
    const idx = part.index;

    for (let t = 0; t < idx.length / 3; t += 1) {
      let c = excluded;
      if (isIncluded) {
        const isInward = inwardFlags ? inwardFlags[t] === 1 : true;
        c = isInward ? inward : outward;
      }
      for (let k = 0; k < 3; k += 1) {
        const vi = idx[t * 3 + k];
        positions[v] = pos[vi * 3];
        positions[v + 1] = pos[vi * 3 + 1];
        positions[v + 2] = pos[vi * 3 + 2];
        colors[v] = c.r;
        colors[v + 1] = c.g;
        colors[v + 2] = c.b;
        v += 3;
      }
    }
  });

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  geo.computeVertexNormals();
  geo.computeBoundingSphere();
  return geo;
}

const ColoredMesh = memo(
  function ColoredMesh({ parts, includedNames, meshMetricsByName }) {
    const geometry = useMemo(
      () => buildColoredGeometry(parts, includedNames, meshMetricsByName),
      [parts, includedNames, meshMetricsByName],
    );

    useEffect(() => () => geometry?.dispose(), [geometry]);

    if (!geometry) {
      return null;
    }
    return (
      <mesh geometry={geometry}>
        {/* ⭐ DoubleSide로 그리면 벽이 얇은 파이프에서 바깥(외부) 면과 안쪽 보어(내부) 면이
            동시에 그려져 서로 겹쳐 보여 소금-후추처럼 뒤섞여 보입니다(실측: 데이터는 정상인데
            화면만 뒤죽박죽). 일반 솔리드 뷰어처럼 바깥에서 볼 때 외부 면만 보이도록
            FrontSide로 바꿔, 진짜로 뚫려서 안쪽이 비쳐 보이는 곳만 청록으로 나타나게 합니다. */}
        <meshStandardMaterial vertexColors side={THREE.FrontSide} roughness={0.6} metalness={0.1} />
      </mesh>
    );
  },
  (prev, next) =>
    prev.parts === next.parts &&
    prev.includedNames === next.includedNames &&
    prev.meshMetricsByName === next.meshMetricsByName,
);

function VacuumModelViewer({ parts, bbox, includedNames, meshMetricsByName, bboxMaxDimM = 0 }) {
  const [viewRequest, setViewRequest] = useState(null);
  const controlsRef = useRef(null);

  if (!parts || parts.length === 0) {
    return null;
  }

  return (
    <div className="load-model-viewer">
      <Canvas camera={{ fov: 45 }} style={{ background: "#0b1220" }}>
        <ambientLight intensity={0.7} />
        <directionalLight position={[10, 10, 10]} intensity={0.8} />
        <directionalLight position={[-10, -5, -10]} intensity={0.35} />
        <AutoCamera bbox={bbox} />
        <ViewController bbox={bbox} request={viewRequest} controlsRef={controlsRef} />
        <ColoredMesh parts={parts} includedNames={includedNames} meshMetricsByName={meshMetricsByName} />
        <OrbitControls ref={controlsRef} makeDefault />
      </Canvas>
      <div className="load-model-viewer-view-buttons">
        {Object.entries(VIEW_PRESETS).map(([key, preset]) => (
          <button key={key} type="button" onClick={() => setViewRequest({ dir: key, nonce: Date.now() })}>
            {preset.label}
          </button>
        ))}
      </div>
      <div className="load-model-viewer-view-buttons">
        <button type="button" onClick={() => setViewRequest({ type: "roll", deg: -90, nonce: Date.now() })}>
          ↺ 화면 90° 회전
        </button>
        <button type="button" onClick={() => setViewRequest({ type: "roll", deg: 90, nonce: Date.now() })}>
          ↻ 화면 90° 회전
        </button>
      </div>
      <div className="load-model-viewer-legend">
        {bboxMaxDimM > 0 && (
          <div style={{ marginBottom: '8px', fontSize: '14px', fontWeight: 'bold', color: '#22d3ee' }}>
            📏 정면도 기준 전체 길이: {bboxMaxDimM.toFixed(2)} m
          </div>
        )}
        <span className="load-model-viewer-legend__item">
          <span className="load-model-viewer-legend__swatch" style={{ background: INWARD_COLOR }} />
          내부(진공 노출면, 자동판정)
        </span>
        <span className="load-model-viewer-legend__item">
          <span className="load-model-viewer-legend__swatch" style={{ background: OUTWARD_COLOR }} />
          외부(대기면, 자동판정 — 계산 제외)
        </span>
        <span className="load-model-viewer-legend__item">
          <span className="load-model-viewer-legend__swatch" style={{ background: EXCLUDED_COLOR }} />
          부품 전체 제외
        </span>
      </div>
      <p className="load-model-viewer__hint">
        드래그로 회전, 스크롤로 확대·축소할 수 있습니다. 위 버튼으로 정면·평면·측면 등 표준
        방향으로 이동합니다. 부품 포함/제외는 왼쪽 목록의 체크박스로 조정하세요.
      </p>
    </div>
  );
}

export default memo(
  VacuumModelViewer,
  (prev, next) =>
    prev.parts === next.parts &&
    prev.bbox === next.bbox &&
    prev.includedNames === next.includedNames &&
    prev.meshMetricsByName === next.meshMetricsByName &&
    prev.bboxMaxDimM === next.bboxMaxDimM,
);
