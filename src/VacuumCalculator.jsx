import { useCallback, useMemo, useState } from "react";
import {
  BAKING_PRESETS,
  BEAMLINE_MAX_REFERENCE_LENGTH_M,
  CF_PORT_SIZES,
  DEFAULT_ION_PUMP_HEATING_DURATION_HOURS,
  DEFAULT_ION_PUMP_ON_EVENT,
  DEFAULT_ION_PUMP_PORT_SIZE_KEY,
  DEFAULT_OBSERVATION_HOURS,
  DEFAULT_OUTGASSING_MATERIAL_KEY,
  ION_PUMPS,
  MAX_MODEL_FILE_SIZE_BYTES,
  MAX_MODEL_FILE_SIZE_MB,
  MODEL_FILE_EXTENSIONS,
  NEG_PUMP,
  OUTGASSING_MATERIAL_OPTIONS,
  ROUGHING_PUMPS,
  SCOPE_MODE_OPTIONS,
  SEAL_TYPE_OPTIONS,
  DEFAULT_TURBO_CLOSE_EVENT,
  SWITCH_ANCHOR_OPTIONS,
  SWITCH_MODE_OPTIONS,
  TURBO_PUMPS,
  VACUUM_MESH_QUALITY_TIERS,
  VACUUM_PROCESS_DEFAULTS,
} from "./vacuumCalculatorData";
import {
  applyOverspecMargin,
  bboxMaxDimensionMm,
  calculateIonPumpLayout,
  calculateLeakLoad,
  combineIonAndNegSpeed,
  computeAssemblyMeshMetrics,
  distributeIonPumpPositions,
  estimateRequiredIonPumpSpeed,
  ION_PUMP_DEFAULT_SPACING_M,
  ionPumpEffectiveSpeed,
  mm2ToCm2,
  mm3ToLiters,
  pickUniformIonPumpCombo,
  simulateVacuumProcessRange,
  tubeConductance,
} from "./vacuumCalculatorUtils";

const ION_PUMP_PROBE_REFERENCE_SPEED_LPS = 10;
import { parseStepPartsForViewer } from "./loadAssemblyGeometry";
import VacuumModelViewer from "./VacuumModelViewer";
import VacuumFullProcessSimulation from "./VacuumFullProcessSimulation";
import VacuumPartChecklist from "./VacuumPartChecklist";
import VacuumPressureInput from "./VacuumPressureInput";
import VacuumDesignSweep from "./VacuumDesignSweep";
import VacuumRangeSummary from "./VacuumRangeSummary";

