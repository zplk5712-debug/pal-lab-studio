// 진공 계산 프로그램의 핵심 물리 계산 로직.
// 압력은 항상 Torr(가속기 진공 실무 관례) / 배기속도는 L/s / 배관 치수는 cm / 시간은 hour로 통일합니다.
import {
  BAKING_MAX_REDUCTION_FACTOR,
  BAKING_REFERENCE_DOSE_HOURS_AT_120C,
  DEFAULT_ION_PUMP_HEATING_DURATION_HOURS,
  DEFAULT_ION_PUMP_ON_EVENT,
  DEFAULT_OBSERVATION_HOURS,
  DEFAULT_TURBO_CLOSE_EVENT,
  ION_PUMPS,
  ION_PUMP_COOLDOWN_TAU_HOURS,
  ION_PUMP_HEATING_RAMP_MINUTES,
  ION_PUMP_HEATING_TARGET_TEMP_C,
  ION_PUMP_PORT_NOMINAL_LENGTH_CM,
  ION_PUMP_SPECIES_FACTOR,
  ION_PUMP_SPEED_VS_PRESSURE,
  ION_PUMP_START_PRESSURE_LIMIT_TORR,
  LEAK_RATE_BY_SEAL,
  NEG_PUMP,
  OUTGASSING_BASE_RATES,
  OUTGASSING_FLOOR_RATES,
  OUTGASSING_TEMP_DOUBLING_C,
  PUMP_OVERSPEC_FACTOR,
  ROOM_AMBIENT_TEMP_C,
  ROUGHING_PUMPS,
  SIMULATION_OUTPUT_INTERVAL_HOURS,
  SIMULATION_TIME_STEP_HOURS,
  TURBO_PUMPS,
  VACUUM_MODEL_PARAMETERS,
  VACUUM_PROCESS_DEFAULTS,
} from "./vacuumCalculatorData";

// ---------------------------------------------------------------------------
// 모델 파라미터 세트 (VACUUM_MODEL_PARAMETERS의 low/nominal/high → 숫자 묶음)
// ---------------------------------------------------------------------------
// scenario: "nominal" | "optimistic" | "pessimistic". 비관 세트는 각 항목의 pessimistic 쪽 끝값,
// 낙관 세트는 그 반대쪽 끝값을 씁니다. overrides({키: 숫자})로 피팅값을 덮어쓸 수 있습니다.
export function resolveModelParameters(scenario = "nominal", overrides = {}) {
  const params = {};
  Object.entries(VACUUM_MODEL_PARAMETERS).forEach(([key, spec]) => {
    let value = spec.nominal;
    if (scenario === "pessimistic") {
      value = spec.pessimistic === "low" ? spec.low : spec.high;
    } else if (scenario === "optimistic") {
      value = spec.pessimistic === "low" ? spec.high : spec.low;
    }
    params[key] = Number.isFinite(overrides[key]) ? overrides[key] : value;
  });
  return params;
}

const NOMINAL_MODEL_PARAMETERS = resolveModelParameters("nominal");

// ---------------------------------------------------------------------------
// A. 컨덕턴스 (배관 저항)
// ---------------------------------------------------------------------------

// 원형관 컨덕턴스 (분자류 영역, 공기/N2 기준, 20°C). D, L: cm. 반환: L/s
export function tubeConductance(diameterCm, lengthCm) {
  if (!(diameterCm > 0) || !(lengthCm > 0)) {
    return Infinity;
  }
  return (12.1 * diameterCm ** 3) / lengthCm;
}

// 오리피스(구멍) 컨덕턴스. A: cm². 반환: L/s
export function apertureConductance(areaCm2) {
  return 11.6 * areaCm2;
}

export function seriesConductance(conductances) {
  const validValues = conductances.filter((value) => value > 0);
  if (validValues.length === 0) {
    return Infinity;
  }
  const inverseSum = validValues.reduce((sum, value) => sum + 1 / value, 0);
  return inverseSum > 0 ? 1 / inverseSum : Infinity;
}

export function parallelConductance(conductances) {
  return conductances.reduce((sum, value) => sum + Math.max(0, value), 0);
}

// 실효 배기속도 = (펌프 정격속도, 배관 컨덕턴스)의 조합
export function effectivePumpingSpeed(pumpSpeedLps, conductanceLps) {
  if (!(pumpSpeedLps > 0)) {
    return 0;
  }
  if (!Number.isFinite(conductanceLps)) {
    return pumpSpeedLps;
  }
  if (!(conductanceLps > 0)) {
    return 0;
  }
  return (pumpSpeedLps * conductanceLps) / (pumpSpeedLps + conductanceLps);
}

// ⭐ 실무 확인 반영: 터보펌프는 H2 압축비가 낮아, 진공이 좋아질수록(잔류가스가 H2 위주가
// 될수록) 배압에 막혀 실효 배기 기여가 줄어듭니다. 이온펌프는 이 한계가 없어 UHV로 갈수록
// 상대적으로 유리해집니다. 압력이 충분히 높을 때(P >> 기준압)는 배수가 1에 가까워 정격에
// 가깝게 기여하고, 압력이 충분히 낮아지면(P << 기준압) 0에 가까워져 기여가 사라집니다.
export function turboH2CompressionDerate(pressureTorr, referenceTorr = NOMINAL_MODEL_PARAMETERS.turboH2ReferenceTorr) {
  if (!(pressureTorr > 0)) {
    return 0;
  }
  return pressureTorr / (pressureTorr + referenceTorr);
}

// ⭐ 이온펌프의 실효 배기속도 = 정격 배기속도가 포트(CF 플랜지 인렛) 컨덕턴스로 인해 깎인 값.
// 포트를 짧은 배관으로 취급해 tubeConductance를 쓰고(ION_PUMP_PORT_NOMINAL_LENGTH_CM), 그
// 컨덕턴스와 정격속도를 effectivePumpingSpeed로 조합합니다. 인렛이 넓을수록(8인치 등)
// 컨덕턴스가 커서 정격속도에 가깝게 나오고, 좁을수록(2.75인치 등) 정격속도를 다 못 씁니다.
export function ionPumpEffectiveSpeed(pumpSpeedLps, portInsideDiameterMm) {
  const diameterCm = portInsideDiameterMm / 10;
  const portConductance = tubeConductance(diameterCm, ION_PUMP_PORT_NOMINAL_LENGTH_CM);
  return effectivePumpingSpeed(pumpSpeedLps, portConductance);
}

// 이온펌프 배기속도의 압력 의존 비율(정격 대비, 0~1). ION_PUMP_SPEED_VS_PRESSURE 표를
// log10(P) 기준 선형 보간합니다. 범위 밖은 양 끝값을 그대로 씁니다.
export function ionPumpPressureSpeedFactor(pressureTorr) {
  const table = ION_PUMP_SPEED_VS_PRESSURE;
  if (!(pressureTorr > 0)) {
    return table[0][1];
  }
  const logP = Math.log10(pressureTorr);
  if (logP <= Math.log10(table[0][0])) {
    return table[0][1];
  }
  for (let i = 1; i < table.length; i += 1) {
    const logHi = Math.log10(table[i][0]);
    if (logP <= logHi) {
      const logLo = Math.log10(table[i - 1][0]);
      const ratio = (logP - logLo) / (logHi - logLo);
      return table[i - 1][1] + (table[i][1] - table[i - 1][1]) * ratio;
    }
  }
  return table[table.length - 1][1];
}

// 이온펌프 컨디셔닝 배수(0.5 → 1, τ 6h). 켠 직후에는 정격의 절반 정도만 내다가 가동 시간이
// 쌓이며 정격에 수렴합니다. 켜지기 전(음수/비유한)은 0.
export function ionPumpConditioningFactor(hoursSinceActivation, params = NOMINAL_MODEL_PARAMETERS) {
  if (!Number.isFinite(hoursSinceActivation) || hoursSinceActivation < 0) {
    return 0;
  }
  const initialFraction = params.ionConditioningInitialFraction;
  const tauHours = Math.max(params.ionConditioningTauHours, 1e-9);
  return 1 - (1 - initialFraction) * Math.exp(-hoursSinceActivation / tauHours);
}

// ---------------------------------------------------------------------------
// B. 아웃게싱 (재료/시간/온도 의존)
// ---------------------------------------------------------------------------

export function getOutgassingProfile(materialKey) {
  return OUTGASSING_BASE_RATES[materialKey] ?? OUTGASSING_BASE_RATES.default;
}

// 온도가 아웃게싱에 미치는 가속 배수 (경험적 근사: OUTGASSING_TEMP_DOUBLING_C 마다 약 2배)
export function temperatureOutgassingMultiplier(temperatureC) {
  const delta = temperatureC - 25;
  return 2 ** (delta / OUTGASSING_TEMP_DOUBLING_C);
}

// q(t) = q1 / t^n, t: 누적 배기 경과시간(hour, 최소 0.1로 클램프해 특이점 방지)
export function outgassingRateAtTime(materialKey, cumulativeHours, temperatureC = 25) {
  const profile = getOutgassingProfile(materialKey);
  const t = Math.max(cumulativeHours, 0.1);
  const baseRate = profile.q1 / t ** profile.n;
  return baseRate * temperatureOutgassingMultiplier(temperatureC);
}

// ⭐ 실무 확인 반영: 목표 온도(예: 120°C)에 도달했다고 그 즉시 아웃게싱이 줄기 시작하지
// 않습니다. 온도가 오르면 벌크 안쪽에 있던 가스(주로 H2O·H2)가 표면 쪽으로 새로 확산되어
// 나오기 시작하는데, 그 확산이 표면까지 도달해 배기되는 데 시간이 걸리기 때문에 목표 온도
// 도달 후에도 대략 하루(기본 24시간) 정도는 압력이 계속 나빠지다가, 그 이후 새로 나온 가스가
// 빠르게 빠지면서 개선되기 시작합니다.
// ⭐ 재조정: 이전엔 정점 이후에도 감쇠가 너무 느려(정점과 같은 시정수를 재사용), 48시간을
// 유지해도 압력이 거의 정점 수준에 머물러 있는 비현실적인 결과가 나왔습니다("유지 중인데
// 왜 6승 아래로 안 내려가냐"는 피드백). 정점까지는 P(기본 24h)에 걸쳐 서서히 오르되, 정점
// 이후로는 훨씬 짧은 시정수(OUTGASSING_BULK_BUMP_FALL_TAU_HOURS)로 빠르게 빠지도록
// 비대칭 종형 곡선으로 바꿨습니다. x=0에서 0, x=P에서 정점(=1), 이후 지수적으로 감소.
export function bulkDiffusionBumpShape(hoursSinceBakeStart, params = NOMINAL_MODEL_PARAMETERS) {
  const x = Math.max(0, hoursSinceBakeStart);
  const p = Math.max(params.bulkBumpPeakHours, 1e-9);
  if (x <= p) {
    return x / p;
  }
  return Math.exp(-(x - p) / Math.max(params.bulkBumpFallTauHours, 1e-9));
}

// 표면 목록에 대해 "새로 풀려나는 가스" 부하(Torr·L/s)를 계산합니다. 온도가 높을수록(현재
// 아웃게싱 가속 배수가 클수록) 더 많은 양이 풀려나오며, 25°C(가속 없음)에서는 0입니다.
export function calculateBulkDiffusionBumpLoad(surfaces, temperatureC, hoursSinceBakeStart, params = NOMINAL_MODEL_PARAMETERS) {
  const extraMultiplier = Math.max(0, temperatureOutgassingMultiplier(temperatureC) - 1);
  const shape = bulkDiffusionBumpShape(hoursSinceBakeStart, params);
  return surfaces.reduce((sum, surface) => {
    const q1 = getOutgassingProfile(surface.materialKey).q1;
    return sum + q1 * extraMultiplier * params.bulkBumpScale * shape * surface.areaCm2;
  }, 0);
}

// 배이킹 "도스"(온도x시간)에 따른 잔류 아웃게싱 감소 배수. 120°C/48h 도스를 기준(=최대 감소치)으로 정규화.
export function bakingReductionFactor(bakingTemp, bakingDurationHours) {
  const referenceDose = BAKING_REFERENCE_DOSE_HOURS_AT_120C * temperatureOutgassingMultiplier(120);
  const actualDose = Math.max(0, bakingDurationHours) * temperatureOutgassingMultiplier(bakingTemp);
  const doseRatio = referenceDose > 0 ? actualDose / referenceDose : 0;
  return 1 + (BAKING_MAX_REDUCTION_FACTOR - 1) * Math.min(doseRatio, 1);
}

// 재료별 장기 바닥값(Torr·L/s/cm²) — 아무리 오래 배기해도 이 아래로는 잘 안 내려감
export function getOutgassingFloor(materialKey) {
  return OUTGASSING_FLOOR_RATES[materialKey] ?? OUTGASSING_FLOOR_RATES.default;
}

// 표면 목록(면적 cm², 재료키)으로 특정 시점의 총 가스부하(Torr·L/s) 계산.
// ⭐ 바닥값(floor) 반영: q1/t^n 감쇠식만 쓰면 시간이 지날수록 한없이 0에 가까워지지만,
// 실제로는 금속 벌크 수소 확산 등으로 인한 장기 잔류치가 있어 그 이하로는 내려가지 않습니다.
// bakeDoseRatio(0~1)는 "지금까지 실제로 받은 열량 ÷ 표준 베이킹 열량"입니다.
// ⭐ 바닥값도 decayingRate와 똑같이 temperatureOutgassingMultiplier로 온도 가속을 반영합니다
// (특정 수치를 겨냥한 별도 보정 계수가 아니라, 이미 다른 곳에 쓰는 것과 동일한 배수를 그대로
// 재사용하는 것뿐입니다) — 그렇지 않으면 바닥값이 온도와 무관한 상수가 되어, 아직 식지도
// 않았는데 압력이 평평하게 낮은 값에 박혀버리는 비물리적인 결과가 나옵니다.
export function calculateOutgassingLoad(surfaces, cumulativeHours, temperatureC = 25, reductionFactor = 1, bakeDoseRatio = 0, floorScale = 1) {
  const clampedDoseRatio = Math.min(1, Math.max(0, bakeDoseRatio));
  const tempMultiplier = temperatureOutgassingMultiplier(temperatureC);

  return surfaces.reduce((sum, surface) => {
    // ⭐ 핵심: 시간에 따른 q(t) = q1/t^n 계속 감소
    // 냉각 중에도 cumulativeHours 증가 → decayingRate 계속 감소
    // 온도 의존성도 포함 (온도는 가속계수일 뿐, 새로운 아웃게싱 생성 아님)
    const decayingRate = outgassingRateAtTime(surface.materialKey, cumulativeHours, temperatureC);

    const unbakedFloor = getOutgassingProfile(surface.materialKey).q1;
    const bakedFloor = getOutgassingFloor(surface.materialKey) * floorScale;

    // 배이킹 도스에 따른 바닥값(누적 열량 반영) × 온도 가속(decayingRate와 동일한 배수)
    const floorRate = unbakedFloor * (bakedFloor / unbakedFloor) ** clampedDoseRatio * tempMultiplier;

    // ⭐ 중요: decayingRate가 floorRate 이상이면 그것 사용 (시간에 따른 감소 반영)
    // decayingRate가 floorRate 아래로 내려가면 floorRate로 클램프 (최소값 유지)
    // 냉각 중: 시간 증가 → decayingRate 계속 감소, 온도 하강 → floorRate도 함께 감소
    // → 둘 다 매끄럽게 이어지며 진공 점진적 개선
    const rate = Math.max(decayingRate, floorRate);

    return sum + rate * surface.areaCm2;
  }, 0);
}

// 이온펌프 자체의 초기 아웃게싱 부하(Torr·L/s). 처음 돌릴 때 펌프 내부(티타늄 전극·바디)에서
// 나오는 가스이며, 가동 시간이 쌓이면서 빠르게 줄어듭니다. 이것 때문에 액티베이션 직후에는
// 배기속도가 수십 배로 늘어나도 챔버 압력이 그만큼 바로 좋아지지 않습니다.
// 이온펌프 자체의 액티베이션 히팅 온도. 세기 조절 없는 On/Off 방식: 켜지면 수분 내로
// ION_PUMP_HEATING_TARGET_TEMP_C까지 빠르게 올라가 그 온도를 유지하고, heatingDurationHours가
// 지나 꺼지면 별도 냉각장치 없이 실내 환경온도(ROOM_AMBIENT_TEMP_C, 21°C·저습도 항온항습실
// 기준)로 자연 냉각(지수 감쇠)됩니다. 챔버 베이킹 온도와는 무관합니다.
export function ionPumpOwnTemperature(hoursSinceActivation, heatingDurationHours) {
  if (!Number.isFinite(hoursSinceActivation) || hoursSinceActivation < 0) {
    return ROOM_AMBIENT_TEMP_C;
  }
  const rampHours = ION_PUMP_HEATING_RAMP_MINUTES / 60;
  if (hoursSinceActivation <= heatingDurationHours) {
    if (hoursSinceActivation < rampHours) {
      const ratio = hoursSinceActivation / rampHours;
      return ROOM_AMBIENT_TEMP_C + (ION_PUMP_HEATING_TARGET_TEMP_C - ROOM_AMBIENT_TEMP_C) * ratio;
    }
    return ION_PUMP_HEATING_TARGET_TEMP_C;
  }
  const hoursSinceOff = hoursSinceActivation - heatingDurationHours;
  const decay = Math.exp(-hoursSinceOff / ION_PUMP_COOLDOWN_TAU_HOURS);
  return ROOM_AMBIENT_TEMP_C + (ION_PUMP_HEATING_TARGET_TEMP_C - ROOM_AMBIENT_TEMP_C) * decay;
}

export function ionPumpStartupLoad(ionSpeedLps, hoursSinceActivation, heatingDurationHours, params = NOMINAL_MODEL_PARAMETERS) {
  if (!(ionSpeedLps > 0) || !Number.isFinite(hoursSinceActivation)) {
    return 0;
  }
  const c = params.ionStartupOutgassingC;
  const n = params.ionStartupOutgassingN;
  // (1 + t)로 나눠 t=0 부근에서 값이 발산하지 않게 합니다. 온도 가속은 챔버 베이킹 온도가
  // 아니라 이온펌프 자체 히팅 온도(ionPumpOwnTemperature)를 따릅니다.
  const t = Math.max(hoursSinceActivation, 0);
  const ownTemp = ionPumpOwnTemperature(hoursSinceActivation, heatingDurationHours);
  return ((ionSpeedLps * c) / (1 + t) ** n) * temperatureOutgassingMultiplier(ownTemp);
}

// 실제 리크 + 버추얼 리크로 인한 상시 가스 부하(Torr·L/s). 베이킹으로 줄어들지 않는 별도
// 항목이며, 씰(플랜지) 종류와 이음부 개수를 곱해 추정합니다.
export function calculateLeakLoad(sealTypeKey, jointCount) {
  const sealInfo = LEAK_RATE_BY_SEAL[sealTypeKey] ?? LEAK_RATE_BY_SEAL.cf_metal_gasket;
  return sealInfo.torrLps * Math.max(0, jointCount);
}

// ---------------------------------------------------------------------------
// 펌프 선정 (20% 오버스펙 마진 공통 적용)
// ---------------------------------------------------------------------------

export function applyOverspecMargin(requiredSpeed) {
  return requiredSpeed * PUMP_OVERSPEC_FACTOR;
}

// 후보 모델 중 designSpeed(오버스펙 반영값) 이상을 만족하는 가장 근접한 상위 모델을 고른다.
function pickSmallestSufficientModel(candidates, designSpeed, speedKey) {
  const sorted = [...candidates].sort((a, b) => a[speedKey] - b[speedKey]);
  const sufficient = sorted.find((item) => item[speedKey] >= designSpeed);
  return sufficient ?? sorted[sorted.length - 1] ?? null;
}

// ⭐ 이온펌프 최적 선택: 용량 우선 증가, 300L/s 이후 개수 증가
// designSpeed: 필요 배기속도 (L/s, 오버스펙 반영)
// scopeLengthM: 빔라인 길이(m) — 길수록 용량 큰 펌프 고려
// totalVolumeL: 총 체적(L) — 크수록 용량 큰 펌프 고려
function pickOptimalIonPumpModel(designSpeed, scopeLengthM = 0, totalVolumeL = 0) {
  // 300 L/s 이하: 용량을 최대한 올려서 추천 (1개)
  const underThreshold = ION_PUMPS.filter((p) => p.speedLps <= 300);
  const overThreshold = ION_PUMPS.filter((p) => p.speedLps > 300);

  if (designSpeed <= 300) {
    // 300 L/s 이하 용량 중에서 필요 배기속도를 만족하는 최소 모델 선택
    const sorted = [...underThreshold].sort((a, b) => a.speedLps - b.speedLps);
    const sufficient = sorted.find((item) => item.speedLps >= designSpeed);
    if (sufficient) {
      return { model: sufficient, pumpCount: 1 };
    }
    // 마지막 모델도 부족하면, 그 모델로 개수 결정 (최대 5대 제한)
    const lastModel = sorted[sorted.length - 1];
    const count = Math.min(5, Math.ceil(designSpeed / (lastModel?.speedLps || 1)));
    return { model: lastModel, pumpCount: count };
  }

  // 300 L/s 초과: 전략 선택
  // - 빔라인이 길거나 체적이 크면: 400/500 L/s 펌프 사용
  // - 그 외: 300 L/s의 개수로 대응
  const isLargeScope = scopeLengthM >= 6 || totalVolumeL >= 100;

  if (isLargeScope && overThreshold.length > 0) {
    // 400/500 L/s 펌프 사용 고려
    const sorted = [...overThreshold].sort((a, b) => a.speedLps - b.speedLps);
    const sufficient = sorted.find((item) => item.speedLps >= designSpeed);
    if (sufficient) {
      return { model: sufficient, pumpCount: 1 };
    }
    // 최대 모델도 부족하면, 최대 모델 여러 개
    const maxModel = sorted[sorted.length - 1];
    const count = Math.ceil(designSpeed / (maxModel?.speedLps || 1));
    return { model: maxModel, pumpCount: count };
  }

  // 기본: 300 L/s의 개수 증가
  const model300 = ION_PUMPS.find((p) => p.speedLps === 300);
  if (model300) {
    const count = Math.ceil(designSpeed / 300);
    return { model: model300, pumpCount: count };
  }

  // Fallback
  return { model: ION_PUMPS[ION_PUMPS.length - 1], pumpCount: 1 };
}

export function recommendRoughingPump(requiredSpeedLps) {
  const designSpeedLpm = applyOverspecMargin(requiredSpeedLps) * 60;
  const pick = pickSmallestSufficientModel(ROUGHING_PUMPS, designSpeedLpm, "speedLpm");
  return { ...pick, requiredSpeedLps, designSpeedLpm };
}

export function recommendTurboPump(requiredSpeedLps) {
  const designSpeedLps = applyOverspecMargin(requiredSpeedLps);
  const pick = pickSmallestSufficientModel(TURBO_PUMPS, designSpeedLps, "speedLps");
  return { ...pick, requiredSpeedLps, designSpeedLps };
}

// ---------------------------------------------------------------------------
// D. 다단계 배기 시퀀스 - 개별 단계 시간 계산
// ---------------------------------------------------------------------------

// 목표 시간 안에 pressureFromTorr -> pressureToTorr 도달을 위해 필요한 배기속도(L/s) 역산
export function calculateRequiredSpeedForTimeTarget(volumeLiters, pressureFromTorr, pressureToTorr, timeHours) {
  if (!(timeHours > 0) || !(volumeLiters > 0) || !(pressureFromTorr > pressureToTorr)) {
    return 0;
  }
  return (volumeLiters * Math.log(pressureFromTorr / pressureToTorr)) / (timeHours * 3600);
}

// 러핑펌프 단독 기동: 대기압 -> 터보 기동 압력(기본 1e-2 Torr)
export function calculateRoughingTime(volumeLiters, roughingSpeedLps) {
  const { atmosphericPressureTorr, turboStartTorr } = VACUUM_PROCESS_DEFAULTS;
  if (!(roughingSpeedLps > 0)) {
    return 0;
  }
  const timeSeconds = (volumeLiters / roughingSpeedLps) * Math.log(atmosphericPressureTorr / turboStartTorr);
  return timeSeconds / 3600;
}

// ---------------------------------------------------------------------------
// F. 이온펌프 사이징 + 설치 간격 (챔버 단독 / 빔라인 연장 스코프)
// ---------------------------------------------------------------------------

// 이온펌프 1대의 기본 영향권(효과 범위): 설치 지점 기준 좌우 약 2m (= 기본 간격 4m).
// 항상 정확히 4m 간격인 건 아니며, 더 큰 용량 펌프를 쓰면 그만큼 더 넓게 띄워 설치할 수 있습니다.
export const ION_PUMP_DEFAULT_SPACING_M = 4;

// 특정 간격(spacingM)으로 설치했을 때, 그 구간 중앙(가장 먼 지점)의 압력이 목표치를 넘지 않도록
// 하는 데 필요한 국소 배기속도(L/s). 간격이 넓을수록(=구간이 길수록) 더 큰 용량이 필요합니다.
// 근사: 중앙지점 압력 ≈ (구간 가스부하)/S_pump + 컨덕턴스 손실분. 여기서는 간단히
// "구간 가스부하 / 목표압력"을 국소 요구속도로 잡고, 컨덕턴스 손실만큼 여유(50%)를 더 둡니다.
function requiredSpeedForSpacing(outgassingLoadPerMeter, spacingM, pipeInnerDiameterCm, targetPressureTorr) {
  const segmentLoad = outgassingLoadPerMeter * spacingM;
  const baseSpeed = targetPressureTorr > 0 ? segmentLoad / targetPressureTorr : 0;

  // 컨덕턴스 손실 보정: 간격의 절반 거리를 흐르는 동안의 컨덕턴스가 낮으면 그만큼 속도를 더 키움
  const halfSpacingCm = (spacingM / 2) * 100;
  const conductance = tubeConductance(pipeInnerDiameterCm, halfSpacingCm);
  const effectiveSpeed = Number.isFinite(conductance) ? effectivePumpingSpeed(baseSpeed, conductance) : baseSpeed;
  // effectiveSpeed <= baseSpeed 이므로, baseSpeed를 그대로 요구치로 쓰지 않고 손실을 보상해 역산
  if (!(effectiveSpeed > 0)) {
    return baseSpeed;
  }
  return baseSpeed * (baseSpeed / effectiveSpeed);
}

export function calculateIonPumpLayout({
  scopeMode,
  totalOutgassingLoadTorrLps,
  scopeLengthM,
  pipeInnerDiameterMm,
  targetPressureTorr,
  desiredSpacingM, // 사용자가 직접 지정하는 설치 간격(m). 지정 안 하면 기본 4m 사용.
}) {
  const requiredSpeed = targetPressureTorr > 0 ? totalOutgassingLoadTorrLps / targetPressureTorr : 0;
  const designSpeed = applyOverspecMargin(requiredSpeed);

  if (scopeMode !== "beamline_segment" || !(scopeLengthM > 0)) {
    // ⭐ 사용자 요구: 용량 우선 증가, 300L/s 이후 개수 증가
    const optimalChoice = pickOptimalIonPumpModel(designSpeed, 0, 0);
    const model = optimalChoice.model;
    const chamberPumpCount = optimalChoice.pumpCount;
    return {
      pumpModel: model?.model ?? null,
      pumpSpeedLps: model?.speedLps ?? null,
      pumpCount: chamberPumpCount,
      spacingM: 0,
      positions: Array.from({ length: chamberPumpCount }, () => ({
        distanceFromStartM: 0,
        pumpModel: model?.model ?? null,
      })),
      requiredSpeedLps: requiredSpeed,
      designSpeedLps: designSpeed,
      coverageCheck: true,
    };
  }

  const outgassingPerMeter = totalOutgassingLoadTorrLps / scopeLengthM;
  const pipeInnerDiameterCm = (pipeInnerDiameterMm || 25) / 10;
  const spacingM = desiredSpacingM > 0 ? desiredSpacingM : ION_PUMP_DEFAULT_SPACING_M;

  // 지정된 간격으로 균등 분할(펌프는 각 구간 "중앙"에 배치 — 좌우 절반씩 영향권을 나눠 커버)
  const pumpCount = Math.max(1, Math.round(scopeLengthM / spacingM));
  const actualSpacingM = scopeLengthM / pumpCount;

  // 이 간격에서 실제로 필요한 국소(대당) 배기속도를 계산해, 간격이 넓을수록 더 큰 용량을 자동 선정
  const requiredSpeedPerPump = applyOverspecMargin(
    requiredSpeedForSpacing(outgassingPerMeter, actualSpacingM, pipeInnerDiameterCm, targetPressureTorr),
  );
  // ⭐ 사용자 요구: 용량 우선 증가(300L/s까지), 빔라인 길면 400/500L/s 고려
  const optimalChoice = pickOptimalIonPumpModel(requiredSpeedPerPump, scopeLengthM, 0);
  const model = optimalChoice.model;

  const positions = Array.from({ length: pumpCount }, (_, index) => ({
    distanceFromStartM: Number((actualSpacingM * (index + 0.5)).toFixed(2)),
    pumpModel: model?.model ?? null,
  }));

  return {
    pumpModel: model?.model ?? null,
    pumpSpeedLps: model?.speedLps ?? null,
    pumpCount,
    spacingM: Number(actualSpacingM.toFixed(2)),
    positions,
    requiredSpeedLps: requiredSpeed,
    requiredSpeedPerPumpLps: requiredSpeedPerPump,
    designSpeedLps: designSpeed,
    coverageCheck: model ? model.speedLps >= requiredSpeedPerPump : false,
  };
}

// ---------------------------------------------------------------------------
// 통합 진공도 시뮬레이션 - 전체 공정을 하나로 이어붙인 P(t)
// ---------------------------------------------------------------------------
//
// ⭐ 설계 도구 원칙 (2026-12 개정): 이 시뮬레이션은 이온펌프 규격·터보 대수·베이크 시간을 "정하는"
// 도구입니다. 그래서 결과가 저절로 잘 나오게 만드는 자동 장치(압력이 충분히 낮아질 때까지 기다렸다
// 터보를 닫기, 이온펌프 강제 기동 등)를 두지 않습니다.
//  - 운전 조건(펌프 규격·대수, 승온/유지/냉각 시간, 이온펌프 ON·터보 밸브 닫기 시점)은 전부 입력값.
//  - 입력대로 했을 때 압력이 튀거나 정체되거나 목표에 못 미치면 그대로 결과와 경고에 나옵니다.
//  - 근거가 약한 상수는 VACUUM_MODEL_PARAMETERS의 범위로 두고, 낙관/기준/비관 3세트로 돌려 범위 표시.
// 물리 근거가 있는 부분(암시적 적분, 벽 온도 2단 지연 구조, 압력의존 이온펌프 속도)은 유지합니다.

const ROUGHING_SAMPLES = 40;
const PRESSURE_SOLVER_FLOOR_TORR = 1e-16;
const PRESSURE_SOLVER_ITERATIONS = 40;
// 전환 직후 진단 창(h)과 판정 기준
const SWITCH_DIAGNOSTIC_WINDOW_HOURS = 6;
const SWITCH_SPIKE_RATIO = 1.5; // 닫는 순간 압력 대비 이 배수 이상 오르면 "튐"
const SWITCH_STALL_RATIO = 0.8; // 진단 창 끝 압력이 닫는 순간의 80% 이상이면 "정체"

// 히터를 끈 뒤(냉각 시작 기준 경과시간 h) 챔버 벽 온도. 재킷이 τj로 먼저 식고, 벽은 그 재킷을
// τw로 따라가는 2단 1차 지연의 해석해입니다(구조는 물리 근거, τ 값은 모델 파라미터 범위).
export function bakeWallTemperatureDuringCooling(
  hoursSinceCoolingStart,
  holdTempC,
  ambientTempC,
  coolingDurationHours,
  params = NOMINAL_MODEL_PARAMETERS,
) {
  const deltaT = holdTempC - ambientTempC;
  const h = Math.max(0, hoursSinceCoolingStart);
  if (!(coolingDurationHours > 0)) {
    return ambientTempC;
  }
  const tauJacket = Math.max(coolingDurationHours * params.coolingJacketTauFraction, 1e-9);
  const tauWall = Math.max(coolingDurationHours * params.coolingWallTauFraction, 1e-9);
  if (Math.abs(tauJacket - tauWall) < 1e-9) {
    return ambientTempC + deltaT * (1 + h / tauJacket) * Math.exp(-h / tauJacket);
  }
  const shape = (tauJacket * Math.exp(-h / tauJacket) - tauWall * Math.exp(-h / tauWall)) / (tauJacket - tauWall);
  return ambientTempC + deltaT * shape;
}

// 암시적 오일러 한 스텝: V·(P − P0)/dt + S(P)·P − Q = 0 을 P에 대해 풉니다.
// S(P)·P는 P에 대해 단조 증가라 해가 하나이므로 log(P) 이분법으로 찾습니다.
// 상한 P0 + Q·dt/V 에서는 좌변이 항상 0 이상(배기원이 전혀 없으면 정확히 그 값이 해).
function solveImplicitPressureStep({ previousPressure, gasLoad, volumeLiters, dtSeconds, speedAt }) {
  const capacity = volumeLiters / dtSeconds; // L/s
  const residual = (p) => capacity * (p - previousPressure) + speedAt(p) * p - gasLoad;
  const hi = Math.max(previousPressure + gasLoad / capacity, PRESSURE_SOLVER_FLOOR_TORR);
  let lo = Math.max(Math.min(previousPressure, hi) / 10, PRESSURE_SOLVER_FLOOR_TORR);
  while (lo > PRESSURE_SOLVER_FLOOR_TORR && residual(lo) > 0) {
    lo = Math.max(lo / 100, PRESSURE_SOLVER_FLOOR_TORR);
  }
  if (residual(lo) >= 0) {
    return lo;
  }
  let logLo = Math.log10(lo);
  let logHi = Math.log10(hi);
  for (let i = 0; i < PRESSURE_SOLVER_ITERATIONS; i += 1) {
    const logMid = 0.5 * (logLo + logHi);
    if (residual(10 ** logMid) > 0) {
      logHi = logMid;
    } else {
      logLo = logMid;
    }
  }
  return 10 ** (0.5 * (logLo + logHi));
}