// 터보→이온펌프 전환 이벤트(이온펌프 ON / 터보 밸브 닫기) 입력칸. 시간 지정 또는 압력 조건을
// 사용자가 고릅니다 — 시뮬레이션이 알아서 기다리거나 강제로 켜지 않습니다.
function SwitchEventFields({ title, event, onChange, defaultExponent }) {
  const update = (field, value) => onChange({ ...event, [field]: value });
  return (
    <div className="load-shape-fields">
      <div className="field">
        <span>{title}</span>
        <select value={event.mode} onChange={(e) => update("mode", e.target.value)}>
          {SWITCH_MODE_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <span>{event.mode === "pressure" ? "조건 검사 시작 기준" : "기준 시점"}</span>
        <select value={event.anchor} onChange={(e) => update("anchor", e.target.value)}>
          {SWITCH_ANCHOR_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <span>{event.mode === "pressure" ? "+ 이후부터 (h)" : "+ 경과 (h)"}</span>
        <input
          type="number"
          step="0.5"
          value={event.offsetHours}
          onChange={(e) => update("offsetHours", e.target.value === "" ? "" : Number(e.target.value))}
        />
      </div>
      {event.mode === "pressure" ? (
        <div className="field">
          <span>압력이 이 값 이하가 되면 (Torr)</span>
          <VacuumPressureInput value={event.pressureTorr} onChange={(value) => update("pressureTorr", value)} defaultExponent={defaultExponent} />
        </div>
      ) : null}
    </div>
  );
}

function sanitizeSwitchEvent(event, fallback) {
  return {
    mode: event.mode === "pressure" ? "pressure" : "time",
    anchor: event.anchor ?? fallback.anchor,
    offsetHours: numOrFallback(event.offsetHours, fallback.offsetHours),
    pressureTorr: numOrFallback(event.pressureTorr, fallback.pressureTorr),
  };
}

// 입력칸을 지우고 새로 타이핑하는 동안(값이 "")에도 계산이 깨지지 않도록, 계산에 쓸 때만
// 안전하게 숫자로 바꿉니다. 빈 값이면 지정한 기본값을 대신 씁니다.
function numOrFallback(value, fallback) {
  if (value === "" || value == null || Number.isNaN(Number(value))) {
    return fallback;
  }
  return Number(value);
}

// 특정 제조사 모델명(예: "IP40")이 아니라, 어디서든 이온펌프를 표시할 땐 실제 배기속도인
// "40 L/s"처럼 용량만 보여줍니다.
function ionPumpLabel(modelKey) {
  const pump = ION_PUMPS.find((item) => item.model === modelKey);
  return pump ? `${pump.speedLps} L/s` : "-";
}

function formatNumber(value, digits = 3) {
  const n = Number(value);
  if (!Number.isFinite(n)) {
    return "-";
  }
  return n.toLocaleString("ko-KR", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}


// 현장 표준 베이크아웃(120°C 72h: 승온 8h → 유지 48h → 냉각 16h)을 기본값으로 둡니다.
const DEFAULT_BAKING_CONFIG = {
  heating: { startTemp: 24, targetTemp: 120, duration: 8 },
  holding: { temperature: 120, duration: 48 },
  cooling: { targetTemp: 24, duration: 16 },
};

export default function VacuumCalculator({ onBack }) {
  const [fileName, setFileName] = useState("");
  const [parseStatus, setParseStatus] = useState("idle"); // idle | loading | ready | error
  const [errorMessage, setErrorMessage] = useState("");
  const [modelInfo, setModelInfo] = useState(null); // { parts, bbox }
  const [meshMetrics, setMeshMetrics] = useState([]); // [{name, areaMm2, inwardAreaMm2, volumeMm3, isClosed, inwardFlags}]
  const [includedNames, setIncludedNames] = useState(new Set());
  // 자동판정("개방 감지")이 틀렸다고 판단될 때 사용자가 직접 "닫힘으로 표시"할 수 있는 수동 재정의.
  const [closedOverrideNames, setClosedOverrideNames] = useState(new Set());
  const [metricsRecomputing, setMetricsRecomputing] = useState(false);

  const [outgassingMaterialKey, setOutgassingMaterialKey] = useState(DEFAULT_OUTGASSING_MATERIAL_KEY);

  const [targetPressureTorrInput, setTargetPressureTorrInput] = useState(
    VACUUM_PROCESS_DEFAULTS.targetPressureTorr,
  );

  // ⭐ 기본값 수정: 예전 기본값(내경 10mm, 길이 50mm)은 컨덕턴스가 2.4 L/s로 지나치게
  // 좁아서, 터보펌프를 500 L/s를 쓰든 1500 L/s를 쓰든 이 좁은 관에 막혀 실효 배기속도가
  // 거의 똑같아지는 문제가 있었습니다(펌프 용량을 바꿔도 가열/유지/냉각 곡선에 차이가
  // 안 보이던 원인). 실제로는 터보펌프가 챔버 주포트에 가까운 넓은 플랜지로 붙는 경우가
  // 많으므로, 병목이 되지 않는 넉넉한 값(내경 100mm, 길이 100mm)을 기본값으로 둡니다.
  const [turboPipeDiameterCm, setTurboPipeDiameterCm] = useState(100);
  const [turboPipeLengthCm, setTurboPipeLengthCm] = useState(100);

  // 실제/버추얼 리크: 베이킹으로도 줄지 않는 상시 가스 부하 (플랜지/이음부 씰 종류 × 개수)
  const [sealTypeKey, setSealTypeKey] = useState("cf_metal_gasket");
  const [jointCount, setJointCount] = useState(4);

  const [roughingModelKey, setRoughingModelKey] = useState(ROUGHING_PUMPS[0].model);
  const [turboModelKey, setTurboModelKey] = useState(TURBO_PUMPS[0].model);
  // 터보(+러핑)는 빔라인에 임시로 여러 대 설치해 초기 배기 속도를 확보할 수 있음
  const [turboQuantity, setTurboQuantity] = useState(1);
  const [roughingQuantity, setRoughingQuantity] = useState(1);
  const [includeNeg, setIncludeNeg] = useState(false);


  // 이온펌프 설치 간격(기본 4m = 좌우 2m 영향권) — 사용자가 자유롭게 조정 가능
  const [ionPumpSpacingM, setIonPumpSpacingM] = useState(ION_PUMP_DEFAULT_SPACING_M);
  // 자동 계산 결과를 사용자가 직접 위치/용량 단위로 편집할 수 있는 목록 (필요한 곳에 배치)
  const [ionPumpEntries, setIonPumpEntries] = useState(null); // null이면 자동 계산값을 그대로 사용

  const [bakingConfig, setBakingConfig] = useState({
    heating: { ...DEFAULT_BAKING_CONFIG.heating },
    holding: { ...DEFAULT_BAKING_CONFIG.holding },
    cooling: { ...DEFAULT_BAKING_CONFIG.cooling },
  });
  // 터보→이온펌프 전환 시점(전부 사용자 입력)과 냉각 후 상온 관찰 시간
  const [ionOnEvent, setIonOnEvent] = useState({ ...DEFAULT_ION_PUMP_ON_EVENT });
  const [turboCloseEvent, setTurboCloseEvent] = useState({ ...DEFAULT_TURBO_CLOSE_EVENT });
  const [observationHours, setObservationHours] = useState(DEFAULT_OBSERVATION_HOURS);

  const [simulationResult, setSimulationResult] = useState(null);
  const [simulationError, setSimulationError] = useState("");

  function resetModel() {
    setFileName("");
    setModelInfo(null);
    setMeshMetrics([]);
    setIncludedNames(new Set());
    setClosedOverrideNames(new Set());
    setMetricsRecomputing(false);
    setParseStatus("idle");
    setErrorMessage("");
    setSimulationResult(null);
    setSimulationError("");
  }

  async function handleFileChange(event) {
    const selectedFile = event.target.files?.[0] ?? null;
    setSimulationResult(null);
    setSimulationError("");

    if (!selectedFile) {
      resetModel();
      return;
    }

    if (selectedFile.size > MAX_MODEL_FILE_SIZE_BYTES) {
      setErrorMessage(`파일 크기가 ${MAX_MODEL_FILE_SIZE_MB}MB를 초과합니다.`);
      setParseStatus("error");
      return;
    }

    setFileName(selectedFile.name);
    setParseStatus("loading");
    setErrorMessage("");

    try {
      const arrayBuffer = await selectedFile.arrayBuffer();
      // 진공 계산기는 정밀한 시각 표현보다 속도가 중요하므로 거친 테셀레이션 품질을 사용합니다.
      const parsed = await parseStepPartsForViewer(arrayBuffer, VACUUM_MESH_QUALITY_TIERS);

      if (parsed.parts.length === 0) {
        setErrorMessage("형상을 인식하지 못했습니다.");
        setParseStatus("error");
        return;
      }

      // ⭐ capEnds: 빔라인을 중간에서 잘라낸 STEP 파일은 보어가 파일 경계에서 실제로
      // 뚫려있는 채로 끝나는 경우가 많아, 조립체의 가장 긴 축 양 끝과 옆으로 뻗은 열린
      // 포트(펌프/게이지가 빠진 CF 플랜지 등)를 자동으로 찾아 "막혀 있다고 가정"하고
      // 판정합니다. 그래도 놓치는 포트는 아래 closedOverrideNames로 사용자가 직접 보정.
      const metrics = computeAssemblyMeshMetrics(parsed.parts, { capEnds: true });
      setModelInfo(parsed);
      setMeshMetrics(metrics);
      setIncludedNames(new Set(parsed.parts.map((part) => part.name)));
      setClosedOverrideNames(new Set());

      setParseStatus("ready");
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "3D 형상을 불러오지 못했습니다.");
      setParseStatus("error");
    }
  }

  const toggleIncluded = useCallback((partName) => {
    setIncludedNames((current) => {
      const next = new Set(current);
      if (next.has(partName)) {
        next.delete(partName);
      } else {
        next.add(partName);
      }
      return next;
    });
    setSimulationResult(null);
  }, []);

  // 자동판정이 "개방"으로 봤더라도(예: 펌프/게이지가 빠져서 열려있는 CF 플랜지 포트 등을
  // 자동 탐지가 놓친 경우), 사용자가 직접 "닫힘으로 표시"할 수 있는 수동 재정의. 체크 즉시
  // 그 부품 자리에 가상 캡을 씌워 내부/외부 표면적을 다시 계산합니다(수백 개 부품 조립체는
  // 몇 초 걸릴 수 있어 재계산 중 표시).
  const recomputeWithOverrides = useCallback((overrideNames) => {
    if (!modelInfo) return;
    setMetricsRecomputing(true);
    setTimeout(() => {
      const metrics = computeAssemblyMeshMetrics(modelInfo.parts, { capEnds: true, forceCapPartNames: overrideNames });
      setMeshMetrics(metrics);
      setMetricsRecomputing(false);
      setSimulationResult(null);
    }, 0);
  }, [modelInfo]);

  const toggleClosedOverride = useCallback((partName) => {
    setClosedOverrideNames((current) => {
      const next = new Set(current);
      if (next.has(partName)) {
        next.delete(partName);
      } else {
        next.add(partName);
      }
      recomputeWithOverrides(next);
      return next;
    });
  }, [recomputeWithOverrides]);


  const meshMetricsByName = useMemo(() => new Map(meshMetrics.map((metric) => [metric.name, metric])), [meshMetrics]);

  const includedMetrics = useMemo(
    () => meshMetrics.filter((metric) => includedNames.has(metric.name)),
    [meshMetrics, includedNames],
  );

  const totalVolumeLiters = useMemo(
    () => mm3ToLiters(includedMetrics.reduce((sum, metric) => sum + metric.volumeMm3, 0)),
    [includedMetrics],
  );

  // ⭐ 물리 계산(아웃게싱 등)에는 "내부(진공 노출면)"으로 자동판정된 면적만 사용합니다.
  // 부품의 외피(대기 노출면)는 진공과 접촉하지 않으므로 제외합니다.
  const totalInwardAreaCm2 = useMemo(
    () => includedMetrics.reduce((sum, metric) => sum + mm2ToCm2(metric.inwardAreaMm2), 0),
    [includedMetrics],
  );
  const totalAreaCm2 = useMemo(
    () => includedMetrics.reduce((sum, metric) => sum + mm2ToCm2(metric.areaMm2), 0),
    [includedMetrics],
  );

  const bboxMaxDimM = modelInfo ? bboxMaxDimensionMm(modelInfo.bbox) / 1000 : 0;

  // 입력칸을 지우고 새로 타이핑할 때 즉시 0으로 바뀌지 않도록, 편집 중에는 빈 문자열도
  // 그대로 허용합니다(실제 계산 시 Number(...) || 0 으로 안전하게 변환).
  function updateBakingField(section, field, value) {
    setBakingConfig((current) => ({
      ...current,
      [section]: { ...current[section], [field]: value === "" ? "" : Number(value) },
    }));
    setSimulationResult(null);
  }

  // 입력칸을 편집하는 동안("") 계산이 깨지지 않도록 안전한 값으로 변환해서 사용
  const targetPressureTorr = numOrFallback(targetPressureTorrInput, VACUUM_PROCESS_DEFAULTS.targetPressureTorr);
  const safeTurboPipeDiameterCm = numOrFallback(turboPipeDiameterCm, 100);
  const safeTurboPipeLengthCm = numOrFallback(turboPipeLengthCm, 100);
  const safeIonPumpSpacingM = numOrFallback(ionPumpSpacingM, ION_PUMP_DEFAULT_SPACING_M);
  const safeTurboQuantity = Math.max(1, Math.round(numOrFallback(turboQuantity, 1)));
  const safeRoughingQuantity = Math.max(1, Math.round(numOrFallback(roughingQuantity, 1)));

  // 러핑펌프·터보펌프는 계산으로 추천하지 않고 사용자가 카탈로그에서 직접 고릅니다.
  // (실제로 어떤 장비를 쓸지는 보유 장비/현장 사정에 달려있어 자동 추천이 의미가 없음)
  // 터보(+러핑)는 빔라인에 임시로 여러 대를 세트로 설치할 수 있으므로 대수를 곱해 반영합니다.

  const roughingModel = ROUGHING_PUMPS.find((pump) => pump.model === roughingModelKey) ?? ROUGHING_PUMPS[0];
  const roughingSpeedLps = ((roughingModel.speedLpm ?? 0) / 60) * safeRoughingQuantity;

  const turboModel = TURBO_PUMPS.find((pump) => pump.model === turboModelKey) ?? TURBO_PUMPS[0];
  const turboSpeedLps = (turboModel.speedLps ?? 0) * safeTurboQuantity;

  // 배이킹 완료 후 잔류 아웃게싱 기준 이온펌프 사이징 (surfaces는 시뮬레이션에서 다시 정확히 계산되므로
  // 여기서는 대략치로 추천값만 먼저 계산). 간격(ionPumpSpacingM)은 사용자가 조정 가능 — 넓게
  // 띄우면 그만큼 대당 용량을 자동으로 키워서 추천합니다.
  // ⭐ 보수적 추정: 베이킹 후에도 1e-9 Torr·L/s/cm² 가정 (다양한 재료/조건/불완전 배이킹 고려)
  const approximateFinalOutgassing = totalInwardAreaCm2 * 1e-9;
  // ⭐ 자동 추천 제거: 사용자가 직접 입력한 이온펌프만 사용
  const ionPumpLayout = {
    positions: [{ distanceFromStartM: 0, pumpModel: "ion-320", portSizeKey: DEFAULT_ION_PUMP_PORT_SIZE_KEY }],
    spacingM: 0,
    pumpModel: "ion-320",
    pumpCount: 1,
  };
  const activeIonPumpEntries = ionPumpEntries ?? ionPumpLayout.positions;
  // ⭐ 포트(CF 플랜지 인렛) 컨덕턴스 반영: 정격 배기속도를 그대로 합산하지 않고, 각 펌프의
  // 인렛 크기로 깎인 실효 배기속도를 합산합니다. 좁은 포트(2.75인치 등)에 큰 이온펌프를
  // 물리면 정격 성능을 다 못 씁니다.
  const ionPumpRatedTotalSpeed = activeIonPumpEntries.reduce((sum, entry) => {
    const model = ION_PUMPS.find((pump) => pump.model === entry.pumpModel);
    return sum + (model?.speedLps ?? 0);
  }, 0);
  const ionPumpEffectiveTotalSpeed = activeIonPumpEntries.reduce((sum, entry) => {
    const model = ION_PUMPS.find((pump) => pump.model === entry.pumpModel);
    const port = CF_PORT_SIZES.find((p) => p.key === entry.portSizeKey) ?? CF_PORT_SIZES.find((p) => p.key === DEFAULT_ION_PUMP_PORT_SIZE_KEY);
    const effSpeed = model ? ionPumpEffectiveSpeed(model.speedLps, port.insideDiameterMm) : 0;
    return sum + effSpeed;
  }, 0);
  const ionPumpTotalSpeed = combineIonAndNegSpeed(ionPumpEffectiveTotalSpeed, includeNeg);

  function updateIonPumpEntry(index, field, value) {
    setIonPumpEntries((current) => {
      const base = current ?? ionPumpLayout.positions.map((position) => ({ ...position }));
      return base.map((entry, i) => (i === index ? { ...entry, [field]: value } : entry));
    });
    setSimulationResult(null);
  }

  function addIonPumpEntry() {
    setIonPumpEntries((current) => {
      const base = current ?? ionPumpLayout.positions.map((position) => ({ ...position }));
      return [...base, { distanceFromStartM: 0, pumpModel: ION_PUMPS[0].model, portSizeKey: DEFAULT_ION_PUMP_PORT_SIZE_KEY }];
    });
    setSimulationResult(null);
  }

  function removeIonPumpEntry(index) {
    setIonPumpEntries((current) => {
      const base = current ?? ionPumpLayout.positions.map((position) => ({ ...position }));
      return base.filter((_, i) => i !== index);
    });
    setSimulationResult(null);
  }

  // 이온펌프 용량(ionPumpSpeedLpsTotal)과 목표압력을 뺀 나머지 시뮬레이션 조건을 한 곳에서
  // 만듭니다 — 실제 시뮬레이션 실행과 "최소/합리적 추천" 역산 계산이 이 조건을 공유합니다.
  function buildBaseSimulationConfig() {
    // STEP 파일이 없을 때는 기본값 사용: 기본 체적 10L, 기본 표면적 1000 cm²
    const surfaces = includedMetrics.length > 0
      ? includedMetrics.map((metric) => ({
          areaCm2: mm2ToCm2(metric.inwardAreaMm2),
          materialKey: outgassingMaterialKey,
        }))
      : [{ areaCm2: 1000, materialKey: outgassingMaterialKey }];

    const beamlineVolumeLiters = 0;

    // 입력칸을 편집하는 동안 빈 문자열("")로 잠깐 비어있을 수 있으므로, 계산 직전에 안전하게
    // 숫자로 변환합니다(비어있으면 프리셋 기본값으로 대체).
    const sanitizedBaking = {
      heating: {
        startTemp: numOrFallback(bakingConfig.heating.startTemp, DEFAULT_BAKING_CONFIG.heating.startTemp),
        targetTemp: numOrFallback(bakingConfig.heating.targetTemp, DEFAULT_BAKING_CONFIG.heating.targetTemp),
        duration: numOrFallback(bakingConfig.heating.duration, DEFAULT_BAKING_CONFIG.heating.duration),
      },
      holding: {
        temperature: numOrFallback(bakingConfig.holding.temperature, DEFAULT_BAKING_CONFIG.holding.temperature),
        duration: numOrFallback(bakingConfig.holding.duration, DEFAULT_BAKING_CONFIG.holding.duration),
      },
      cooling: {
        targetTemp: numOrFallback(bakingConfig.cooling.targetTemp, DEFAULT_BAKING_CONFIG.cooling.targetTemp),
        duration: numOrFallback(bakingConfig.cooling.duration, DEFAULT_BAKING_CONFIG.cooling.duration),
      },
    };
    const safeJointCount = Math.max(0, Math.round(numOrFallback(jointCount, 4)));
    const leakLoadTorrLps = calculateLeakLoad(sealTypeKey, safeJointCount);

    // STEP 파일이 없을 때는 기본값 사용: 기본 체적 10L
    const volumeLiters = totalVolumeLiters > 0 ? totalVolumeLiters + beamlineVolumeLiters : 10 + beamlineVolumeLiters;

    // 터보→이온펌프 전환은 사용자가 지정한 시점/조건 그대로 실행합니다(자동 판단 없음).
    // 터보는 대마다 자기 배관으로 붙는다고 보고 1대 규격 × 대수로 넘깁니다.
    return {
      volumeLiters,
      surfaces,
      roughingSpeedLps,
      turboUnitSpeedLps: turboModel.speedLps ?? 0,
      turboCount: safeTurboQuantity,
      ionPumpOnEvent: sanitizeSwitchEvent(ionOnEvent, DEFAULT_ION_PUMP_ON_EVENT),
      turboCloseEvent: sanitizeSwitchEvent(turboCloseEvent, DEFAULT_TURBO_CLOSE_EVENT),
      observationHours: Math.max(0, numOrFallback(observationHours, DEFAULT_OBSERVATION_HOURS)),
      targetPressureTorr,
      pipeDiameterCm: safeTurboPipeDiameterCm / 10, // mm → cm 변환
      pipeLengthCm: safeTurboPipeLengthCm / 10, // mm → cm 변환
      baking: sanitizedBaking,
      ionHeatingDurationHours: DEFAULT_ION_PUMP_HEATING_DURATION_HOURS,
      leakLoadTorrLps,
      preBakeTurboHours: 1,
    };
  }

  function handleRunSimulation() {
    setSimulationError("");

    const baseConfig = buildBaseSimulationConfig();

    try {
      // 기준값 + 불확실 상수 범위(낙관/비관 코너 + 상수별 민감도)를 함께 계산
      const result = simulateVacuumProcessRange(
        { ...baseConfig, ionPumpSpeedLpsTotal: Math.max(ionPumpTotalSpeed, 0.001), targetPressureTorr },
        { sensitivity: true },
      );
      setSimulationResult(result);
    } catch (error) {
      setSimulationError(error instanceof Error ? error.message : "시뮬레이션 계산 중 오류가 발생했습니다.");
    }
  }

  // "최소 충족"(목표 압력 기준)과 "합리적 추천"(이상적 목표에 근접, 과잉 투자 방지) 두 가지를
  // ⭐ UI는 mm 단위지만 tubeConductance는 cm을 기대하므로 변환
  const turboConductanceLps = tubeConductance(safeTurboPipeDiameterCm / 10, safeTurboPipeLengthCm / 10);
  const hasModel = parseStatus === "ready" && modelInfo;

  return (
    <div className="app app--load">
      <header className="app-header app-header--load">
        <div>
          <p className="page-kicker">Vacuum Calculator</p>
          <h1>진공 계산 (초고진공 설계)</h1>
          <p>
            STEP 파일을 업로드하면 진공 경계면 표면적을 분석해 이온펌프 용량·설치 간격을 추천하고,
            배이킹 프로세스를 반영한 전체 배기 시뮬레이션을 계산합니다.
          </p>
        </div>
        <button type="button" className="ghost-button" onClick={onBack}>
          대문으로 돌아가기
        </button>
      </header>

      <div className="vacuum-layout">
        <div className="vacuum-layout__left">
          <section className="card load-card">
            <h2>Step 1 · STEP 파일 업로드</h2>
            <div className="vacuum-file-row">
              <div className="field" style={{ flex: 1 }}>
                <span>모델링 파일 ({MODEL_FILE_EXTENSIONS.join(", ")}, 최대 {MAX_MODEL_FILE_SIZE_MB}MB)</span>
                <input type="file" accept={MODEL_FILE_EXTENSIONS.join(",")} onChange={handleFileChange} />
              </div>
              {fileName ? (
                <button type="button" className="ghost-button ghost-button--small" onClick={resetModel}>
                  초기화
                </button>
              ) : null}
            </div>

            {parseStatus === "loading" ? <p className="graph-text">형상을 분석하는 중입니다...</p> : null}
            {parseStatus === "error" ? <p className="error">{errorMessage}</p> : null}

            {hasModel ? (
              <>
                <div className="note-box">
                  {metricsRecomputing ? <p className="graph-text">내부/외부 표면적을 다시 계산하는 중입니다...</p> : null}
                  <VacuumPartChecklist
                    meshMetrics={meshMetrics}
                    includedNames={includedNames}
                    closedOverrideNames={closedOverrideNames}
                    onToggleIncluded={toggleIncluded}
                    onToggleClosedOverride={toggleClosedOverride}
                    disabled={metricsRecomputing}
                  />
                </div>

                <div className="load-preview-grid">
                  <div className="load-preview-metric">
                    <span>포함 총 부피</span>
                    <strong>{formatNumber(totalVolumeLiters, 2)} L</strong>
                  </div>
                  <div className="load-preview-metric">
                    <span>내부(진공 노출) 표면적</span>
                    <strong>{formatNumber(totalInwardAreaCm2, 1)} cm²</strong>
                  </div>
                  <div className="load-preview-metric">
                    <span>전체 표면적(참고)</span>
                    <strong>{formatNumber(totalAreaCm2, 1)} cm²</strong>
                  </div>
                  <div className="load-preview-metric">
                    <span>바운딩박스 최대 길이</span>
                    <strong>{formatNumber(bboxMaxDimM, 2)} m</strong>
                  </div>
                </div>

                <div className="field">
                  <span>표면 재질 (아웃게싱 계산 기준)</span>
                  <select value={outgassingMaterialKey} onChange={(event) => setOutgassingMaterialKey(event.target.value)}>
                    {OUTGASSING_MATERIAL_OPTIONS.map((option) => (
                      <option key={option.key} value={option.key}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </div>
              </>
            ) : null}
          </section>

          <section className="card load-card">
            <h2>Step 2 · 목표 압력</h2>
            <div className="field">
              <span>최소 충족 목표 압력 (Torr — 이 이하면 충족)</span>
              <VacuumPressureInput
                value={targetPressureTorrInput}
                onChange={setTargetPressureTorrInput}
                defaultExponent={-9}
              />
            </div>

            <div className="load-shape-fields">
              <div className="field">
                <span>플랜지/씰 종류</span>
                <select value={sealTypeKey} onChange={(event) => setSealTypeKey(event.target.value)}>
                  {SEAL_TYPE_OPTIONS.map((option) => (
                    <option key={option.key} value={option.key}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <span>이음부(플랜지) 개수</span>
                <input
                  type="number"
                  min="0"
                  value={jointCount}
                  onChange={(event) => setJointCount(event.target.value === "" ? "" : Number(event.target.value))}
                />
              </div>
            </div>
          </section>

          <section className="card load-card">
            <h2>Step 3 · 펌프 세트 구성</h2>

            <h3>러핑+터보펌프 (임시 설치, 여러 대 가능)</h3>
            <div className="load-shape-fields">
              <div className="field">
                <span>러핑펌프 선택</span>
                <select value={roughingModelKey} onChange={(event) => setRoughingModelKey(event.target.value)}>
                  {ROUGHING_PUMPS.map((pump) => (
                    <option key={pump.model} value={pump.model}>
                      {pump.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <span>러핑펌프 대수</span>
                <input
                  type="number"
                  min="1"
                  value={roughingQuantity}
                  onChange={(event) => setRoughingQuantity(event.target.value === "" ? "" : Number(event.target.value))}
                />
              </div>
            </div>
            <div className="load-shape-fields">
              <div className="field">
                <span>터보분자펌프 선택</span>
                <select value={turboModelKey} onChange={(event) => setTurboModelKey(event.target.value)}>
                  {TURBO_PUMPS.map((pump) => (
                    <option key={pump.model} value={pump.model}>
                      {pump.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <span>터보펌프 대수</span>
                <input
                  type="number"
                  min="1"
                  value={turboQuantity}
                  onChange={(event) => setTurboQuantity(event.target.value === "" ? "" : Number(event.target.value))}
                />
              </div>
            </div>

            <div className="load-shape-fields">
              <div className="field">
                <span>터보-챔버 연결 배관 내경 (mm)</span>
                <input
                  type="number"
                  min="1"
                  value={turboPipeDiameterCm}
                  onChange={(event) => setTurboPipeDiameterCm(event.target.value === "" ? "" : Number(event.target.value))}
                />
              </div>
              <div className="field">
                <span>터보-챔버 연결 배관 길이 (mm)</span>
                <input
                  type="number"
                  min="1"
                  value={turboPipeLengthCm}
                  onChange={(event) => setTurboPipeLengthCm(event.target.value === "" ? "" : Number(event.target.value))}
                />
              </div>
            </div>
            <p className="graph-text">
              배관 컨덕턴스: {formatNumber(turboConductanceLps, 1)} L/s (실효 배기속도 계산에 반영) ·
              총 러핑 {formatNumber(roughingSpeedLps * 60, 0)} L/min · 총 터보 {formatNumber(turboSpeedLps, 0)} L/s
            </p>

            <h3>이온펌프 (필요한 위치에 배치, 계속 사용)</h3>

            <div className="load-item-stack">
              {activeIonPumpEntries.map((entry, index) => (
                <div key={index} className="load-shape-fields">
                  <div className="field">
                    <span>위치 (시작점 기준, mm)</span>
                    <input
                      type="number"
                      min="0"
                      value={entry.distanceFromStartM === "" ? "" : Math.round(entry.distanceFromStartM * 1000)}
                      onChange={(event) => {
                        const raw = event.target.value;
                        updateIonPumpEntry(index, "distanceFromStartM", raw === "" ? "" : Number(raw) / 1000);
                      }}
                    />
                  </div>
                  <div className="field">
                    <span>용량</span>
                    <select
                      value={entry.pumpModel}
                      onChange={(event) => updateIonPumpEntry(index, "pumpModel", event.target.value)}
                    >
                      {ION_PUMPS.map((pump) => (
                        <option key={pump.model} value={pump.model}>
                          {pump.speedLps} L/s
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="field">
                    <span>포트 크기 (챔버-이온펌프 연결 CF 플랜지)</span>
                    <select
                      value={entry.portSizeKey ?? DEFAULT_ION_PUMP_PORT_SIZE_KEY}
                      onChange={(event) => updateIonPumpEntry(index, "portSizeKey", event.target.value)}
                    >
                      {CF_PORT_SIZES.map((port) => (
                        <option key={port.key} value={port.key}>
                          {port.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  <button type="button" className="ghost-button ghost-button--small" onClick={() => removeIonPumpEntry(index)}>
                    삭제
                  </button>
                </div>
              ))}
            </div>
            <button type="button" className="ghost-button" onClick={addIonPumpEntry}>
              이온펌프 추가
            </button>
            <p className="graph-text">
              정격 배기속도 합계: {formatNumber(ionPumpRatedTotalSpeed, 0)} L/s → 포트(CF 플랜지) 컨덕턴스 반영 실효
              배기속도 합계: {formatNumber(ionPumpEffectiveTotalSpeed, 1)} L/s
              {ionPumpEffectiveTotalSpeed < ionPumpRatedTotalSpeed * 0.9 && " — 포트가 좁아 정격 성능을 다 못 씁니다. 더 큰 CF 규격을 검토하세요."}
            </p>

            <div className="note-box">
              <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <input type="checkbox" checked={includeNeg} onChange={(event) => setIncludeNeg(event.target.checked)} />
                NEG 펌프 추가 ({NEG_PUMP.label}) — 선택 사항, 기본 미포함
              </label>
            </div>
          </section>

          <section className="card load-card">
            <h2>Step 4 · 베이킹(가열 건조) 설정</h2>


            <h3>가열</h3>
            <div className="load-shape-fields">
              <div className="field">
                <span>🔥 시작 온도 (°C)</span>
                <input
                  type="number"
                  value={bakingConfig.heating.startTemp}
                  onChange={(event) => updateBakingField("heating", "startTemp", event.target.value)}
                />
              </div>
              <div className="field">
                <span>🔥 목표 온도 (°C)</span>
                <input
                  type="number"
                  value={bakingConfig.heating.targetTemp}
                  onChange={(event) => updateBakingField("heating", "targetTemp", event.target.value)}
                />
              </div>
              <div className="field">
                <span>🔥 가열 시간 (시간)</span>
                <input
                  type="number"
                  min="0.1"
                  value={bakingConfig.heating.duration}
                  onChange={(event) => updateBakingField("heating", "duration", event.target.value)}
                />
              </div>
            </div>

            <h3>온도유지</h3>
            <div className="load-shape-fields">
              <div className="field">
                <span>⏱️ 유지 온도 (°C)</span>
                <input
                  type="number"
                  value={bakingConfig.holding.temperature}
                  onChange={(event) => updateBakingField("holding", "temperature", event.target.value)}
                />
              </div>
              <div className="field">
                <span>⏱️ 유지 시간 (시간)</span>
                <input
                  type="number"
                  min="0.1"
                  value={bakingConfig.holding.duration}
                  onChange={(event) => updateBakingField("holding", "duration", event.target.value)}
                />
              </div>
            </div>

            <h3>냉각</h3>
            <div className="load-shape-fields">
              <div className="field">
                <span>❄️ 냉각 온도 (°C)</span>
                <input
                  type="number"
                  value={bakingConfig.cooling.targetTemp}
                  onChange={(event) => updateBakingField("cooling", "targetTemp", event.target.value)}
                />
              </div>
              <div className="field">
                <span>❄️ 냉각 시간 (시간)</span>
                <input
                  type="number"
                  min="0.1"
                  value={bakingConfig.cooling.duration}
                  onChange={(event) => updateBakingField("cooling", "duration", event.target.value)}
                />
              </div>
            </div>

            <h3>터보 → 이온펌프 전환 (직접 지정)</h3>
            <p className="graph-text">
              시뮬레이션이 압력을 보고 알아서 기다리거나 이온펌프를 강제로 켜지 않습니다. 지정한 시점/조건 그대로 실행하고, 너무
              이르면 압력이 튀거나 정체되는 것이 결과에 그대로 나옵니다. 압력 조건을 끝내 못 맞추면 "미실행"으로 표시됩니다.
            </p>
            <SwitchEventFields
              title="이온펌프 ON"
              event={ionOnEvent}
              defaultExponent={-6}
              onChange={(next) => {
                setIonOnEvent(next);
                setSimulationResult(null);
              }}
            />
            <SwitchEventFields
              title="터보 밸브 닫기"
              event={turboCloseEvent}
              defaultExponent={-8}
              onChange={(next) => {
                setTurboCloseEvent(next);
                setSimulationResult(null);
              }}
            />
            <div className="load-shape-fields">
              <div className="field">
                <span>냉각 후 상온 관찰 시간 (h) — 도달 여부·최종압 판정 구간</span>
                <input
                  type="number"
                  min="0"
                  value={observationHours}
                  onChange={(event) => {
                    setObservationHours(event.target.value === "" ? "" : Number(event.target.value));
                    setSimulationResult(null);
                  }}
                />
              </div>
            </div>

          </section>
        </div>

        <div className="vacuum-layout__right">
          <section className="card load-card">
            <h2>3D 형상 뷰어</h2>
            {!hasModel ? <p className="graph-text">STEP 파일을 업로드하면 여기에 표시됩니다.</p> : null}
            {hasModel ? (
              <VacuumModelViewer
                parts={modelInfo.parts}
                bbox={modelInfo.bbox}
                includedNames={includedNames}
                meshMetricsByName={meshMetricsByName}
                bboxMaxDimM={bboxMaxDimM}
              />
            ) : null}
          </section>

          <section className="card load-card">
            <h2>Step 5 · 통합 진공도 시뮬레이션 &amp; 결과</h2>
            <button type="button" className="button" onClick={handleRunSimulation}>
              시뮬레이션 실행
            </button>
            {simulationError ? <p className="error">{simulationError}</p> : null}

            {simulationResult ? (
              <>
                <div className="load-preview-grid">
                  <div className="load-preview-metric">
                    <span>러핑+터보 세트 (임시)</span>
                    <strong>
                      러핑 {roughingModel.speedLpm} L/min × {safeRoughingQuantity} + 터보 {turboModel.speedLps} L/s ×{" "}
                      {safeTurboQuantity}
                    </strong>
                  </div>
                  <div className="load-preview-metric">
                    <span>이온펌프 (배치 목록 기준)</span>
                    <strong>
                      {activeIonPumpEntries.length}대 (
                      {activeIonPumpEntries.map((entry) => ionPumpLabel(entry.pumpModel)).join(", ")})
                    </strong>
                  </div>
                </div>

                <VacuumRangeSummary result={simulationResult} />

                <VacuumFullProcessSimulation
                  simulation={simulationResult.nominal}
                  band={simulationResult.band}
                  targetPressureTorr={simulationResult.nominal.targetPressureTorr}
                />
              </>
            ) : null}
          </section>

          <section className="card load-card">
            <h2>Step 6 · 설계 비교표 (유지시간 × 이온펌프 규격 × 터보 대수)</h2>
            <VacuumDesignSweep
              buildBaseConfig={() => ({ ...buildBaseSimulationConfig(), targetPressureTorr })}
              ionTotalSpeedFor={(unitSpeedLps, count, portSizeKey) => {
                const port = CF_PORT_SIZES.find((p) => p.key === portSizeKey) ?? CF_PORT_SIZES[0];
                return combineIonAndNegSpeed(count * ionPumpEffectiveSpeed(unitSpeedLps, port.insideDiameterMm), includeNeg);
              }}
              defaultIonCount={activeIonPumpEntries.length}
              defaultPortSizeKey={activeIonPumpEntries[0]?.portSizeKey ?? DEFAULT_ION_PUMP_PORT_SIZE_KEY}
              defaultTurboCount={safeTurboQuantity}
              defaultHoldingHours={bakingConfig.holding.duration}
            />
          </section>
        </div>
      </div>
    </div>
  );
}