// 재료별로 면적을 합칩니다(가스부하는 면적에 선형이라 결과 동일, 부품 수백 개일 때 계산량 절감).
function aggregateSurfacesByMaterial(surfaces) {
  const byKey = new Map();
  (surfaces ?? []).forEach((surface) => {
    const area = Number(surface.areaCm2);
    if (!(area > 0)) {
      return;
    }
    byKey.set(surface.materialKey, (byKey.get(surface.materialKey) ?? 0) + area);
  });
  return Array.from(byKey, ([materialKey, areaCm2]) => ({ materialKey, areaCm2 }));
}

function describeEvent(event, anchors) {
  const anchorLabel = { bakeStart: "가열 시작", holdingStart: "유지 시작", coolingStart: "냉각 시작", coolingEnd: "냉각 끝" }[
    event.anchor
  ];
  const offset = Number(event.offsetHours) || 0;
  const base = `${anchorLabel ?? event.anchor} ${offset >= 0 ? "+" : ""}${offset}h`;
  const at = anchors[event.anchor];
  return event.mode === "pressure"
    ? `${base} 이후 ${Number(event.pressureTorr).toExponential(1)} Torr 이하`
    : `${base} (공정 ${Number.isFinite(at) ? (at + offset).toFixed(1) : "?"}h)`;
}

// config: {
//   volumeLiters, surfaces: [{areaCm2, materialKey}], roughingSpeedLps,
//   turboUnitSpeedLps, turboCount (없으면 turboSpeedLps를 1대로 취급), pipeDiameterCm, pipeLengthCm (터보 1대당 배관),
//   ionPumpSpeedLpsTotal (포트 컨덕턴스 반영 실효 정격 합계),
//   baking: { heating:{startTemp,targetTemp,duration}, holding:{temperature,duration}, cooling:{targetTemp,duration} },
//   ionPumpOnEvent, turboCloseEvent: { mode: "time"|"pressure", anchor, offsetHours, pressureTorr },
//   observationHours (냉각 후 상온 관찰), targetPressureTorr, leakLoadTorrLps, preBakeTurboHours,
//   modelParams (resolveModelParameters 결과, 없으면 기준값)
// }
export function simulateFullVacuumProcess(config) {
  const {
    volumeLiters,
    roughingSpeedLps,
    pipeDiameterCm,
    pipeLengthCm,
    ionPumpSpeedLpsTotal,
    baking,
    targetPressureTorr,
    leakLoadTorrLps = 0,
    preBakeTurboHours = VACUUM_PROCESS_DEFAULTS.preBakeTurboHours,
    ionHeatingDurationHours = DEFAULT_ION_PUMP_HEATING_DURATION_HOURS,
    ionPumpOnEvent = DEFAULT_ION_PUMP_ON_EVENT,
    turboCloseEvent = DEFAULT_TURBO_CLOSE_EVENT,
    observationHours = DEFAULT_OBSERVATION_HOURS,
    modelParams = NOMINAL_MODEL_PARAMETERS,
  } = config;
  const surfaces = aggregateSurfacesByMaterial(config.surfaces);
  const turboCount = Number.isFinite(config.turboCount) ? Math.max(0, Math.round(config.turboCount)) : 1;
  const turboUnitSpeedLps = Number.isFinite(config.turboUnitSpeedLps) ? config.turboUnitSpeedLps : config.turboSpeedLps;

  const { atmosphericPressureTorr, turboStartTorr } = VACUUM_PROCESS_DEFAULTS;

  // 터보는 대마다 자기 배관(포트)으로 붙는다고 보고, 1대의 실효속도 × 대수로 합산합니다.
  const turboConductance = tubeConductance(pipeDiameterCm, pipeLengthCm);
  const turboSeff = turboCount * effectivePumpingSpeed(turboUnitSpeedLps, turboConductance);
  const ionSeff = Math.max(ionPumpSpeedLpsTotal ?? 0, 0);
  const safeVolumeLiters = Math.max(volumeLiters, 1e-3);

  const stageBoundaries = [];
  const timeSeries = [];
  const warnings = [];

  // Stage 0: 러핑펌프 단독 (대기압 -> 1e-2 Torr), 해석식
  const roughingHours = calculateRoughingTime(volumeLiters, roughingSpeedLps);
  for (let i = 0; i <= ROUGHING_SAMPLES; i += 1) {
    const progress = i / ROUGHING_SAMPLES;
    timeSeries.push({
      t: roughingHours * progress,
      temperature: 25,
      pressure: atmosphericPressureTorr * (turboStartTorr / atmosphericPressureTorr) ** progress,
      activePumpSet: "러핑펌프",
      stageName: "러핑펌프 단독 기동",
    });
  }
  stageBoundaries.push({ stageName: "러핑펌프 단독 기동", startTime: 0, endTime: roughingHours });

  const holdTemp = baking.holding.temperature;
  const ambientTemp = baking.cooling.targetTemp;
  const preBakeHours = Math.max(preBakeTurboHours, 0);
  const heatingHours = Math.max(baking.heating.duration, 0);
  const holdingHours = Math.max(baking.holding.duration, 0);
  const coolingHours = Math.max(baking.cooling.duration, 0);
  const observeHours = Math.max(observationHours, 0);

  const anchors = {};
  anchors.bakeStart = roughingHours + preBakeHours;
  anchors.holdingStart = anchors.bakeStart + heatingHours;
  anchors.coolingStart = anchors.holdingStart + holdingHours;
  anchors.coolingEnd = anchors.coolingStart + coolingHours;
  const endHour = anchors.coolingEnd + observeHours;
  const eventEarliestHour = (event) => (anchors[event.anchor] ?? anchors.bakeStart) + (Number(event.offsetHours) || 0);
  const ionEarliest = eventEarliestHour(ionPumpOnEvent);
  const turboEarliest = eventEarliestHour(turboCloseEvent);

  const phases = [
    { key: "prebake", name: "터보펌프 기동 (배이킹 전)", duration: preBakeHours, tempAt: () => 25 },
    {
      key: "heating",
      name: "가열",
      duration: heatingHours,
      tempAt: (localHour) => {
        const ratio = heatingHours > 0 ? localHour / heatingHours : 1;
        return baking.heating.startTemp + (baking.heating.targetTemp - baking.heating.startTemp) * ratio;
      },
    },
    { key: "holding", name: "유지", duration: holdingHours, tempAt: () => holdTemp },
    {
      key: "cooling",
      name: "냉각",
      duration: coolingHours,
      tempAt: (localHour) => bakeWallTemperatureDuringCooling(localHour, holdTemp, ambientTemp, coolingHours, modelParams),
    },
    {
      key: "observe",
      name: "상온 관찰 (최종 도달 확인)",
      duration: observeHours,
      tempAt: (localHour) =>
        bakeWallTemperatureDuringCooling(coolingHours + localHour, holdTemp, ambientTemp, coolingHours, modelParams),
    },
  ];

  const referenceDoseHours = BAKING_REFERENCE_DOSE_HOURS_AT_120C * temperatureOutgassingMultiplier(120);
  let accumulatedDoseHours = 0;
  const reductionFactor = bakingReductionFactor(holdTemp, heatingHours + holdingHours);

  let pressure = turboStartTorr;
  let ionRequestedHour = null;
  let ionPumpActivated = false;
  let activationHour = null;
  let turboCloseStartHour = null;
  let turboValveClosedHour = null;
  let pressureAtTurboClose = null;
  let ionOnAtTurboClose = null;
  let lastIonEffectiveSpeed = 0;
  let lastGasLoad = 0;

  const dtNominal = SIMULATION_TIME_STEP_HOURS;
  const outputEvery = Math.max(1, Math.round(SIMULATION_OUTPUT_INTERVAL_HOURS / dtNominal));
  const rampHours = Math.max(modelParams.turboValveRampHours, 1e-9);

  const turboOpenFraction = (t) =>
    turboCloseStartHour == null ? 1 : Math.min(1, Math.max(0, 1 - (t - turboCloseStartHour) / rampHours));

  const pumpLabel = (t) => {
    const open = turboOpenFraction(t);
    if (open <= 0) {
      return ionPumpActivated ? "이온펌프 단독" : "배기원 없음 (터보 닫힘, 이온펌프 꺼짐)";
    }
    const turboText = open < 1 ? "터보 밸브 닫는 중" : "터보펌프(+러핑 백킹)";
    return ionPumpActivated ? `${turboText} + 이온펌프` : turboText;
  };

  let cumulativeHour = roughingHours;
  phases.forEach((phase) => {
    const startHour = cumulativeHour;
    const duration = phase.duration;
    const isBakePhase = phase.key === "heating" || phase.key === "holding" || phase.key === "cooling";

    timeSeries.push({ t: startHour, temperature: phase.tempAt(0), pressure, activePumpSet: pumpLabel(startHour), stageName: phase.name });

    const stepCount = duration > 0 ? Math.max(1, Math.ceil(duration / dtNominal - 1e-9)) : 0;
    const dtHours = stepCount > 0 ? duration / stepCount : 0;
    let previousTemp = phase.tempAt(0);

    for (let step = 1; step <= stepCount; step += 1) {
      const stepStart = startHour + dtHours * (step - 1);
      const t = startHour + dtHours * step;
      const temperature = phase.tempAt(dtHours * step);

      if (isBakePhase) {
        accumulatedDoseHours +=
          dtHours * 0.5 * (temperatureOutgassingMultiplier(previousTemp) + temperatureOutgassingMultiplier(temperature));
      }
      previousTemp = temperature;
      const bakeDoseRatio = referenceDoseHours > 0 ? accumulatedDoseHours / referenceDoseHours : 0;

      // ── 사용자 지정 이벤트 (직전 스텝 압력 기준으로 판정; 배기속도 자체는 아래에서 암시적으로 풂)
      if (
        ionRequestedHour == null &&
        stepStart >= ionEarliest - 1e-9 &&
        (ionPumpOnEvent.mode !== "pressure" || pressure <= ionPumpOnEvent.pressureTorr)
      ) {
        ionRequestedHour = stepStart;
      }
      // 이온펌프는 기동 한계압(ION_PUMP_START_PRESSURE_LIMIT_TORR)보다 높으면 켜지지 않습니다.
      if (!ionPumpActivated && ionRequestedHour != null && pressure <= ION_PUMP_START_PRESSURE_LIMIT_TORR) {
        ionPumpActivated = true;
        activationHour = stepStart;
        if (stepStart - ionRequestedHour > 1e-6) {
          warnings.push({
            level: "warn",
            code: "ion_start_delayed",
            message: `이온펌프 ON 지시(${ionRequestedHour.toFixed(1)}h) 시점 압력이 기동 한계 ${ION_PUMP_START_PRESSURE_LIMIT_TORR.toExponential(0)} Torr보다 높아 ${stepStart.toFixed(1)}h에야 켜짐`,
          });
        }
      }
      if (
        turboCloseStartHour == null &&
        stepStart >= turboEarliest - 1e-9 &&
        (turboCloseEvent.mode !== "pressure" || pressure <= turboCloseEvent.pressureTorr)
      ) {
        turboCloseStartHour = stepStart;
        pressureAtTurboClose = pressure;
        ionOnAtTurboClose = ionPumpActivated;
      }

      const turboFraction = turboOpenFraction(t);
      if (turboValveClosedHour == null && turboCloseStartHour != null && turboFraction <= 0) {
        turboValveClosedHour = turboCloseStartHour + rampHours;
      }
      const hoursSinceActivation = ionPumpActivated ? t - activationHour : -1;
      const ionScale = ionPumpActivated ? ionSeff * ionPumpConditioningFactor(hoursSinceActivation, modelParams) : 0;
      const turboRef = modelParams.turboH2ReferenceTorr;
      const speedAt = (p) => turboSeff * turboH2CompressionDerate(p, turboRef) * turboFraction + ionScale * ionPumpPressureSpeedFactor(p);

      const ionStartupLoad = ionPumpActivated
        ? ionPumpStartupLoad(ionSeff, hoursSinceActivation, ionHeatingDurationHours, modelParams)
        : 0;
      const gasLoad =
        calculateOutgassingLoad(
          surfaces,
          Math.max(t, 0.1),
          temperature,
          1,
          phase.key === "prebake" ? 0 : bakeDoseRatio,
          modelParams.outgassingFloorScale ?? 1,
        ) +
        calculateBulkDiffusionBumpLoad(surfaces, temperature, t - anchors.bakeStart, modelParams) +
        leakLoadTorrLps +
        ionStartupLoad;

      pressure = Math.min(
        solveImplicitPressureStep({
          previousPressure: pressure,
          gasLoad,
          volumeLiters: safeVolumeLiters,
          dtSeconds: dtHours * 3600,
          speedAt,
        }),
        atmosphericPressureTorr,
      );
      lastGasLoad = gasLoad;
      lastIonEffectiveSpeed = ionScale * ionPumpPressureSpeedFactor(pressure);

      if (step % outputEvery === 0 || step === stepCount) {
        timeSeries.push({ t, temperature, pressure, activePumpSet: pumpLabel(t), stageName: phase.name });
      }
    }

    stageBoundaries.push({ stageName: phase.name, startTime: startHour, endTime: startHour + duration });
    cumulativeHour = startHour + duration;
  });

  const finalPressureTorr = timeSeries[timeSeries.length - 1]?.pressure ?? null;

  // ── 전환/운전 진단: 입력 조건이 실제로 실행됐는지, 실행 결과가 나빴는지 그대로 알려줌
  if (ionRequestedHour == null) {
    warnings.push({
      level: "error",
      code: "ion_not_started",
      message: `이온펌프 ON 조건(${describeEvent(ionPumpOnEvent, anchors)})이 시뮬레이션 끝(${endHour.toFixed(1)}h)까지 충족되지 않아 이온펌프가 켜지지 않음`,
    });
  } else if (!ionPumpActivated) {
    warnings.push({
      level: "error",
      code: "ion_start_blocked",
      message: `이온펌프 ON 지시는 있었으나 압력이 기동 한계 ${ION_PUMP_START_PRESSURE_LIMIT_TORR.toExponential(0)} Torr 이하로 내려가지 않아 끝까지 켜지지 않음`,
    });
  }
  if (turboCloseStartHour == null) {
    warnings.push({
      level: "error",
      code: "turbo_not_closed",
      message: `터보 밸브 닫기 조건(${describeEvent(turboCloseEvent, anchors)})이 끝까지 충족되지 않음 — 최종압은 터보가 붙은 상태의 값이라 이온펌프 설계 근거로 쓰면 안 됨`,
    });
  } else {
    if (!ionOnAtTurboClose) {
      warnings.push({
        level: "error",
        code: "turbo_closed_without_ion",
        message: `${turboCloseStartHour.toFixed(1)}h에 이온펌프가 꺼진 상태로 터보 밸브를 닫음 — 그 사이 배기원 없음`,
      });
    }
    const windowEnd = turboCloseStartHour + SWITCH_DIAGNOSTIC_WINDOW_HOURS;
    const windowPoints = timeSeries.filter((p) => p.t >= turboCloseStartHour && p.t <= windowEnd);
    if (windowPoints.length > 1 && pressureAtTurboClose > 0) {
      const peak = windowPoints.reduce((best, p) => (p.pressure > best.pressure ? p : best));
      const last = windowPoints[windowPoints.length - 1];
      const coveredHours = last.t - turboCloseStartHour;
      if (peak.pressure >= pressureAtTurboClose * SWITCH_SPIKE_RATIO) {
        warnings.push({
          level: "warn",
          code: "switch_spike",
          message: `터보 밸브 닫은 뒤 압력이 ${pressureAtTurboClose.toExponential(2)} → ${peak.pressure.toExponential(2)} Torr(×${(peak.pressure / pressureAtTurboClose).toFixed(1)})로 튐 (${peak.t.toFixed(1)}h) — 전환이 이르거나 이온펌프 용량 부족`,
        });
      } else if (coveredHours >= 1 && last.pressure >= pressureAtTurboClose * SWITCH_STALL_RATIO && last.pressure > targetPressureTorr) {
        warnings.push({
          level: "warn",
          code: "switch_stall",
          message: `터보 밸브 닫은 뒤 ${coveredHours.toFixed(1)}h 동안 압력이 ${
            last.pressure >= pressureAtTurboClose
              ? `오히려 ${((last.pressure / pressureAtTurboClose - 1) * 100).toFixed(0)}% 상승`
              : `${((1 - last.pressure / pressureAtTurboClose) * 100).toFixed(0)}% 개선에 그침`
          } (${pressureAtTurboClose.toExponential(2)} → ${last.pressure.toExponential(2)} Torr, 정체) — 이온펌프 단독으로는 아직 가스부하를 못 따라감`,
        });
      }
    }
  }

  // ── 목표 도달 판정: 터보 밸브가 완전히 닫힌 뒤(이온펌프 단독 상태) 압력이 목표 이하로 내려가
  // 시뮬레이션 끝까지 그 아래에 머무는 첫 시점. 터보가 붙어 있을 때 잠깐 낮은 값은 도달로 보지 않음.
  let targetReachedHour = null;
  if (turboValveClosedHour != null && finalPressureTorr <= targetPressureTorr) {
    for (let i = timeSeries.length - 1; i >= 0; i -= 1) {
      const point = timeSeries[i];
      if (point.t < turboValveClosedHour || point.pressure > targetPressureTorr) {
        break;
      }
      targetReachedHour = point.t;
    }
  }
  const targetReached = targetReachedHour != null;

  return {
    timeSeries,
    stageBoundaries,
    anchors,
    turboDetachHour: turboCloseStartHour, // 차트의 "터보+러핑 분리 시점" 표시선(밸브 닫기 시작)
    turboValveClosedHour,
    ionPumpActivationHour: activationHour,
    finalPressureTorr,
    targetPressureTorr,
    targetReached,
    targetReachedHour,
    targetReachedHoursFromBakeStart: targetReached ? targetReachedHour - anchors.bakeStart : null,
    shortfallFactor: finalPressureTorr > 0 && targetPressureTorr > 0 ? finalPressureTorr / targetPressureTorr : null,
    warnings,
    finalGasLoadTorrLps: lastGasLoad,
    ionEffectiveSpeedFinalLps: lastIonEffectiveSpeed,
    totalTimeToUHVHours: endHour,
    reductionFactor,
    modelParams,
  };
}

// ---------------------------------------------------------------------------
// 불확실 상수 범위 → 결과 범위
// ---------------------------------------------------------------------------
// ⭐ "비관 세트"가 항상 결과를 나쁘게 만들지는 않습니다(예: 벽이 천천히 식으면 그만큼 베이크 열량이
// 더 쌓여 최종압은 오히려 낮아짐). 그래서 방향을 가정하지 않고, 여러 파라미터 세트로 돌린 결과의
// 최소~최대(포락선)를 범위로 씁니다.
//  - 낙관·비관 코너 세트(각 항목의 pessimistic 표시 기준) 2개
//  - (sensitivity: true) 항목 하나씩 하한/상한으로 바꾼 세트 — 어떤 상수가 결과를 좌우하는지(피팅 우선순위)
export function variableModelParameterKeys() {
  return Object.entries(VACUUM_MODEL_PARAMETERS)
    .filter(([, spec]) => spec.low !== spec.high)
    .map(([key]) => key);
}

function envelopeOf(runs) {
  const finals = runs.map((r) => r.finalPressureTorr).filter((v) => Number.isFinite(v));
  const reachedRuns = runs.filter((r) => r.targetReached);
  const reachHours = reachedRuns.map((r) => r.targetReachedHoursFromBakeStart);
  return {
    finalPressureMin: Math.min(...finals),
    finalPressureMax: Math.max(...finals),
    reachedAll: reachedRuns.length === runs.length,
    reachedAny: reachedRuns.length > 0,
    reachHoursFromBakeStartMin: reachHours.length ? Math.min(...reachHours) : null,
    reachHoursFromBakeStartMax: reachedRuns.length === runs.length && reachHours.length ? Math.max(...reachHours) : null,
    shortfallFactorMax: Math.max(...runs.map((r) => r.shortfallFactor ?? 0)),
    runCount: runs.length,
  };
}

// 시간축이 같은 결과들(같은 단계 시간·dt)의 시점별 최소/최대 압력 — 차트의 범위 띠.
function pressureBandOf(runs) {
  const base = runs[0].timeSeries;
  if (!runs.every((r) => r.timeSeries.length === base.length)) {
    return null;
  }
  return base.map((point, i) => {
    const values = runs.map((r) => r.timeSeries[i].pressure);
    return { t: point.t, min: Math.min(...values), max: Math.max(...values) };
  });
}

export function simulateVacuumProcessRange(config, { overrides = {}, sensitivity = false } = {}) {
  const runWith = (params) => simulateFullVacuumProcess({ ...config, modelParams: params });
  const nominalParams = resolveModelParameters("nominal", overrides);
  const nominal = runWith(nominalParams);
  const runs = [nominal, runWith(resolveModelParameters("optimistic", overrides)), runWith(resolveModelParameters("pessimistic", overrides))];
  const sensitivityRows = [];
  if (sensitivity) {
    variableModelParameterKeys()
      .filter((key) => !Number.isFinite(overrides[key]))
      .forEach((key) => {
        const spec = VACUUM_MODEL_PARAMETERS[key];
        const low = runWith({ ...nominalParams, [key]: spec.low });
        const high = runWith({ ...nominalParams, [key]: spec.high });
        runs.push(low, high);
        sensitivityRows.push({
          key,
          label: spec.label,
          unit: spec.unit,
          basis: spec.basis,
          values: [spec.low, spec.nominal, spec.high],
          low: { finalPressureTorr: low.finalPressureTorr, reachHours: low.targetReachedHoursFromBakeStart, targetReached: low.targetReached },
          high: { finalPressureTorr: high.finalPressureTorr, reachHours: high.targetReachedHoursFromBakeStart, targetReached: high.targetReached },
          // 최종압 영향 크기(배수) — 큰 순서가 피팅 우선순위
          finalPressureSpread:
            Math.max(low.finalPressureTorr, high.finalPressureTorr, nominal.finalPressureTorr) /
            Math.min(low.finalPressureTorr, high.finalPressureTorr, nominal.finalPressureTorr),
        });
      });
    sensitivityRows.sort((a, b) => b.finalPressureSpread - a.finalPressureSpread);
  }
  return { nominal, envelope: envelopeOf(runs), band: pressureBandOf(runs), sensitivity: sensitivityRows };
}

// ---------------------------------------------------------------------------
// 설계 비교표(스윕): 베이크 유지시간 × 이온펌프 구성 × 터보 대수
// ---------------------------------------------------------------------------
// 스윕은 조합이 많아 각 칸을 기준 + 낙관/비관 코너 3세트로만 돌립니다(단일 시뮬레이션의
// 민감도 포함 범위보다 좁을 수 있음).
function summarizeRun(result) {
  return {
    finalPressureTorr: result.finalPressureTorr,
    targetReached: result.targetReached,
    targetReachedHoursFromBakeStart: result.targetReachedHoursFromBakeStart,
    shortfallFactor: result.shortfallFactor,
    errorCount: result.warnings.filter((w) => w.level === "error").length,
    warnings: result.warnings.map((w) => ({ level: w.level, code: w.code })),
  };
}

function withHolding(baseConfig, holdingHours) {
  return { ...baseConfig, baking: { ...baseConfig.baking, holding: { ...baseConfig.baking.holding, duration: holdingHours } } };
}

const yieldToEventLoop = () => new Promise((resolve) => setTimeout(resolve, 0));

// 목표를 만족하는 최소 유지시간(h). scenarios에 든 파라미터 세트 "모두"에서 도달해야 만족으로 봅니다
// (["nominal"] = 기준값 기준, ["nominal","optimistic","pessimistic"] = 범위 전체 보수 판정).
// 유지시간이 길수록 유리하다는 단조성을 가정한 이분탐색이며, maxHours로도 미달이면 hours=null.
export async function findMinimumHoldingHours(
  baseConfig,
  { scenarios = ["nominal"], minHours = 0, maxHours = 96, resolutionHours = 2, overrides = {} } = {},
) {
  const paramSets = scenarios.map((s) => resolveModelParameters(s, overrides));
  const evaluate = (hours) => {
    const runs = paramSets.map((modelParams) => simulateFullVacuumProcess({ ...withHolding(baseConfig, hours), modelParams }));
    return { ok: runs.every((r) => r.targetReached), runs, hours };
  };
  const top = evaluate(maxHours);
  if (!top.ok) {
    return { hours: null, envelope: envelopeOf(top.runs) };
  }
  let lo = Math.floor(minHours / resolutionHours);
  let hi = Math.ceil(maxHours / resolutionHours);
  let best = top;
  const bottom = evaluate(lo * resolutionHours);
  if (bottom.ok) {
    return { hours: lo * resolutionHours, envelope: envelopeOf(bottom.runs) };
  }
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    await yieldToEventLoop();
    const r = evaluate(mid * resolutionHours);
    if (r.ok) {
      hi = mid;
      best = r;
    } else {
      lo = mid;
    }
  }
  return { hours: Math.min(hi * resolutionHours, maxHours), envelope: envelopeOf(best.runs) };
}

// options: {
//   holdingHoursList: [h...], ionOptions: [{ label, ionPumpSpeedLpsTotal }], turboCounts: [n...],
//   findMinimumHolding (기본 true), maxHoldingHours (기본 96), resolutionHours (기본 2), overrides, onProgress(done, total)
// }
// 반환 rows: 이온펌프 구성 × 터보 대수마다
//   { ionLabel, turboCount, cells: [{ holdingHours, nominal, envelope }], minHolding: { nominal, conservative } }
//   minHolding.nominal = 기준값으로 목표를 맞추는 최소 유지시간, conservative = 범위 3세트 모두 맞추는 최소 유지시간
export async function sweepVacuumDesign(baseConfig, options) {
  const {
    holdingHoursList,
    ionOptions,
    turboCounts,
    findMinimumHolding = true,
    maxHoldingHours = 96,
    resolutionHours = 2,
    overrides = {},
    onProgress,
  } = options;
  const scenarios = ["nominal", "optimistic", "pessimistic"];
  const paramSets = scenarios.map((s) => resolveModelParameters(s, overrides));
  const combos = [];
  ionOptions.forEach((ion) => turboCounts.forEach((turboCount) => combos.push({ ion, turboCount })));
  const total = combos.length * (holdingHoursList.length + (findMinimumHolding ? 1 : 0));
  let done = 0;
  const rows = [];
  for (const { ion, turboCount } of combos) {
    const comboConfig = { ...baseConfig, ionPumpSpeedLpsTotal: ion.ionPumpSpeedLpsTotal, turboCount };
    const cells = [];
    for (const holdingHours of holdingHoursList) {
      const runs = paramSets.map((modelParams) => simulateFullVacuumProcess({ ...withHolding(comboConfig, holdingHours), modelParams }));
      cells.push({ holdingHours, nominal: summarizeRun(runs[0]), envelope: envelopeOf(runs) });
      done += 1;
      onProgress?.(done, total);
      await yieldToEventLoop();
    }
    const minHolding = {};
    if (findMinimumHolding) {
      const common = { maxHours: maxHoldingHours, resolutionHours, overrides };
      minHolding.nominal = await findMinimumHoldingHours(comboConfig, { ...common, scenarios: ["nominal"] });
      minHolding.conservative = await findMinimumHoldingHours(comboConfig, { ...common, scenarios });
      done += 1;
      onProgress?.(done, total);
    }
    rows.push({ ionLabel: ion.label, ionPumpSpeedLpsTotal: ion.ionPumpSpeedLpsTotal, turboCount, cells, minHolding });
  }
  return { rows, holdingHoursList, targetPressureTorr: baseConfig.targetPressureTorr, maxHoldingHours, resolutionHours };
}

// ---------------------------------------------------------------------------
// 목표압력별 필요 이온펌프 용량 역산
// ---------------------------------------------------------------------------
// 터보 밸브가 닫힌 뒤(이온펌프 단독)의 최종 상태에서
//   Q_final = Q_기타 + a·S,  Q_final = P·S·f(P)·c   (a = 이온펌프 자체 부하 / 정격)
//   → 목표압력 P*에서 필요한 정격 S = Q_기타 / (P*·f(P*)·c − a)
// 터보가 끝까지 안 닫힌 조건이면 역산 근거가 없으므로 NaN.
export function estimateRequiredIonPumpSpeed(configWithoutIonSpeed, referenceSpeedLps, targetPressureTorr) {
  const modelParams = configWithoutIonSpeed.modelParams ?? NOMINAL_MODEL_PARAMETERS;
  const probe = simulateFullVacuumProcess({ ...configWithoutIonSpeed, ionPumpSpeedLpsTotal: referenceSpeedLps, targetPressureTorr });
  if (probe.turboValveClosedHour == null || probe.ionPumpActivationHour == null) {
    return { requiredSpeedLps: NaN, qFinalEffective: probe.finalGasLoadTorrLps, probeFinalPressureTorr: probe.finalPressureTorr };
  }
  const finalHour = probe.timeSeries[probe.timeSeries.length - 1]?.t ?? 0;
  const hoursSinceActivation = finalHour - probe.ionPumpActivationHour;
  const ionStartupPerLps =
    referenceSpeedLps > 0
      ? ionPumpStartupLoad(
          referenceSpeedLps,
          hoursSinceActivation,
          configWithoutIonSpeed.ionHeatingDurationHours ?? DEFAULT_ION_PUMP_HEATING_DURATION_HOURS,
          modelParams,
        ) / referenceSpeedLps
      : 0;
  const qFinalEffective = probe.finalGasLoadTorrLps;
  const qOther = Math.max(0, qFinalEffective - ionStartupPerLps * referenceSpeedLps);
  const conditioning = ionPumpConditioningFactor(hoursSinceActivation, modelParams);
  const perLpsCapacity = targetPressureTorr * ionPumpPressureSpeedFactor(targetPressureTorr) * conditioning - ionStartupPerLps;
  const requiredSpeedLps = targetPressureTorr > 0 && perLpsCapacity > 0 ? qOther / perLpsCapacity : Infinity;
  return { requiredSpeedLps, qFinalEffective, probeFinalPressureTorr: probe.finalPressureTorr };
}

// 필요 용량을 만족하는 "동일 용량 N대" 조합 중, 남는 여유(낭비)가 가장 적은 조합을 고릅니다.
// (여러 용량을 섞는 것보다 같은 모델로 통일하는 편이 실무에서 부품 관리가 쉬움)
export function pickUniformIonPumpCombo(requiredSpeedLps, maxCount = 8) {
  if (!(requiredSpeedLps > 0)) {
    return { speedLps: ION_PUMPS[0].speedLps, count: 1, totalSpeedLps: ION_PUMPS[0].speedLps };
  }

  let best = null;
  ION_PUMPS.forEach((pump) => {
    const count = Math.min(maxCount, Math.max(1, Math.ceil(requiredSpeedLps / pump.speedLps)));
    const totalSpeedLps = count * pump.speedLps;
    if (totalSpeedLps < requiredSpeedLps) {
      return; // maxCount 제한으로도 못 채우는 조합은 후보에서 제외
    }
    const waste = totalSpeedLps - requiredSpeedLps;
    if (!best || waste < best.waste) {
      best = { speedLps: pump.speedLps, count, totalSpeedLps, waste };
    }
  });

  // 어떤 조합도 maxCount 안에서 못 채우면(용량이 매우 클 때), 가장 큰 모델로 최대한 채움
  if (!best) {
    const largest = [...ION_PUMPS].sort((a, b) => b.speedLps - a.speedLps)[0];
    const count = maxCount;
    best = { speedLps: largest.speedLps, count, totalSpeedLps: largest.speedLps * count, waste: 0 };
  }

  return best;
}

// 구간 길이 위에 N대를 "중앙 배치"(효과범위 개념)로 균등 분산한 위치 목록 생성
export function distributeIonPumpPositions(scopeLengthM, count) {
  // chamberOnly 모드(scopeLengthM=0)에서도 펌프 위치를 구분해서 배치
  if (count <= 1) {
    return [{ distanceFromStartM: 0 }];
  }

  if (scopeLengthM > 0) {
    // 빔라인 모드: 구간 내 균등 분산
    const spacing = scopeLengthM / count;
    return Array.from({ length: count }, (_, index) => ({
      distanceFromStartM: Number((spacing * (index + 0.5)).toFixed(2)),
    }));
  }

  // chamberOnly 모드: 가상의 1m 구간에 균등 배치 (UI 표시용)
  const virtualSpacing = 1 / count;
  return Array.from({ length: count }, (_, index) => ({
    distanceFromStartM: Number((virtualSpacing * (index + 0.5)).toFixed(2)),
  }));
}

// ---------------------------------------------------------------------------
// NEG 펌프 선택 시 이온펌프 조합에 병렬 추가
// ---------------------------------------------------------------------------

export function combineIonAndNegSpeed(ionSpeedLps, includeNeg, gasKey = "H2") {
  if (!includeNeg) {
    return ionSpeedLps;
  }
  const negFactor = NEG_PUMP.speciesFactor[gasKey] ?? 0;
  return ionSpeedLps + NEG_PUMP.speedLpsH2 * negFactor;
}

export function ionPumpEffectiveSpeciesSpeed(speedLps, gasKey = "N2") {
  return speedLps * (ION_PUMP_SPECIES_FACTOR[gasKey] ?? 1);
}

// ---------------------------------------------------------------------------
// 메쉬 기반 기하 분석 - 표면적/부피 계산 + 닫힘구조(watertight) 판정
// STEP 모델은 통상 mm 단위이므로 positions도 mm 기준입니다.
// ---------------------------------------------------------------------------

function triangleAreaMm2(ax, ay, az, bx, by, bz, cx, cy, cz) {
  const ux = bx - ax;
  const uy = by - ay;
  const uz = bz - az;
  const vx = cx - ax;
  const vy = cy - ay;
  const vz = cz - az;
  const nx = uy * vz - uz * vy;
  const ny = uz * vx - ux * vz;
  const nz = ux * vy - uy * vx;
  return 0.5 * Math.sqrt(nx * nx + ny * ny + nz * nz);
}

function signedTetraVolumeMm3(ax, ay, az, bx, by, bz, cx, cy, cz) {
  return (ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx)) / 6;
}

// CAD 테셀레이션은 면(face)마다 정점을 독립적으로 생성하는 경우가 많아, 기하학적으로 같은
// 위치라도 인접한 면끼리 정점 인덱스를 공유하지 않습니다. 따라서 엣지 판정은 정점 인덱스가
// 아니라 좌표(마이크로미터 단위로 반올림해 부동소수점 오차 흡수) 기준으로 해야 합니다.
function quantizedPositionKey(positions, vertexIndex) {
  const x = positions[vertexIndex * 3];
  const y = positions[vertexIndex * 3 + 1];
  const z = positions[vertexIndex * 3 + 2];
  return `${Math.round(x * 1000)}_${Math.round(y * 1000)}_${Math.round(z * 1000)}`;
}

// ⭐ 내부(진공 노출면) vs 외부(대기면) 자동 판정 — 레이캐스팅 기반
// ⭐ 이전 방식(부품 자기 중심점과 법선 방향의 내적 비교)은 십자형 밸브 바디처럼 여러 방향으로
// 가지가 뻗은 비볼록(non-convex) 형상에서 크게 틀렸습니다. 한 부품 안에도 진공면과 대기면이
// 섞여 있는데 "부품 전체의 평균 중심"이라는 단일 기준점으로는 구분할 수 없기 때문입니다.
// 대신 각 삼각형에서 법선 방향으로 살짝 띄운 점이 조립체 전체 표면과 몇 번 교차하는 레이를
// 만나는지(홀수=막힌 안쪽 공간=진공, 짝수=뚫린 바깥=대기) 직접 세는 표준적인
// point-in-polyhedron 레이캐스팅 판정을 씁니다. 기준점이 필요 없어 형상이 아무리 복잡해도
// (여러 갈래로 뻗은 밸브, 십자형 바디 등) 정확하게 안/바깥을 구분합니다.
// ⭐ 벨로우즈(주름관)처럼 부품의 대칭축과 레이 방향이 거의 나란하면, 주름 벽들을 접선
// 방향으로 스치듯 지나가며 교차 횟수 계산이 수치적으로 어긋나기 쉽습니다(실제 STEP 파일로
// 확인됨 — 격리 테스트에서 닫힌 벨로우즈 부품 내부가 0%로 나옴).
// ⭐ 반대로, 조립체에 부품이 빽빽할 때(볼트·브라켓 등) 레이가 하필 무관한 다른 부품을
// 관통(진입+이탈, +2)하는 우연이 생기면 "밀폐됨"으로 잘못 오판될 수 있습니다(실제 STEP
// 파일로 확인됨 — 명백히 대기 노출면인 외부 케이싱이 내부로 오판). 진짜 밀폐된 공간이라면
// "어느 방향으로 봐도" 막혀 있어야 하지만, 우연한 오탐은 특정 방향에서만 발생하는 경향이
// 있으므로, 레이 방향을 늘리고(6개) 강한 다수결(5/6 이상)을 요구해 우연한 오탐을 걸러냅니다.
const OCCUPANCY_CELL_SIZE_MM = 8; // 복셀 한 칸 크기 — 최소 CF 포트(38.5mm)를 4칸 이상으로 해상
const OCCUPANCY_PADDING_MM = 40; // 조립체 바깥에 두는 여백(대기 확정 씨앗 확보용)

function rayTriangleIntersectT(ox, oy, oz, dx, dy, dz, ax, ay, az, bx, by, bz, cx, cy, cz) {
  const e1x = bx - ax;
  const e1y = by - ay;
  const e1z = bz - az;
  const e2x = cx - ax;
  const e2y = cy - ay;
  const e2z = cz - az;
  const px = dy * e2z - dz * e2y;
  const py = dz * e2x - dx * e2z;
  const pz = dx * e2y - dy * e2x;
  const det = e1x * px + e1y * py + e1z * pz;
  if (Math.abs(det) < 1e-12) {
    return null;
  }
  const invDet = 1 / det;
  const tx = ox - ax;
  const ty = oy - ay;
  const tz = oz - az;
  const u = (tx * px + ty * py + tz * pz) * invDet;
  if (u < 0 || u > 1) {
    return null;
  }
  const qx = ty * e1z - tz * e1y;
  const qy = tz * e1x - tx * e1z;
  const qz = tx * e1y - ty * e1x;
  const v = (dx * qx + dy * qy + dz * qz) * invDet;
  if (v < 0 || u + v > 1) {
    return null;
  }
  return (e2x * qx + e2y * qy + e2z * qz) * invDet;
}

// ⭐ STEP 파일은 실제로 이어지는 배관/챔버가 파일 경계에서 그냥 잘려 열린 채로 올라오는
// 경우가 많습니다(예: 빔라인이 계속되는 지점, 모델링 범위 밖). 이런 "끝부분"이 열려있으면
// 레이캐스팅이 안쪽 공간을 찾지 못해 전부 바깥(대기면)으로 오판합니다. 사용자가 매번 수동
// 지정하지 않아도 되도록, 조립체 전체 기준으로 진짜 열려있는 경계(다른 부품과도 안 맞닿는
// 엣지)를 자동으로 찾아 평면으로 막아(캡) 줍니다. 이 캡은 실제 챔버 벽이 아니라 위상 판정
// 전용 가상 면이라, 진공 표면적 계산에는 포함하지 않고 레이캐스팅 판정에만 사용합니다.
export function buildAutoClosureCapTriangles(parts) {
  const edgeMap = new Map(); // key -> { count, ax,ay,az, bx,by,bz }

  parts.forEach((part) => {
    const { positions, index } = part;
    for (let i = 0; i < index.length; i += 3) {
      const ia = index[i];
      const ib = index[i + 1];
      const ic = index[i + 2];
      const ka = quantizedPositionKey(positions, ia);
      const kb = quantizedPositionKey(positions, ib);
      const kc = quantizedPositionKey(positions, ic);
      const verts = { [ka]: [positions[ia * 3], positions[ia * 3 + 1], positions[ia * 3 + 2]],
        [kb]: [positions[ib * 3], positions[ib * 3 + 1], positions[ib * 3 + 2]],
        [kc]: [positions[ic * 3], positions[ic * 3 + 1], positions[ic * 3 + 2]] };
      [[ka, kb], [kb, kc], [kc, ka]].forEach(([p, q]) => {
        const key = p < q ? `${p}|${q}` : `${q}|${p}`;
        const existing = edgeMap.get(key);
        if (existing) {
          existing.count += 1;
        } else {
          edgeMap.set(key, { count: 1, aKey: p, bKey: q, aPos: verts[p], bPos: verts[q] });
        }
      });
    }
  });

  // 진짜 열린 경계 엣지(전체 조립체 기준으로도 단 1번만 등장)만 골라냅니다.
  const boundaryEdges = [];
  edgeMap.forEach((edge) => {
    if (edge.count === 1) {
      boundaryEdges.push(edge);
    }
  });

  // ⭐ 실제 STEP 테셀레이션은 인접 면끼리 정점이 정확히 안 겹치거나(미세 오차), 여러 구멍이
  // 한 정점에서 만나는 등 "완벽한 단순 폐곡선"이 아닌 경우가 흔합니다. 정확히 2개씩만
  // 연결된 루프만 따라가는 방식은 이런 지저분한 경계에서 쉽게 포기해버려 실제로는 거의
  // 캡을 못 씌우는 문제가 있었습니다. 대신 Union-Find로 "서로 연결된 경계 엣지 뭉치"만
  // 찾아(정확한 순서/루프 형태 요구하지 않음), 뭉치 전체를 그 뭉치의 중심점 기준 부채꼴로
  // 막습니다 — 형태가 완벽한 원이 아니어도 위상을 닫는 목적은 충분히 달성합니다.
  const parent = new Map();
  function find(key) {
    if (!parent.has(key)) {
      parent.set(key, key);
    }
    let root = key;
    while (parent.get(root) !== root) {
      root = parent.get(root);
    }
    let cur = key;
    while (parent.get(cur) !== root) {
      const next = parent.get(cur);
      parent.set(cur, root);
      cur = next;
    }
    return root;
  }
  function union(a, b) {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) {
      parent.set(ra, rb);
    }
  }
  boundaryEdges.forEach((edge) => union(edge.aKey, edge.bKey));

  const clusters = new Map(); // rootKey -> { edges: [], posByVertex: Map }
  boundaryEdges.forEach((edge) => {
    const root = find(edge.aKey);
    if (!clusters.has(root)) {
      clusters.set(root, { edges: [], posByVertex: new Map() });
    }
    const cluster = clusters.get(root);
    cluster.edges.push(edge);
    cluster.posByVertex.set(edge.aKey, edge.aPos);
    cluster.posByVertex.set(edge.bKey, edge.bPos);
  });

  // ⭐ 안전장치: Union-Find는 정점 하나만 우연히 겹쳐도(수치 오차, 서로 다른 구멍이 아주
  // 가까이 있는 경우 등) 무관한 여러 구멍을 하나의 거대한 뭉치로 잘못 합칠 수 있습니다.
  // 그러면 조립체 전체에 걸친 비정상적인 평면 캡이 생겨, 캡을 안 씌운 것보다 오히려 판정을
  // 더 망가뜨립니다("전에는 안쪽만 인식했는데 지금은 전부 바깥으로 나온다"). 조립체 전체
  // 바운딩박스 대비 지나치게 큰 뭉치는 오합병으로 보고 캡을 씌우지 않고 건너뜁니다(그 부분은
  // 기존처럼 수동 "닫힘으로 표시"로 보완).
  let assemblyMinX = Infinity;
  let assemblyMaxX = -Infinity;
  let assemblyMinY = Infinity;
  let assemblyMaxY = -Infinity;
  let assemblyMinZ = Infinity;
  let assemblyMaxZ = -Infinity;
  edgeMap.forEach((edge) => {
    [edge.aPos, edge.bPos].forEach(([x, y, z]) => {
      if (x < assemblyMinX) assemblyMinX = x;
      if (x > assemblyMaxX) assemblyMaxX = x;
      if (y < assemblyMinY) assemblyMinY = y;
      if (y > assemblyMaxY) assemblyMaxY = y;
      if (z < assemblyMinZ) assemblyMinZ = z;
      if (z > assemblyMaxZ) assemblyMaxZ = z;
    });
  });
  const assemblyDiagonal = Math.hypot(
    assemblyMaxX - assemblyMinX,
    assemblyMaxY - assemblyMinY,
    assemblyMaxZ - assemblyMinZ,
  ) || 1;
  const MAX_CLUSTER_DIAGONAL_FRACTION = 0.25;

  if (globalThis.__VACUUM_CAP_DEBUG__) {
    console.log(`[cap-debug] boundaryEdges=${boundaryEdges.length} clusters=${clusters.size} assemblyDiagonal=${assemblyDiagonal.toFixed(1)}mm`);
    const sizes = Array.from(clusters.values()).map((c) => c.edges.length).sort((a, b) => b - a);
    console.log(`[cap-debug] cluster edge-count sizes (top 20): ${sizes.slice(0, 20).join(",")}`);
  }

  // 각 뭉치를 중심점 기준 부채꼴로 삼각분할해 평면(에 가까운) 캡을 만듭니다.
  const capTris = [];
  clusters.forEach((cluster) => {
    if (cluster.edges.length < 3) {
      return; // 너무 작은 파편(엣지 1~2개)은 캡 의미가 없으므로 건너뜀
    }
    const pts = Array.from(cluster.posByVertex.values());
    const n = pts.length;
    let cx = 0;
    let cy = 0;
    let cz = 0;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    pts.forEach(([x, y, z]) => {
      cx += x;
      cy += y;
      cz += z;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    });
    cx /= n;
    cy /= n;
    cz /= n;
    const clusterDiagonal = Math.hypot(maxX - minX, maxY - minY, maxZ - minZ);
    if (clusterDiagonal > assemblyDiagonal * MAX_CLUSTER_DIAGONAL_FRACTION) {
      return; // 오합병 의심 — 이 뭉치는 캡을 씌우지 않고 건너뜀
    }
    cluster.edges.forEach((edge) => {
      const [ax, ay, az] = edge.aPos;
      const [bx, by, bz] = edge.bPos;
      capTris.push({ ax, ay, az, bx, by, bz, cx, cy, cz });
    });
  });

  return capTris;
}

// 조립체 전체 삼각형을 하나로 합쳐 축별(x/y/z) 스캔라인으로 복셀 격자를 채웁니다.
// ⭐ "재질 내부냐 아니냐"는 진공 공동을 찾는 문제와 달리 벽 두께 관련 짝수/홀수 함정이
// 없습니다 — 서로 겹치지 않는(정상 CAD 조립체) 여러 닫힌 솔리드를 한 삼각형 묶음으로 봐도,
// 표준 홀수=내부 패리티 규칙이 재질의 합집합에 그대로 성립합니다(레이가 서로 다른 두
// 부품을 지나가도 disjoint하므로 한 점이 동시에 두 부품 내부일 수 없기 때문). 이 방식은
// 예전의 "무관한 부품을 우연히 관통해 밀폐로 오판"하는 문제 자체가 생기지 않습니다 —
// 재질 여부만 구하고, "진공 공동인지"는 아래 floodFillExterior의 공간 연결성으로 따로
// 판정하기 때문입니다.
const AXIS_PERMS = [
  { u: 0, v: 1, w: 2 }, // z축 스캔
  { u: 1, v: 2, w: 0 }, // x축 스캔
  { u: 2, v: 0, w: 1 }, // y축 스캔
];

function coordOf(p, axis) {
  return axis === 0 ? p.x : axis === 1 ? p.y : p.z;
}

function scanFillAxis(tris, grid, perm) {
  const { dims, mins, cellSizeMm, solid } = grid;
  const { u, v, w } = perm;
  const nu = dims[u];
  const nv = dims[v];
  const nw = dims[w];
  const minU = mins[u];
  const minV = mins[v];
  const minW = mins[w];

  const buckets = new Array(nu * nv);
  for (let i = 0; i < buckets.length; i += 1) buckets[i] = [];
  const clamp = (n, max) => Math.min(max - 1, Math.max(0, n));
  tris.forEach((t, triIdx) => {
    const us = [coordOf(t.a, u), coordOf(t.b, u), coordOf(t.c, u)];
    const vs = [coordOf(t.a, v), coordOf(t.b, v), coordOf(t.c, v)];
    const u0 = clamp(Math.floor((Math.min(...us) - minU) / cellSizeMm), nu);
    const u1 = clamp(Math.floor((Math.max(...us) - minU) / cellSizeMm), nu);
    const v0 = clamp(Math.floor((Math.min(...vs) - minV) / cellSizeMm), nv);
    const v1 = clamp(Math.floor((Math.max(...vs) - minV) / cellSizeMm), nv);
    for (let cu = u0; cu <= u1; cu += 1) {
      for (let cv = v0; cv <= v1; cv += 1) {
        buckets[cu * nv + cv].push(triIdx);
      }
    }
  });

  const dir = [0, 0, 0];
  dir[w] = 1;
  const wBase = minW - cellSizeMm;

  for (let cu = 0; cu < nu; cu += 1) {
    const uPos = minU + (cu + 0.5) * cellSizeMm;
    for (let cv = 0; cv < nv; cv += 1) {
      const bucket = buckets[cu * nv + cv];
      if (bucket.length === 0) continue;
      const vPos = minV + (cv + 0.5) * cellSizeMm;
      const origin = [0, 0, 0];
      origin[u] = uPos;
      origin[v] = vPos;
      origin[w] = wBase;
      const crossings = [];
      bucket.forEach((triIdx) => {
        const t = tris[triIdx];
        const tParam = rayTriangleIntersectT(
          origin[0], origin[1], origin[2], dir[0], dir[1], dir[2],
          t.a.x, t.a.y, t.a.z, t.b.x, t.b.y, t.b.z, t.c.x, t.c.y, t.c.z,
        );
        if (tParam !== null && tParam > 0) crossings.push(wBase + tParam);
      });
      if (crossings.length === 0) continue;
      crossings.sort((a, b) => a - b);
      let ci = 0;
      let inside = false;
      const gridIndex = [0, 0, 0];
      gridIndex[u] = cu;
      gridIndex[v] = cv;
      for (let cw = 0; cw < nw; cw += 1) {
        const wCenter = minW + (cw + 0.5) * cellSizeMm;
        while (ci < crossings.length && crossings[ci] < wCenter) {
          inside = !inside;
          ci += 1;
        }
        if (inside) {
          gridIndex[w] = cw;
          solid[(gridIndex[0] * dims[1] + gridIndex[1]) * dims[2] + gridIndex[2]] = 1;
        }
      }
    }
  }
}

// ⭐ 빔라인을 중간에서 잘라낸 STEP 파일은 보어(내부 통로)가 파일 경계에서 실제로 뚫려있는
// 채로 끝납니다 — 각 부품 자체는 위상학적으로 멀쩡히 닫혀 있어도(구멍 둘레에 벽이 다 있음),
// 그 구멍을 막는 다음 부품이 없을 뿐이라 naked edge로는 절대 잡히지 않습니다(실측 확인:
// 이 조립체는 전체 360K 삼각형에 열린 경계가 0개인데도 밀폐율이 0%). 조립체의 가장 긴
// 축(빔라인 진행 방향으로 간주)의 양쪽 끝에 실제 단면보다 넉넉히 큰 가상 평면을 씌워
// "여기서부터는 막혀 있다고 가정"하는 위상 판정 전용 캡입니다(실제 표면적 계산에는
// 포함하지 않음). 사용자가 명시적으로 켰을 때만 적용합니다.
function buildVirtualEndCapTriangles(tris, marginMm) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
  tris.forEach((t) => {
    [t.a, t.b, t.c].forEach((p) => {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
      if (p.z < minZ) minZ = p.z;
      if (p.z > maxZ) maxZ = p.z;
    });
  });
  const mins = [minX, minY, minZ];
  const maxs = [maxX, maxY, maxZ];
  const extents = [maxX - minX, maxY - minY, maxZ - minZ];
  let axis = 0;
  if (extents[1] > extents[axis]) axis = 1;
  if (extents[2] > extents[axis]) axis = 2;
  const other1 = (axis + 1) % 3;
  const other2 = (axis + 2) % 3;
  const crossMargin = 50; // 단면 바깥으로 넉넉히 확장(빔라인 단면 형상과 무관하게 확실히 덮도록)
  const o1Min = mins[other1] - crossMargin;
  const o1Max = maxs[other1] + crossMargin;
  const o2Min = mins[other2] - crossMargin;
  const o2Max = maxs[other2] + crossMargin;

  const makePoint = (axisVal, o1Val, o2Val) => {
    const p = [0, 0, 0];
    p[axis] = axisVal;
    p[other1] = o1Val;
    p[other2] = o2Val;
    return { x: p[0], y: p[1], z: p[2] };
  };

  // ⭐ 한 장짜리 평면(무한히 얇은 사각형)만 추가하면 재질 패리티 계산에서 짝을 못 찾는
  // 삼각형이 되어(실측 확인: solid가 86.7%까지 폭증) 앞서 겪은 열린 경계 오염과 똑같은
  // 문제가 재발합니다. 대신 얇은 두께(slabThicknessMm)를 가진 완전히 닫힌 상자(6면)로
  // 만들어, 다른 부품들과 마찬가지로 "서로 안 겹치는 닫힌 솔리드" 전제를 지킵니다.
  const slabThicknessMm = 10;
  const caps = [];
  [
    { near: mins[axis] - marginMm, far: mins[axis] - marginMm - slabThicknessMm },
    { near: maxs[axis] + marginMm, far: maxs[axis] + marginMm + slabThicknessMm },
  ].forEach(({ near, far }) => {
    const n00 = makePoint(near, o1Min, o2Min);
    const n10 = makePoint(near, o1Max, o2Min);
    const n11 = makePoint(near, o1Max, o2Max);
    const n01 = makePoint(near, o1Min, o2Max);
    const f00 = makePoint(far, o1Min, o2Min);
    const f10 = makePoint(far, o1Max, o2Min);
    const f11 = makePoint(far, o1Max, o2Max);
    const f01 = makePoint(far, o1Min, o2Max);
    // near면, far면
    caps.push({ a: n00, b: n10, c: n11 }, { a: n00, b: n11, c: n01 });
    caps.push({ a: f00, b: f11, c: f10 }, { a: f00, b: f01, c: f11 });
    // 옆면 4장(테두리를 둘러 완전히 닫음)
    caps.push({ a: n00, b: f00, c: f10 }, { a: n00, b: f10, c: n10 });
    caps.push({ a: n10, b: f10, c: f11 }, { a: n10, b: f11, c: n11 });
    caps.push({ a: n11, b: f11, c: f01 }, { a: n11, b: f01, c: n01 });
    caps.push({ a: n01, b: f01, c: f00 }, { a: n01, b: f00, c: n00 });
  });
  return caps;
}

function collectBaseTris(parts) {
  const tris = [];
  // ⭐ 일부 부품(예: CF 플랜지)은 STEP 원본 자체가 열린 경계(naked edge)를 가진 비매니폴드
  // 셸입니다. 열린 경계가 있는 채로 스캔라인 패리티를 돌리면 그 부품을 지나는 열의 마지막
  // 교차 이후 "재질 내부" 상태가 짝을 못 찾고 계속 켜진 채로 격자 끝까지 이어져, 조립체
  // 전체가 재질로 뒤덮이는 심각한 오염이 생깁니다(실측: 내부 판정이 0.2~0.3%까지 붕괴).
  // 자동 캡으로 열린 경계를 먼저 메꿔 각 부품이 스캔라인 상에서 짝이 맞는 닫힌 경계를
  // 갖도록 합니다.
  buildAutoClosureCapTriangles(parts).forEach((t) => {
    tris.push({ a: { x: t.ax, y: t.ay, z: t.az }, b: { x: t.bx, y: t.by, z: t.bz }, c: { x: t.cx, y: t.cy, z: t.cz } });
  });
  parts.forEach((part) => {
    const { positions, index } = part;
    for (let i = 0; i < index.length; i += 3) {
      const ia = index[i];
      const ib = index[i + 1];
      const ic = index[i + 2];
      tris.push({
        a: { x: positions[ia * 3], y: positions[ia * 3 + 1], z: positions[ia * 3 + 2] },
        b: { x: positions[ib * 3], y: positions[ib * 3 + 1], z: positions[ib * 3 + 2] },
        c: { x: positions[ic * 3], y: positions[ic * 3 + 1], z: positions[ic * 3 + 2] },
      });
    }
  });
  return tris;
}

// 삼각형 목록 하나를 실제 복셀 격자로 굽습니다(경계 패딩 → 격자 크기 산정 → 스캔라인 채움 →
// 팽창). buildOccupancyGrid가 2-패스(양 끝 캡 → 남은 열린 포트 탐지 → 포트 캡 → 재굽기)로
// 동작하기 위해 별도 함수로 분리했습니다.
function voxelizeTris(tris, cellSizeMm, paddingMm, dilateIterations) {
  if (tris.length === 0) {
    return null;
  }
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
  tris.forEach((t) => {
    [t.a, t.b, t.c].forEach((p) => {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
      if (p.z < minZ) minZ = p.z;
      if (p.z > maxZ) maxZ = p.z;
    });
  });
  minX -= paddingMm; minY -= paddingMm; minZ -= paddingMm;
  maxX += paddingMm; maxY += paddingMm; maxZ += paddingMm;

  const nx = Math.max(6, Math.ceil((maxX - minX) / cellSizeMm));
  const ny = Math.max(6, Math.ceil((maxY - minY) / cellSizeMm));
  const nz = Math.max(6, Math.ceil((maxZ - minZ) / cellSizeMm));
  const grid = {
    dims: [nx, ny, nz],
    mins: [minX, minY, minZ],
    cellSizeMm,
    solid: new Uint8Array(nx * ny * nz),
  };

  AXIS_PERMS.forEach((perm) => scanFillAxis(tris, grid, perm));
  for (let i = 0; i < dilateIterations; i += 1) {
    dilateSolidOnce(grid);
  }
  return grid;
}

// 축정렬 경계상자(min~max) 전체를 감싸는 완전히 닫힌 상자 하나를 삼각형으로 만듭니다.
// 방향을 정할 수 없을 때(법선이 사방으로 상쇄된 경우 등) 안전하게 통째로 막는 용도입니다.
function boxTrianglesFromBounds(minX, minY, minZ, maxX, maxY, maxZ) {
  const v = [
    { x: minX, y: minY, z: minZ }, { x: maxX, y: minY, z: minZ },
    { x: maxX, y: maxY, z: minZ }, { x: minX, y: maxY, z: minZ },
    { x: minX, y: minY, z: maxZ }, { x: maxX, y: minY, z: maxZ },
    { x: maxX, y: maxY, z: maxZ }, { x: minX, y: maxY, z: maxZ },
  ];
  const faces = [
    [0, 2, 1], [0, 3, 2],
    [4, 5, 6], [4, 6, 7],
    [0, 1, 5], [0, 5, 4],
    [1, 2, 6], [1, 6, 5],
    [2, 3, 7], [2, 7, 6],
    [3, 0, 4], [3, 4, 7],
  ];
  return faces.map(([a, b, c]) => ({ a: v[a], b: v[b], c: v[c] }));
}

// 임의의 법선 방향에 수직인 정규직교 축 두 개를 만듭니다(포트 캡을 그 포트의 진행
// 방향에 맞춰 세우기 위함 — 조립체 전체의 긴 축과 무관하게 옆으로 뻗은 포트에도 씁니다).
function orthonormalPerpendicular(nx, ny, nz) {
  const len = Math.hypot(nx, ny, nz) || 1;
  const n = [nx / len, ny / len, nz / len];
  const ref = Math.abs(n[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
  let u = [ref[1] * n[2] - ref[2] * n[1], ref[2] * n[0] - ref[0] * n[2], ref[0] * n[1] - ref[1] * n[0]];
  const ulen = Math.hypot(u[0], u[1], u[2]) || 1;
  u = u.map((v) => v / ulen);
  const v = [n[1] * u[2] - n[2] * u[1], n[2] * u[0] - n[0] * u[2], n[0] * u[1] - n[1] * u[0]];
  return { n, u, v };
}

// 중심점(cx,cy,cz)을 지나 법선(nx,ny,nz) 방향을 향한, 한 변이 sizeMm인 정사각형 단면의
// 얇은 닫힌 상자(캡)를 만듭니다. buildVirtualEndCapTriangles와 같은 이유로 두께가 있는
// 완전히 닫힌 솔리드여야 재질 패리티가 깨지지 않습니다.
function buildOrientedCapBoxTriangles(cx, cy, cz, nx, ny, nz, sizeMm, thicknessMm) {
  const { n, u, v } = orthonormalPerpendicular(nx, ny, nz);
  const half = sizeMm / 2;
  const nearOff = thicknessMm / 2;
  const farOff = -thicknessMm / 2;
  const pt = (axisOff, uOff, vOff) => ({
    x: cx + n[0] * axisOff + u[0] * uOff + v[0] * vOff,
    y: cy + n[1] * axisOff + u[1] * uOff + v[1] * vOff,
    z: cz + n[2] * axisOff + u[2] * uOff + v[2] * vOff,
  });
  const n00 = pt(nearOff, -half, -half), n10 = pt(nearOff, half, -half);
  const n11 = pt(nearOff, half, half), n01 = pt(nearOff, -half, half);
  const f00 = pt(farOff, -half, -half), f10 = pt(farOff, half, -half);
  const f11 = pt(farOff, half, half), f01 = pt(farOff, -half, half);
  return [
    { a: n00, b: n10, c: n11 }, { a: n00, b: n11, c: n01 },
    { a: f00, b: f11, c: f10 }, { a: f00, b: f01, c: f11 },
    { a: n00, b: f00, c: f10 }, { a: n00, b: f10, c: n10 },
    { a: n10, b: f10, c: f11 }, { a: n10, b: f11, c: n11 },
    { a: n11, b: f11, c: f01 }, { a: n11, b: f01, c: n01 },
    { a: n01, b: f01, c: f00 }, { a: n01, b: f00, c: n00 },
  ];
}

// 이미 만든 격자+flood-fill 결과에서, 아직 안 막힌 열린 포트를 부품별로 찾아 캡 삼각형을
// 만듭니다. 조립체의 가장 긴 축 양 끝(marginFromEndMm 이내)은 이미 buildVirtualEndCapTriangles가
// 처리했으므로 제외합니다. 부품마다 "새는" 삼각형들의 평균 법선 + 로컬 바운딩박스를 구해
// 그 위치·방향에 맞는 캡을 하나씩 세웁니다(옆으로 뻗은 CF 플랜지 포트 등, 실제 장비가
// 빠져서 열려 있는 자리를 겨냥).
function buildOpenPortCapTriangles(parts, grid, visited, axis, axisMin, axisMax, marginFromEndMm, minLeakAreaMm2, debugSink = null, forceNames = null) {
  const [nyDim, nzDim] = [grid.dims[1], grid.dims[2]];
  const [minX, minY, minZ] = grid.mins;
  const caps = [];

  parts.forEach((part) => {
    const { positions, index } = part;
    let sumNx = 0, sumNy = 0, sumNz = 0, areaMm2 = 0;
    let bMinX = Infinity, bMaxX = -Infinity, bMinY = Infinity, bMaxY = -Infinity, bMinZ = Infinity, bMaxZ = -Infinity;

    for (let i = 0; i < index.length; i += 3) {
      const ia = index[i], ib = index[i + 1], ic = index[i + 2];
      const ax = positions[ia * 3], ay = positions[ia * 3 + 1], az = positions[ia * 3 + 2];
      const bx = positions[ib * 3], by = positions[ib * 3 + 1], bz = positions[ib * 3 + 2];
      const cx = positions[ic * 3], cy = positions[ic * 3 + 1], cz = positions[ic * 3 + 2];
      const cxAvg = (ax + bx + cx) / 3, cyAvg = (ay + by + cy) / 3, czAvg = (az + bz + cz) / 3;
      const axisVal = axis === 0 ? cxAvg : axis === 1 ? cyAvg : czAvg;
      if (axisVal - axisMin < marginFromEndMm || axisMax - axisVal < marginFromEndMm) continue;

      const ux = bx - ax, uy = by - ay, uz = bz - az;
      const vx = cx - ax, vy = cy - ay, vz = cz - az;
      let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const nlen = Math.hypot(nx, ny, nz) || 1;
      const triArea = 0.5 * nlen;
      nx /= nlen; ny /= nlen; nz /= nlen;

      const ix0 = Math.min(grid.dims[0] - 1, Math.max(0, Math.floor((cxAvg - minX) / grid.cellSizeMm)));
      const iy0 = Math.min(nyDim - 1, Math.max(0, Math.floor((cyAvg - minY) / grid.cellSizeMm)));
      const iz0 = Math.min(nzDim - 1, Math.max(0, Math.floor((czAvg - minZ) / grid.cellSizeMm)));
      const absNx = Math.abs(nx), absNy = Math.abs(ny), absNz = Math.abs(nz);
      let vix = ix0, viy = iy0, viz = iz0;
      if (absNx >= absNy && absNx >= absNz) vix = Math.min(grid.dims[0] - 1, Math.max(0, ix0 + (nx >= 0 ? 1 : -1)));
      else if (absNy >= absNz) viy = Math.min(nyDim - 1, Math.max(0, iy0 + (ny >= 0 ? 1 : -1)));
      else viz = Math.min(nzDim - 1, Math.max(0, iz0 + (nz >= 0 ? 1 : -1)));
      const vi = (vix * nyDim + viy) * nzDim + viz;
      if (grid.solid[vi] || !visited[vi]) continue; // 재질이거나 이미 안 새는 곳

      sumNx += nx * triArea; sumNy += ny * triArea; sumNz += nz * triArea;
      areaMm2 += triArea;
      if (ax < bMinX) bMinX = ax; if (ax > bMaxX) bMaxX = ax;
      if (bx < bMinX) bMinX = bx; if (bx > bMaxX) bMaxX = bx;
      if (cx < bMinX) bMinX = cx; if (cx > bMaxX) bMaxX = cx;
      if (ay < bMinY) bMinY = ay; if (ay > bMaxY) bMaxY = ay;
      if (by < bMinY) bMinY = by; if (by > bMaxY) bMaxY = by;
      if (cy < bMinY) bMinY = cy; if (cy > bMaxY) bMaxY = cy;
      if (az < bMinZ) bMinZ = az; if (az > bMaxZ) bMaxZ = az;
      if (bz < bMinZ) bMinZ = bz; if (bz > bMaxZ) bMaxZ = bz;
      if (cz < bMinZ) bMinZ = cz; if (cz > bMaxZ) bMaxZ = cz;
    }

    if (areaMm2 < minLeakAreaMm2) return;
    const forced = forceNames && forceNames.has(part.name);
    // ⭐ 메인 보어를 따라 늘어선 부품(예: 긴 챔버 안쪽 면 전체)은 "새는 삼각형"이 부품
    // 전체를 감싸는 원통형 표면이라, 법선이 사방을 향해 서로 상쇄되고(coherence 낮음)
    // 로컬 바운딩박스도 그 부품만큼 큽니다. 이런 경우는 진짜 "포트 하나"가 아니라 다른
    // 곳의 진짜 열린 포트 때문에 연쇄적으로 새는 것일 뿐이므로 캡을 씌우면 안 됩니다
    // (씌우면 방향이 뒤죽박죽인 거대한 상자가 보어 한복판을 막아버림). 법선이 한쪽으로
    // 잘 모여 있고(coherence 높음) 크기도 국소적인(플랜지 면 정도) 경우만 진짜 포트로
    // 보고 캡을 씌웁니다 — 단, 사용자가 이 부품을 명시적으로 "닫힘으로 표시"했다면
    // (forced) 이 필터를 건너뛰고 무조건 씌웁니다.
    const nlenSum = Math.hypot(sumNx, sumNy, sumNz);
    const coherence = nlenSum / areaMm2;
    const localExtent = Math.max(bMaxX - bMinX, bMaxY - bMinY, bMaxZ - bMinZ);
    if (debugSink) {
      debugSink.push({ name: part.name, areaCm2: areaMm2 / 100, coherence, localExtentMm: localExtent });
    }
    if (!forced && (coherence < 0.6 || localExtent > 400)) return;

    // ⭐ 사용자가 강제로 지정한 부품은 법선이 사방으로 상쇄돼 있을 수 있어(coherence
    // 낮음) 방향을 정할 수 없는 경우가 많습니다. 그럴 땐 특정 방향으로 세운 얇은 캡 대신,
    // 새는 영역 전체를 넉넉히 감싸는 축정렬 상자로 확실하게 막습니다.
    if (forced && coherence < 0.6) {
      const pad = 20;
      const boxTris = boxTrianglesFromBounds(bMinX - pad, bMinY - pad, bMinZ - pad, bMaxX + pad, bMaxY + pad, bMaxZ + pad);
      boxTris.forEach((t) => caps.push(t));
      return;
    }

    const cx = (bMinX + bMaxX) / 2, cy = (bMinY + bMaxY) / 2, cz = (bMinZ + bMaxZ) / 2;
    const nx = sumNx / nlenSum, ny = sumNy / nlenSum, nz = sumNz / nlenSum;
    const sizeMm = Math.max(localExtent, 30) + 60; // 여유
    buildOrientedCapBoxTriangles(cx, cy, cz, nx, ny, nz, sizeMm, 10).forEach((t) => caps.push(t));
  });

  return caps;
}

// 조립체 전체를 감싸는 복셀 격자를 만들고, x/y/z 세 축 각각 스캔라인 방식으로 "재질(금속)
// 내부" 복셀을 채웁니다(한 축이라도 재질로 판정하면 solid — 특정 축과 나란한 얇은 벽에서
// 스치는 오차를 줄이기 위함).
// capEnds=true면 2-패스로 동작합니다: 1차로 조립체의 가장 긴 축 양 끝만 캡을 씌워 굽고,
// 그 상태에서도 여전히 대기와 연결된 지점(옆으로 뻗은 CF 플랜지 포트 등, 실제로는 장비가
// 붙어야 하는데 이 STEP 파일엔 빠진 자리)을 찾아 그 자리에도 캡을 씌운 뒤 다시 굽습니다.
function buildOccupancyGrid(parts, cellSizeMm, paddingMm, dilateIterations = 1, capEnds = false, forceCapPartNames = null) {
  const baseTris = collectBaseTris(parts);
  if (baseTris.length === 0) {
    return null;
  }
  if (!capEnds) {
    return voxelizeTris(baseTris, cellSizeMm, paddingMm, dilateIterations);
  }

  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
  baseTris.forEach((t) => {
    [t.a, t.b, t.c].forEach((p) => {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
      if (p.z < minZ) minZ = p.z;
      if (p.z > maxZ) maxZ = p.z;
    });
  });
  const mins = [minX, minY, minZ];
  const maxs = [maxX, maxY, maxZ];
  const extents = [maxX - minX, maxY - minY, maxZ - minZ];
  let axis = 0;
  if (extents[1] > extents[axis]) axis = 1;
  if (extents[2] > extents[axis]) axis = 2;

  const passTris = baseTris.slice();
  // ⭐ 캡을 모델 끝단에서 바깥으로 띄워 놓으면 모델의 진짜 끝단과 캡 사이에 옆으로 뚫린
  // 틈이 생겨 보어가 옆으로 새어나가 대기와 다시 연결되어 버립니다(실측 확인). 캡을 모델의
  // 진짜 끝단과 겹치게(margin=0) 붙여야 틈 없이 막힙니다.
  buildVirtualEndCapTriangles(passTris, 0).forEach((t) => passTris.push(t));

  const marginFromEndMm = Math.max(150, paddingMm * 2);
  const minLeakAreaMm2 = 500; // 5cm² 미만은 노이즈로 무시
  let grid = voxelizeTris(passTris, cellSizeMm, paddingMm, dilateIterations);
  if (!grid) {
    return grid;
  }
  // ⭐ 포트 하나를 막으면 그 포트로 이어지던 다음 부품(가지관 등)이 비로소 "국소적이고
  // 법선이 잘 모인" 새 leak 후보로 드러나는 경우가 많습니다(막힌 포트 앞부분이 가려주기
  // 전까지는 그 뒤 부품까지 하나로 이어진 넓은 leak으로 잡혀 coherence가 낮게 나옴). 새
  // 캡이 안 나올 때까지 몇 라운드 반복합니다.
  for (let round = 0; round < 6; round += 1) {
    const visited = floodFillExterior(grid);
    const portCaps = buildOpenPortCapTriangles(parts, grid, visited, axis, mins[axis], maxs[axis], marginFromEndMm, minLeakAreaMm2, null, forceCapPartNames);
    if (portCaps.length === 0) break;
    portCaps.forEach((t) => passTris.push(t));
    grid = voxelizeTris(passTris, cellSizeMm, paddingMm, dilateIterations);
    if (!grid) break;
  }
  return grid;
}

// 디버그 전용: buildOpenPortCapTriangles가 포트 후보 각각에 대해 계산한 면적/coherence/
// 로컬 크기 값을 그대로 보여줍니다(임계값 튜닝용).
export function debugPortCapCandidates(parts, cellSizeMm = OCCUPANCY_CELL_SIZE_MM, paddingMm = OCCUPANCY_PADDING_MM) {
  const baseTris = collectBaseTris(parts);
  if (baseTris.length === 0) return [];
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
  baseTris.forEach((t) => {
    [t.a, t.b, t.c].forEach((p) => {
      if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y; if (p.y > maxY) maxY = p.y;
      if (p.z < minZ) minZ = p.z; if (p.z > maxZ) maxZ = p.z;
    });
  });
  const mins = [minX, minY, minZ];
  const maxs = [maxX, maxY, maxZ];
  const extents = [maxX - minX, maxY - minY, maxZ - minZ];
  let axis = 0;
  if (extents[1] > extents[axis]) axis = 1;
  if (extents[2] > extents[axis]) axis = 2;
  const passTris = baseTris.slice();
  buildVirtualEndCapTriangles(passTris, 0).forEach((t) => passTris.push(t));
  const passGrid = voxelizeTris(passTris, cellSizeMm, paddingMm, 1);
  if (!passGrid) return [];
  const passVisited = floodFillExterior(passGrid);
  const marginFromEndMm = Math.max(150, paddingMm * 2);
  const debugSink = [];
  buildOpenPortCapTriangles(parts, passGrid, passVisited, axis, mins[axis], maxs[axis], marginFromEndMm, 500, debugSink);
  debugSink.sort((a, b) => b.areaCm2 - a.areaCm2);
  return debugSink;
}

// ⭐ 실제 벽 두께(보통 1~3mm)가 복셀 한 칸(8mm)보다 얇으면, 굽은 면(원통형 파이프 등)을
// 이 해상도로 복셀화할 때 벽이 한 칸씩 삐뚤빼뚤 이어지며 모서리(대각선)로만 맞닿는 지점이
// 생깁니다. 빈 공간 확산은 면(6방향)으로만 이동하므로, 이런 대각선 틈으로 빠져나가
// "밀폐된 공간"이 전부 "대기와 연결됨"으로 새어버립니다(실측: 이 문제로 밀폐 판정이
// 0%까지 붕괴). solid를 1칸(6방향 이웃 기준) 부풀려 이런 대각선 틈을 막습니다.
function dilateSolidOnce(grid) {
  const [nx, ny, nz] = grid.dims;
  const { solid } = grid;
  const idx = (ix, iy, iz) => (ix * ny + iy) * nz + iz;
  const dilated = new Uint8Array(solid.length);
  for (let ix = 0; ix < nx; ix += 1) {
    for (let iy = 0; iy < ny; iy += 1) {
      for (let iz = 0; iz < nz; iz += 1) {
        const i = idx(ix, iy, iz);
        if (solid[i]) { dilated[i] = 1; continue; }
        if (
          (ix > 0 && solid[idx(ix - 1, iy, iz)]) || (ix < nx - 1 && solid[idx(ix + 1, iy, iz)]) ||
          (iy > 0 && solid[idx(ix, iy - 1, iz)]) || (iy < ny - 1 && solid[idx(ix, iy + 1, iz)]) ||
          (iz > 0 && solid[idx(ix, iy, iz - 1)]) || (iz < nz - 1 && solid[idx(ix, iy, iz + 1)])
        ) {
          dilated[i] = 1;
        }
      }
    }
  }
  grid.solid = dilated;
}

// 복셀 격자의 바깥 테두리(패딩 여백 — 확실히 대기)에서 시작해 "재질이 아닌" 복셀들을
// 6방향으로 확산시킵니다. 확산이 닿은 복셀 = 대기와 연결됨. 닿지 못한 빈 복셀 = 밀폐된
// 진공 공동. 방향성이 없는 순수 공간 연결성 판정이라, 무관한 부품을 우연히 관통해서
// 생기는 레이캐스팅 오탐이 구조적으로 발생하지 않습니다.
function floodFillExterior(grid) {
  const [nx, ny, nz] = grid.dims;
  const { solid } = grid;
  const total = nx * ny * nz;
  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  let qTail = 0;
  const idx = (ix, iy, iz) => (ix * ny + iy) * nz + iz;
  const trySeed = (ix, iy, iz) => {
    const i = idx(ix, iy, iz);
    if (!solid[i] && !visited[i]) {
      visited[i] = 1;
      queue[qTail] = i;
      qTail += 1;
    }
  };
  for (let ix = 0; ix < nx; ix += 1) {
    for (let iy = 0; iy < ny; iy += 1) {
      trySeed(ix, iy, 0);
      trySeed(ix, iy, nz - 1);
    }
  }
  for (let ix = 0; ix < nx; ix += 1) {
    for (let iz = 0; iz < nz; iz += 1) {
      trySeed(ix, 0, iz);
      trySeed(ix, ny - 1, iz);
    }
  }
  for (let iy = 0; iy < ny; iy += 1) {
    for (let iz = 0; iz < nz; iz += 1) {
      trySeed(0, iy, iz);
      trySeed(nx - 1, iy, iz);
    }
  }

  let qHead = 0;
  while (qHead < qTail) {
    const i = queue[qHead];
    qHead += 1;
    const iz = i % nz;
    const iy = Math.floor(i / nz) % ny;
    const ix = Math.floor(i / (nz * ny));
    if (ix > 0) trySeed(ix - 1, iy, iz);
    if (ix < nx - 1) trySeed(ix + 1, iy, iz);
    if (iy > 0) trySeed(ix, iy - 1, iz);
    if (iy < ny - 1) trySeed(ix, iy + 1, iz);
    if (iz > 0) trySeed(ix, iy, iz - 1);
    if (iz < nz - 1) trySeed(ix, iy, iz + 1);
  }
  return visited;
}

// 이 반경(복셀 수)보다 좁은 통로는 "밀폐"로 간주합니다. 부품끼리 몇 cm 간격으로 조밀하게
// 붙어있는 조립체(브라켓, 액추에이터 등)에서, 그 틈이 실제로 넓게 이어진 열린 공간이
// 아니라면 아무리 재질이 "가까이" 있어도 밀폐로 보는 게 이 방식의 핵심입니다.
const OPENING_RADIUS_VOXELS = 6; // 6칸×8mm=48mm(통로 지름 96mm) 미만은 기본적으로 밀폐

// 6방향 침식을 radius번 반복 — 통로 폭이 2*radius 복셀보다 좁으면 완전히 사라집니다.
function erodeEmptyMask(solid, dims, radius) {
  const [nx, ny, nz] = dims;
  const idx = (ix, iy, iz) => (ix * ny + iy) * nz + iz;
  let current = new Uint8Array(solid.length);
  for (let i = 0; i < solid.length; i += 1) current[i] = solid[i] ? 0 : 1;
  for (let r = 0; r < radius; r += 1) {
    const next = new Uint8Array(current.length);
    for (let ix = 0; ix < nx; ix += 1) {
      for (let iy = 0; iy < ny; iy += 1) {
        for (let iz = 0; iz < nz; iz += 1) {
          const i = idx(ix, iy, iz);
          if (!current[i]) continue;
          // 격자 경계 바깥은 확실히 열린 패딩이므로, 이웃이 없다고 침식되면 안 됩니다
          // (경계=열림으로 취급).
          if (
            (ix === 0 || current[idx(ix - 1, iy, iz)]) &&
            (ix === nx - 1 || current[idx(ix + 1, iy, iz)]) &&
            (iy === 0 || current[idx(ix, iy - 1, iz)]) &&
            (iy === ny - 1 || current[idx(ix, iy + 1, iz)]) &&
            (iz === 0 || current[idx(ix, iy, iz - 1)]) &&
            (iz === nz - 1 || current[idx(ix, iy, iz + 1)])
          ) {
            next[i] = 1;
          }
        }
      }
    }
    current = next;
  }
  return current;
}

// erode된 격자 안에서만 대기 확산을 실행 — 좁은 통로는 이미 침식으로 끊어졌으므로 그
// 너머(안쪽 보어)까지는 확산이 도달하지 못합니다.
function floodFillWithinMask(mask, dims) {
  const [nx, ny, nz] = dims;
  const total = nx * ny * nz;
  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  let qTail = 0;
  const idx = (ix, iy, iz) => (ix * ny + iy) * nz + iz;
  const trySeed = (ix, iy, iz) => {
    const i = idx(ix, iy, iz);
    if (mask[i] && !visited[i]) {
      visited[i] = 1;
      queue[qTail] = i;
      qTail += 1;
    }
  };
  for (let ix = 0; ix < nx; ix += 1) {
    for (let iy = 0; iy < ny; iy += 1) {
      trySeed(ix, iy, 0);
      trySeed(ix, iy, nz - 1);
    }
  }
  for (let ix = 0; ix < nx; ix += 1) {
    for (let iz = 0; iz < nz; iz += 1) {
      trySeed(ix, 0, iz);
      trySeed(ix, ny - 1, iz);
    }
  }
  for (let iy = 0; iy < ny; iy += 1) {
    for (let iz = 0; iz < nz; iz += 1) {
      trySeed(0, iy, iz);
      trySeed(nx - 1, iy, iz);
    }
  }
  let qHead = 0;
  while (qHead < qTail) {
    const i = queue[qHead];
    qHead += 1;
    const iz = i % nz;
    const iy = Math.floor(i / nz) % ny;
    const ix = Math.floor(i / (nz * ny));
    if (ix > 0) trySeed(ix - 1, iy, iz);
    if (ix < nx - 1) trySeed(ix + 1, iy, iz);
    if (iy > 0) trySeed(ix, iy - 1, iz);
    if (iy < ny - 1) trySeed(ix, iy + 1, iz);
    if (iz > 0) trySeed(ix, iy, iz - 1);
    if (iz < nz - 1) trySeed(ix, iy, iz + 1);
  }
  return visited;
}

// 침식으로 찾은 "진짜 넓은 대기 공간"을 원래 크기로 다시 부풀립니다(재질 벽은 못 넘음).
// erode한 만큼만 되돌리므로(전체 재-flood가 아님), 좁은 통로로 끊어놨던 연결은 복원되지
// 않습니다.
function dilateWithinNotSolid(visited, solid, dims, radius) {
  const [nx, ny, nz] = dims;
  const idx = (ix, iy, iz) => (ix * ny + iy) * nz + iz;
  let current = visited;
  for (let r = 0; r < radius; r += 1) {
    const next = current.slice();
    for (let ix = 0; ix < nx; ix += 1) {
      for (let iy = 0; iy < ny; iy += 1) {
        for (let iz = 0; iz < nz; iz += 1) {
          const i = idx(ix, iy, iz);
          if (current[i] || solid[i]) continue;
          if (
            (ix > 0 && current[idx(ix - 1, iy, iz)]) || (ix < nx - 1 && current[idx(ix + 1, iy, iz)]) ||
            (iy > 0 && current[idx(ix, iy - 1, iz)]) || (iy < ny - 1 && current[idx(ix, iy + 1, iz)]) ||
            (iz > 0 && current[idx(ix, iy, iz - 1)]) || (iz < nz - 1 && current[idx(ix, iy, iz + 1)])
          ) {
            next[i] = 1;
          }
        }
      }
    }
    current = next;
  }
  return current;
}

// ⭐ 근접(raymarch) 방식은 "가까이 재질이 있으면 막힌 것"으로 보는데, 부품이 조밀하게
// 붙어있는 실제 조립체(브라켓·액추에이터 등)에서는 그 재질이 이 표면을 진짜로 막아주는
// 벽인지 그냥 옆에 있는 무관한 부품인지 구분을 못해 오탐이 많습니다(실측 확인). 대신
// "공간 자체가 넓게 뚫려 있는지"를 침식(erode)→확산→재팽창으로 판정합니다 — 통로가
// OPENING_RADIUS_VOXELS보다 좁으면(브라켓 틈새 등) 아무리 재질이 가까워도 밀폐로 보고,
// 진짜 넓게 뚫린 공간(양끝 미캡 지점 등)만 대기로 판정합니다.
function floodFillExteriorLenient(grid, radius = OPENING_RADIUS_VOXELS) {
  const erodedEmpty = erodeEmptyMask(grid.solid, grid.dims, radius);
  const erodedVisited = floodFillWithinMask(erodedEmpty, grid.dims);
  return dilateWithinNotSolid(erodedVisited, grid.solid, grid.dims, radius);
}

// 디버그 전용: 복셀 격자의 solid/exterior 비율을 직접 들여다봅니다(자체 테스트 스크립트에서 사용).
export function debugOccupancyStats(parts, cellSizeMm = OCCUPANCY_CELL_SIZE_MM, paddingMm = OCCUPANCY_PADDING_MM, dilateIterations = 1, capEnds = false) {
  const grid = buildOccupancyGrid(parts, cellSizeMm, paddingMm, dilateIterations, capEnds);
  if (!grid) return null;
  const visited = floodFillExterior(grid);
  const total = grid.solid.length;
  let solidCount = 0;
  let exteriorCount = 0;
  for (let i = 0; i < total; i += 1) {
    if (grid.solid[i]) solidCount += 1;
    else if (visited[i]) exteriorCount += 1;
  }
  return {
    dims: grid.dims,
    totalVoxels: total,
    solidFraction: solidCount / total,
    exteriorFraction: exteriorCount / total,
    enclosedEmptyFraction: (total - solidCount - exteriorCount) / total,
  };
}

// 디버그 전용: 조립체 양 끝(가장 긴 축 기준)에 가상 캡을 씌운 상태에서도 대기와 연결된
// "새는 지점"이 어느 부품, 어느 위치에 있는지 찾아줍니다. 양 끝 근처(marginFromEndMm 이내)는
// 캡으로 이미 처리했으니 제외하고, 그 외 지점만 부품별로 집계합니다 — 사용자가 3D 뷰어에서
// 직접 찾기 전에 후보 위치를 좁혀주는 용도입니다.
export function debugLeakLocations(parts, cellSizeMm = OCCUPANCY_CELL_SIZE_MM, paddingMm = OCCUPANCY_PADDING_MM, marginFromEndMm = 150) {
  const grid = buildOccupancyGrid(parts, cellSizeMm, paddingMm, 1, true);
  if (!grid) return [];
  const visited = floodFillExterior(grid);
  const [nyDim, nzDim] = [grid.dims[1], grid.dims[2]];
  const [minX, minY, minZ] = grid.mins;

  let bMinX = Infinity, bMaxX = -Infinity, bMinY = Infinity, bMaxY = -Infinity, bMinZ = Infinity, bMaxZ = -Infinity;
  parts.forEach((part) => {
    const { positions } = part;
    for (let i = 0; i < positions.length; i += 3) {
      const x = positions[i], y = positions[i + 1], z = positions[i + 2];
      if (x < bMinX) bMinX = x; if (x > bMaxX) bMaxX = x;
      if (y < bMinY) bMinY = y; if (y > bMaxY) bMaxY = y;
      if (z < bMinZ) bMinZ = z; if (z > bMaxZ) bMaxZ = z;
    }
  });
  const mins = [bMinX, bMinY, bMinZ];
  const maxs = [bMaxX, bMaxY, bMaxZ];
  const extents = [bMaxX - bMinX, bMaxY - bMinY, bMaxZ - bMinZ];
  let axis = 0;
  if (extents[1] > extents[axis]) axis = 1;
  if (extents[2] > extents[axis]) axis = 2;

  const results = [];
  parts.forEach((part) => {
    const { positions, index } = part;
    let leakAreaMm2 = 0;
    let sx = 0, sy = 0, sz = 0, sampleCount = 0;
    for (let i = 0; i < index.length; i += 3) {
      const ia = index[i], ib = index[i + 1], ic = index[i + 2];
      const ax = positions[ia * 3], ay = positions[ia * 3 + 1], az = positions[ia * 3 + 2];
      const bx = positions[ib * 3], by = positions[ib * 3 + 1], bz = positions[ib * 3 + 2];
      const cx = positions[ic * 3], cy = positions[ic * 3 + 1], cz = positions[ic * 3 + 2];
      const cxAvg = (ax + bx + cx) / 3, cyAvg = (ay + by + cy) / 3, czAvg = (az + bz + cz) / 3;
      const axisVal = axis === 0 ? cxAvg : axis === 1 ? cyAvg : czAvg;
      if (axisVal - mins[axis] < marginFromEndMm || maxs[axis] - axisVal < marginFromEndMm) continue;

      const ux = bx - ax, uy = by - ay, uz = bz - az;
      const vx = cx - ax, vy = cy - ay, vz = cz - az;
      let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const nlen = Math.hypot(nx, ny, nz) || 1;
      nx /= nlen; ny /= nlen; nz /= nlen;
      const ix0 = Math.min(grid.dims[0] - 1, Math.max(0, Math.floor((cxAvg - minX) / grid.cellSizeMm)));
      const iy0 = Math.min(nyDim - 1, Math.max(0, Math.floor((cyAvg - minY) / grid.cellSizeMm)));
      const iz0 = Math.min(nzDim - 1, Math.max(0, Math.floor((czAvg - minZ) / grid.cellSizeMm)));
      const absNx = Math.abs(nx), absNy = Math.abs(ny), absNz = Math.abs(nz);
      let vix = ix0, viy = iy0, viz = iz0;
      if (absNx >= absNy && absNx >= absNz) vix = Math.min(grid.dims[0] - 1, Math.max(0, ix0 + (nx >= 0 ? 1 : -1)));
      else if (absNy >= absNz) viy = Math.min(nyDim - 1, Math.max(0, iy0 + (ny >= 0 ? 1 : -1)));
      else viz = Math.min(nzDim - 1, Math.max(0, iz0 + (nz >= 0 ? 1 : -1)));
      const vi = (vix * nyDim + viy) * nzDim + viz;
      if (grid.solid[vi]) continue;
      if (!visited[vi]) continue; // exterior와 연결 안 됨(정상 진공 후보) — 새는 지점 아님

      const triArea = 0.5 * nlen;
      leakAreaMm2 += triArea;
      sx += cxAvg; sy += cyAvg; sz += czAvg; sampleCount += 1;
    }
    if (leakAreaMm2 > 0) {
      results.push({
        name: part.name,
        leakAreaCm2: leakAreaMm2 / 100,
        centroid: [sx / sampleCount, sy / sampleCount, sz / sampleCount],
      });
    }
  });
  results.sort((a, b) => b.leakAreaCm2 - a.leakAreaCm2);
  return results;
}

// 부품 하나(positions/index)에 대해 표면적, 부피, 닫힘 여부(watertight), 내부/외부 면적을 계산.
// 닫힘 판정: 삼각형이 정확히 2개씩 공유하는 변(edge)만 있으면 닫힘, 1개짜리 변(경계 엣지)이
// 있으면 개방된 구조로 판정합니다.
// classifyInward(ax..cz)가 주어지면 그것으로, 없으면 항상 내부(진공)로 취급합니다.
// ⭐ 격자 해상도(8mm) 근처에서 표면 법선이 조금씩만 달라도(둥근 면, 나사산 등) 옆 삼각형이
// 침식/재팽창 경계의 서로 다른 쪽으로 튈 수 있어, 실제로는 하나로 이어진 벽인데도
// 내부/외부가 소금-후추처럼 뒤섞여 나오는 경우가 있습니다(실측: 3D 뷰어에서 확인).
// 변(edge)을 공유하는 이웃 삼각형끼리 다수결로 한 번 더 정리해 이런 노이즈를 지웁니다.
function smoothInwardFlagsByAdjacency(inwardFlags, triangleCount, edgeTriangles) {
  const neighbors = [];
  for (let i = 0; i < triangleCount; i += 1) neighbors.push([]);
  edgeTriangles.forEach((list) => {
    if (list.length === 2) {
      const [t1, t2] = list;
      neighbors[t1].push(t2);
      neighbors[t2].push(t1);
    }
  });
  let current = inwardFlags;
  for (let pass = 0; pass < 2; pass += 1) {
    const next = current.slice();
    for (let t = 0; t < triangleCount; t += 1) {
      const nbrs = neighbors[t];
      if (nbrs.length < 2) continue;
      let inwardVotes = 0;
      nbrs.forEach((n) => { if (current[n]) inwardVotes += 1; });
      const outwardVotes = nbrs.length - inwardVotes;
      if (inwardVotes > outwardVotes) next[t] = 1;
      else if (outwardVotes > inwardVotes) next[t] = 0;
    }
    current = next;
  }
  return current;
}

// 부품 하나(positions/index)에 대해 표면적, 부피, 닫힘 여부(watertight), 내부/외부 면적을 계산.
// 닫힘 판정: 삼각형이 정확히 2개씩 공유하는 변(edge)만 있으면 닫힘, 1개짜리 변(경계 엣지)이
// 있으면 개방된 구조로 판정합니다.
// classifyInward(ax..cz)가 주어지면 그것으로, 없으면 항상 내부(진공)로 취급합니다.
export function computePartMeshMetrics(part, classifyInward) {
  const { positions, index } = part;
  let areaMm2 = 0;
  let signedVolumeMm3 = 0;
  const edgeCounts = new Map();
  const edgeTriangles = new Map();
  const triangleCount = index.length / 3;
  const triAreas = new Float64Array(triangleCount);
  const rawInwardFlags = new Uint8Array(triangleCount);

  for (let i = 0; i < index.length; i += 3) {
    const ia = index[i];
    const ib = index[i + 1];
    const ic = index[i + 2];
    const ax = positions[ia * 3];
    const ay = positions[ia * 3 + 1];
    const az = positions[ia * 3 + 2];
    const bx = positions[ib * 3];
    const by = positions[ib * 3 + 1];
    const bz = positions[ib * 3 + 2];
    const cx = positions[ic * 3];
    const cy = positions[ic * 3 + 1];
    const cz = positions[ic * 3 + 2];

    const triIdx = i / 3;
    const triArea = triangleAreaMm2(ax, ay, az, bx, by, bz, cx, cy, cz);
    triAreas[triIdx] = triArea;
    areaMm2 += triArea;
    signedVolumeMm3 += signedTetraVolumeMm3(ax, ay, az, bx, by, bz, cx, cy, cz);

    const inward = classifyInward ? classifyInward(ax, ay, az, bx, by, bz, cx, cy, cz) : true;
    rawInwardFlags[triIdx] = inward ? 1 : 0;

    const ka = quantizedPositionKey(positions, ia);
    const kb = quantizedPositionKey(positions, ib);
    const kc = quantizedPositionKey(positions, ic);

    [
      [ka, kb],
      [kb, kc],
      [kc, ka],
    ].forEach(([p, q]) => {
      const key = p < q ? `${p}|${q}` : `${q}|${p}`;
      edgeCounts.set(key, (edgeCounts.get(key) ?? 0) + 1);
      const list = edgeTriangles.get(key);
      if (list) list.push(triIdx);
      else edgeTriangles.set(key, [triIdx]);
    });
  }

  const inwardFlags = classifyInward
    ? smoothInwardFlagsByAdjacency(rawInwardFlags, triangleCount, edgeTriangles)
    : rawInwardFlags;
  let inwardAreaMm2 = 0;
  for (let t = 0; t < triangleCount; t += 1) {
    if (inwardFlags[t]) inwardAreaMm2 += triAreas[t];
  }

  let boundaryEdgeCount = 0;
  edgeCounts.forEach((count) => {
    if (count === 1) {
      boundaryEdgeCount += 1;
    }
  });

  return {
    areaMm2,
    inwardAreaMm2,
    outwardAreaMm2: areaMm2 - inwardAreaMm2,
    volumeMm3: Math.abs(signedVolumeMm3),
    isClosed: boundaryEdgeCount === 0,
    boundaryEdgeCount,
    inwardFlags,
    edgeCounts, // computeAssemblyMeshMetrics에서 조립체 전체 기준 판정 후 제거됨
  };
}

// 부품 하나만 놓고 보면 다른 부품과 맞닿는 면(플랜지 체결면 등)이 그 부품 기준으로는 "경계
// 엣지"라서 "개방"으로 판정됩니다. 하지만 실제로는 옆 부품이 같은 위치에서 맞닿아 막아주므로,
// 조립체 전체 관점에서는 닫혀있는 것입니다. 그래서 모든 부품의 경계 엣지를 조립체 전체
// 기준으로 다시 모아, "같은 위치의 엣지를 가진 다른 부품이 있는지" 확인해 진짜로 뚫려있는
// 엣지만 "개방"으로 남깁니다(정확히 같은 위치에 테셀레이션되지 않은 맞닿음은 잡아내지 못할 수
// 있어 완벽하지 않은 근사치이며, 그런 경우를 위해 사용자가 직접 "닫힘으로 표시"할 수 있는
// 수동 재정의를 UI에서 제공합니다).
export function computeAssemblyMeshMetrics(parts, options = {}) {
  // 조립체 전체(모든 부품)를 하나의 복셀 격자로 만들고, 대기와 공간적으로 연결되지 않은
  // 빈 복셀을 진공 공동으로 판정합니다(자세한 이유는 buildOccupancyGrid/floodFillExterior
  // 주석 참고). 한 부품의 안쪽 벽을 다른 부품이 막아 밀폐하는 경우(챔버+플랜지 조합 등)도
  // 전체를 하나의 격자로 합쳤기 때문에 정확히 반영됩니다.
  const cellSizeMm = options.cellSizeMm ?? OCCUPANCY_CELL_SIZE_MM;
  const paddingMm = options.paddingMm ?? OCCUPANCY_PADDING_MM;
  const capEnds = options.capEnds ?? false;
  const forceCapPartNames = options.forceCapPartNames ?? null;
  const openingRadiusVoxels = options.openingRadiusVoxels ?? OPENING_RADIUS_VOXELS;
  const grid = buildOccupancyGrid(parts, cellSizeMm, paddingMm, 1, capEnds, forceCapPartNames);
  const exteriorVisited = grid ? floodFillExteriorLenient(grid, openingRadiusVoxels) : null;
  const classifyInward = (ax, ay, az, bx, by, bz, cx, cy, cz) => {
    if (!grid) return false;
    const cxAvg = (ax + bx + cx) / 3;
    const cyAvg = (ay + by + cy) / 3;
    const czAvg = (az + bz + cz) / 3;
    const ux = bx - ax;
    const uy = by - ay;
    const uz = bz - az;
    const vx = cx - ax;
    const vy = cy - ay;
    const vz = cz - az;
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len;
    ny /= len;
    nz /= len;
    const [nxDim, nyDim, nzDim] = grid.dims;
    const [minX, minY, minZ] = grid.mins;
    // 표면 자신의 복셀 인덱스를 구한 뒤, 법선이 가장 크게 향하는 축으로 딱 1칸만 이동합니다
    // — 벽 두께와 무관하게 항상 바로 이웃 복셀 하나에만 착지합니다(mm 단위 오프셋은 얇은
    // 벽을 뚫고 들어가 오판을 일으킴 — 자세한 이유는 이전 실측 기록 참고).
    const ix0 = Math.min(nxDim - 1, Math.max(0, Math.floor((cxAvg - minX) / grid.cellSizeMm)));
    const iy0 = Math.min(nyDim - 1, Math.max(0, Math.floor((cyAvg - minY) / grid.cellSizeMm)));
    const iz0 = Math.min(nzDim - 1, Math.max(0, Math.floor((czAvg - minZ) / grid.cellSizeMm)));
    const absNx = Math.abs(nx);
    const absNy = Math.abs(ny);
    const absNz = Math.abs(nz);
    let ix = ix0, iy = iy0, iz = iz0;
    if (absNx >= absNy && absNx >= absNz) {
      ix = Math.min(nxDim - 1, Math.max(0, ix0 + (nx >= 0 ? 1 : -1)));
    } else if (absNy >= absNz) {
      iy = Math.min(nyDim - 1, Math.max(0, iy0 + (ny >= 0 ? 1 : -1)));
    } else {
      iz = Math.min(nzDim - 1, Math.max(0, iz0 + (nz >= 0 ? 1 : -1)));
    }
    const i = (ix * nyDim + iy) * nzDim + iz;
    if (grid.solid[i]) return false; // 오프셋점이 다른 재질에 걸친 애매한 경우 — 대기로 취급
    return exteriorVisited[i] === 0; // 넓게 뚫린 대기와 연결되지 않음 = 밀폐된 진공 공동
  };

  const rawMetrics = parts.map((part) => ({
    name: part.name,
    ...computePartMeshMetrics(part, classifyInward),
  }));

  const globalEdgeCounts = new Map();
  rawMetrics.forEach((metric) => {
    metric.edgeCounts.forEach((count, key) => {
      globalEdgeCounts.set(key, (globalEdgeCounts.get(key) ?? 0) + count);
    });
  });

  return rawMetrics.map((metric) => {
    let stillOpenBoundaryEdgeCount = 0;
    metric.edgeCounts.forEach((localCount, key) => {
      if (localCount === 1 && globalEdgeCounts.get(key) === 1) {
        stillOpenBoundaryEdgeCount += 1;
      }
    });
    const { edgeCounts: _edgeCounts, ...rest } = metric;
    return {
      ...rest,
      boundaryEdgeCount: stillOpenBoundaryEdgeCount,
      isClosed: stillOpenBoundaryEdgeCount === 0,
    };
  });
}

export function mm2ToCm2(valueMm2) {
  return valueMm2 / 100;
}

export function mm3ToLiters(valueMm3) {
  return valueMm3 / 1e6;
}

export function bboxMaxDimensionMm(bbox) {
  if (!bbox) {
    return 0;
  }
  return Math.max(bbox.x[1] - bbox.x[0], bbox.y[1] - bbox.y[0], bbox.z[1] - bbox.z[0]);
}

