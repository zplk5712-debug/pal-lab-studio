// 진공 계산(Vacuum Calculator) 프로그램의 상수/카탈로그 정의.
// 하중계산(loadCalculatorData.js)과 동일한 패턴으로 구성합니다.

export const MAX_MODEL_FILE_SIZE_MB = 50;
export const MAX_MODEL_FILE_SIZE_BYTES = MAX_MODEL_FILE_SIZE_MB * 1024 * 1024;
export const MODEL_FILE_EXTENSIONS = [".step", ".stp"];

// 진공 계산기는 정밀한 시각적 표현이 필요 없고(부피/표면적/닫힘여부 판정용) 속도가 중요하므로,
// 하중계산·열해석보다 거친 테셀레이션을 우선 시도합니다. 다만 거친 설정 하나만 쓰면 특정
// 형상(얇은 벽, 작은 구멍 등)에서 인식 자체가 실패할 수 있으므로, 실패 시 더 정밀한 설정으로
// 재시도하는 단계를 남겨둡니다(하중계산과 동일한 재시도 방식, 기본값보다 거친 값에서 시작).
export const VACUUM_MESH_QUALITY_TIERS = [
  { linearDeflection: 1, angularDeflection: 0.5, linearDeflectionType: "absolute_value", linearUnit: "millimeter" },
  { linearDeflection: 0.3, angularDeflection: 0.35, linearDeflectionType: "absolute_value", linearUnit: "millimeter" },
  { linearDeflection: 0.1, angularDeflection: 0.25, linearDeflectionType: "absolute_value", linearUnit: "millimeter" },
];

// 모든 펌프 사이징 계산 공통 오버스펙 마진 (20%).
// S_design = S_required * PUMP_OVERSPEC_FACTOR
export const PUMP_OVERSPEC_FACTOR = 1.2;

// 가속기연구소 초고진공 작업 기준값. 가속기 진공 실무에서는 압력을 항상 Torr로 말하므로
// (예: "10^-9 Torr"), mTorr는 쓰지 않고 전부 Torr 단위로 통일합니다.
// ⭐ 과거 이 값이 "targetPressureMTorr: 1e-9"(mTorr)로 잘못 정의되어 있어, 실제로는
// 1e-9 mTorr = 1e-12 Torr(XHV급으로 지나치게 가혹한 목표)가 기본값으로 쓰이는 단위 버그가
// 있었습니다. 그 결과 이온펌프 추천이 수십 대 단위로 튀는 등 비현실적인 결과가 나왔습니다.
export const VACUUM_PROCESS_DEFAULTS = {
  targetPressureTorr: 2e-9, // 최소 충족 목표 (2.0 × 10⁻⁹ Torr)
  turboStartTorr: 1e-2, // 러핑펌프 단독 배기로 이 압력 이하 도달 시 터보 기동
  atmosphericPressureTorr: 760,
  // 베이킹 시작 전 상온에서 터보로 미리 배기하는 시간. 실무 확인: 1~24시간 사이에서 그때그때
  // 상황에 따라 다르고, 고정적으로 하루씩 돌리는 경우는 오히려 드뭅니다 — 특정 값을 "표준"으로
  // 강요하지 않도록 중간값 정도를 기본으로 두고, 사용자가 상황에 맞게 조정합니다.
  preBakeTurboHours: 4,
};

// ⭐ 실무 확인 반영: 터보분자펌프는 수소(H2)에 대한 압축비가 낮습니다(질소 대비 몇 자릿수
// 낮음). 진공이 좋아질수록(압력이 낮아질수록) 잔류 가스는 점점 H2 위주가 되는데, 터보는 이
// H2를 백킹(포어라인)쪽으로 충분히 압축해 내보내지 못해 배압에 막혀 실효 배기속도가 떨어지는
// 반면, 이온펌프는 압축 구조가 아니라(게터링/이온화 방식) 이 한계가 없어 UHV로 갈수록
// 상대적으로 더 유리해집니다. 그래서 진공이 충분히 좋아진 뒤에는 터보를 마저 유지해도
// 실질적인 배기 기여가 이미 작아져 있고, 이 시점에 터보를 떼어내도 압력에 거의 영향이
// 없습니다(반대로 아직 압력이 높은 초반에는 터보가 정격에 가깝게 기여합니다).
// S_turbo_effective = S_turbo × P / (P + VACUUM_MODEL_PARAMETERS.turboH2ReferenceTorr)

// ---------------------------------------------------------------------------
// 터보 → 이온펌프 전환 (전부 사용자 입력 — 시뮬레이션이 알아서 기다리거나 강제로 켜지 않음)
// ---------------------------------------------------------------------------
// 각 이벤트(이온펌프 ON, 터보 밸브 닫기)는 다음 중 하나로 지정합니다.
//   mode "time"    : 기준 시점(anchor) + offsetHours 에 실행
//   mode "pressure": 기준 시점 + offsetHours 이후, 압력이 pressureTorr 이하가 되는 순간 실행
//                    (조건을 끝내 못 만족하면 실행되지 않고 결과에 "미실행"으로 표시)
// 너무 일찍 닫거나, 이온펌프 없이 닫으면 압력이 튀거나 정체되는 것이 그대로 결과에 나옵니다.
export const SWITCH_ANCHOR_OPTIONS = [
  { value: "bakeStart", label: "가열 시작" },
  { value: "holdingStart", label: "유지 시작" },
  { value: "coolingStart", label: "냉각 시작" },
  { value: "coolingEnd", label: "냉각 끝" },
];
export const SWITCH_MODE_OPTIONS = [
  { value: "time", label: "시간 지정" },
  { value: "pressure", label: "압력 조건" },
];
export const DEFAULT_ION_PUMP_ON_EVENT = { mode: "pressure", anchor: "holdingStart", offsetHours: 0, pressureTorr: 2e-6 };
export const DEFAULT_TURBO_CLOSE_EVENT = { mode: "time", anchor: "coolingStart", offsetHours: 8, pressureTorr: 2e-8 };
// 베이크 냉각 이후 상온에서 지켜보는 구간(h). 도달 여부·최종압은 이 구간 끝 기준.
export const DEFAULT_OBSERVATION_HOURS = 24;

// 러핑펌프 (드라이펌프, 오일 오염 없음). 특정 제조사 모델명이 아니라 용량으로만 구분합니다.
// 자동 추천값을 기본으로 제시하되 사용자가 직접 선택 가능.
export const ROUGHING_PUMPS = [
  { model: "rough-150", label: "드라이펌프 150 L/min", speedLpm: 150 },
  { model: "rough-300", label: "드라이펌프 300 L/min", speedLpm: 300 },
  { model: "rough-1000", label: "드라이펌프 1000 L/min", speedLpm: 1000 },
];

// 터보분자펌프. 특정 제조사 모델명이 아니라 용량으로만 구분합니다.
// 러핑펌프 도달 후 기동하며, 러핑펌프는 이후 백킹펌프로 전환되어 세트로 동작.
export const TURBO_PUMPS = [
  { model: "turbo-500", label: "터보분자펌프 500 L/s", speedLps: 500 },
  { model: "turbo-700", label: "터보분자펌프 700 L/s", speedLps: 700 },
];

// 이온펌프. 특정 제조사 모델명이 아니라 용량으로만 구분합니다.
// 챔버 단독 또는 빔라인 연장 스코프 기준으로 자동 사이징(용량+설치간격).
export const ION_PUMPS = [
  { model: "ion-20", speedLps: 20 },
  { model: "ion-40", speedLps: 40 },
  { model: "ion-60", speedLps: 60 },
  { model: "ion-80", speedLps: 80 },
  { model: "ion-120", speedLps: 120 },
  { model: "ion-160", speedLps: 160 },
  { model: "ion-240", speedLps: 240 },
  { model: "ion-320", speedLps: 320 },
  { model: "ion-360", speedLps: 360 },
  { model: "ion-420", speedLps: 420 },
  { model: "ion-480", speedLps: 480 },
  { model: "ion-520", speedLps: 520 },
];

export const ION_PUMP_SPECIES_FACTOR = { N2: 1.0, H2: 2.0, Ar: 0.1, CH4: 0.6 };
export const ION_PUMP_START_PRESSURE_LIMIT_TORR = 1e-4;

// ⭐ 이온펌프 포트(인렛) 크기 — CF 플랜지 규격. 이온펌프는 챔버에 니플/플랜지를 통해 붙는데,
// 이 인렛 지름이 좁으면(특히 소형 이온펌프를 큰 배관에 니플로 줄여 붙이는 경우) 정격 배기속도를
// 다 못 쓰고 컨덕턴스에 막혀 실효 배기속도가 크게 깎입니다. 지금까지는 "챔버 직결, 손실 미미"로
// 가정해 이 부분이 반영되지 않았는데, 실제로는 인렛 크기가 이온펌프 사이징에 중요합니다.
// 내경(insideDiameterMm)은 "CF Bored Flange (Non-Rotatable)" 카탈로그의 D 치수(사용자 제공
// 규격표, BBCF 시리즈, STS304)를 그대로 사용합니다.
export const CF_PORT_SIZES = [
  { key: "cf275", label: "CF 2.75인치", insideDiameterMm: 38.5 }, // BBCF2.75, D=38.5
  { key: "cf450", label: "CF 4.5인치", insideDiameterMm: 63.9 }, // BBCF4.5, D=63.9
  { key: "cf600", label: "CF 6인치", insideDiameterMm: 101.9 }, // BBCF6.0, D=101.9
  { key: "cf800", label: "CF 8인치", insideDiameterMm: 153 }, // BBCF8.0, D=153
];
export const DEFAULT_ION_PUMP_PORT_SIZE_KEY = "cf450";
// 이온펌프 자체 니플/플랜지 목 길이의 근사치(짧은 배관으로 취급). 실제 치수는 모델마다
// 다르지만, 정밀 스펙이 없을 때 컨덕턴스 손실을 과소평가하지 않도록 짧게 잡습니다.
export const ION_PUMP_PORT_NOMINAL_LENGTH_CM = 10;

// ⭐ 실무 확인 반영: 이온펌프를 처음 돌리면 펌프 자체(티타늄 전극·바디·내부 표면)에서
// 아웃게싱이 상당히 나옵니다. 그래서 액티베이션 시점에 배기속도가 수십 배로 늘어나도
// 챔버 압력이 그만큼 바로 떨어지지 않고("백그라운드가 2오더씩 바뀌지는 않는다"),
// 펌프가 깨끗해지면서 시간이 지나야 제 성능을 냅니다.
// Q_ion(t) = S_ion × c / (1+t)^n × 온도가속배수(이온펌프 자체 온도)  [Torr·L/s]
// 이 항이 없으면 액티베이션 순간 압력이 계단식으로 뚝 떨어지는 비물리적 곡선이 나옵니다.
// ⭐ 재조정: 이온펌프 자체 히팅(200°C)을 반영한 뒤로 온도가속배수가 약 430배(2^((200-25)/20))
// 로 커져서, 예전 c값(챔버 온도 기준 배수 ~27배로 튜닝됨) 그대로 쓰면 액티베이션 순간 부하가
// mTorr 단위로 튀는 비현실적인 스파이크가 났습니다. 배수가 커진 만큼(약 16배) c를 줄여
// 이전과 비슷한 체감 크기로 되돌렸습니다.
// → c, n 값은 VACUUM_MODEL_PARAMETERS(ionStartupOutgassingC / ionStartupOutgassingN)로 이동.

// ⭐ 실무 확인 반영: 이온펌프 자체의 액티베이션 히팅은 챔버 베이킹과 별개로, 세기 조절이
// 되지 않는 단순 On/Off 방식입니다 — 켜면 수분 내로 목표 온도(약 200°C)까지 빠르게
// 올라가고, 끄면 별도의 냉각 장치 없이 그냥 대기(챔버 온도)에 의해 자연 냉각됩니다.
// 이온펌프 자체 아웃게싱(ION_PUMP_STARTUP_OUTGASSING)의 온도 가속은 챔버 베이킹 온도가
// 아니라 이 자체 히팅 온도를 따릅니다.
export const ION_PUMP_HEATING_TARGET_TEMP_C = 200;
export const ION_PUMP_HEATING_RAMP_MINUTES = 5; // 켜진 뒤 목표 온도까지 걸리는 시간("수분 내")
export const ION_PUMP_COOLDOWN_TAU_HOURS = 2; // 꺼진 뒤 자연 냉각 시정수(대기 방열 기준 근사)
export const DEFAULT_ION_PUMP_HEATING_DURATION_HOURS = 1; // 히팅을 켜 두는 기본 시간(사용자 조정 가능)
// ⭐ 실무 확인 반영: 장비실 환경은 21°C·습도 30% 이하로 항온·항습 관리됩니다. 이온펌프가
// 꺼진 뒤 자연 냉각되는 목표점은 챔버 베이킹 온도가 아니라 이 실내 환경 온도입니다(이온펌프는
// 챔버에 플랜지로 붙어 있지만, 히팅이 꺼지면 결국 주변 공기 온도로 수렴합니다).
export const ROOM_AMBIENT_TEMP_C = 21;

// NEG 펌프 - 선택 사항 (기본 미포함).
export const NEG_PUMP = {
  model: "neg-400",
  label: "NEG 펌프 (H2 기준 400 L/s)",
  speedLpsH2: 400,
  capacityTorrL: 5,
  activationTempC: 180,
  activationHours: 24,
  speciesFactor: { H2: 1.0, CO: 0.5, CO2: 0.3, N2: 0, Ar: 0, CH4: 0 },
};

export const GAUGE_TYPE = {
  key: "hot_cathode_ion_gauge",
  label: "핫캐소드 이온게이지 (B-A 게이지)",
  rangeTorrText: "1e-3 ~ 1e-11 Torr",
};

// 재료별 아웃게싱 기준값 (비배이킹 상태, t=1시간 기준). 단위: Torr·L/s/cm².
// q(t) = q1 / t^n  (t: 누적 배기 경과시간, hour)
export const OUTGASSING_BASE_RATES = {
  stainless_steel_asis: { label: "스테인리스", q1: 5e-10, n: 1.0 },
  stainless_steel_polished: { label: "스테인리스", q1: 5e-10, n: 1.0 },
  aluminum_asis: { label: "알루미늄", q1: 3e-9, n: 1.0 },
  aluminum_polished: { label: "알루미늄", q1: 3e-9, n: 1.0 },
  copper_oxygen_free: { label: "무산소동", q1: 5e-10, n: 1.0 },
  viton_oring: { label: "Viton O-ring (엘라스토머)", q1: 1e-6, n: 0.5 },
  default: { label: "기타/미지정", q1: 5e-10, n: 1.0 },
};

export const DEFAULT_OUTGASSING_MATERIAL_KEY = "stainless_steel_polished";

// ⭐ 실무 반영: q1/t^n 모델은 시간이 지나면 무한정 0에 가깝게 줄어들지만, 실제로는 금속
// 벌크에서 스며나오는 수소(H2) 확산 등으로 인해 아무리 오래 배기해도 더 내려가지 않는
// "바닥값"이 있습니다. 이 바닥값을 반영하지 않으면 도달 시간을 비현실적으로 낙관적으로
// 계산하게 됩니다. 단위: Torr·L/s/cm² (표준적인 베이킹 완료 후 장기 기준치).
// ⭐ 실무 확인 반영: 이전 값(예: 스테인리스 2e-12)은 지나치게 낙관적이어서, 표준적인
// 베이킹으로도 도달 불가능한 XHV급(1e-12 Torr 근방) 결과가 나오는 문제가 있었습니다
// ("베이킹을 해도 아웃게싱은 남아있어 12승은 못 간다"). 표준 베이킹(120°C/48h) 이후 실무에서
// 흔히 확인되는 잔류 수준(대략 1e-10 Torr대) 기준으로 맞췄습니다.
// ⭐ 재조정: 직전 값(스테인리스 2e-11)은 위 의도와 달리 실제로는 1e-9대에서 곡선이 평평해져
// 버렸습니다(예: 표면적 32,000 cm² / 이온펌프 600 L/s 계에서 바닥압 1.08e-9 Torr로 고정).
// 실무에서는 잘 구운 스테인리스 계에서 1e-10대까지 내려가므로 한 자리 낮춰 잡습니다.
export const OUTGASSING_FLOOR_RATES = {
  stainless_steel_asis: 5e-12,
  stainless_steel_polished: 2e-12,
  aluminum_asis: 1e-11,
  aluminum_polished: 5e-12,
  copper_oxygen_free: 2e-12,
  viton_oring: 5e-10, // 엘라스토머는 투과 때문에 바닥값이 훨씬 높음(사실상 계속 남음)
  default: 5e-12,
};

// 배이킹 온도가 아웃게싱 속도에 미치는 가속 배수 (경험적 근사, 20°C 상승마다 약 2배).
// 설계 도구용 근사식이며 정밀 계측값을 대체하지 않습니다.
export const OUTGASSING_TEMP_DOUBLING_C = 20;

// ⭐ 실무 확인 반영: 베이킹 온도에 도달했다고 해서 아웃게싱이 그 즉시 정점을 찍고 줄어들지
// 않습니다. 온도가 올라가면 벌크 깊숙이 있던 가스(주로 H2O·H2)가 표면 쪽으로 새로 확산되어
// 나오기 시작하는데, 그 확산이 표면까지 도달해 배기되는 데 시간이 걸리기 때문에 가열이 끝난
// 뒤에도 대략 하루(기본 24시간) 정도는 압력이 계속 나빠지다가, 그 이후 새로 나온 가스가 다
// 빠지면서 비로소 개선되기 시작합니다. 이 "새로 풀려나는 가스 뭉치"를 가열 시작 시점부터의
// 경과시간에 대한 종형(rise-then-decay) 곡선으로 근사합니다 — 자세한 식은
// bulkDiffusionBumpShape() 참고. 정점 시각·크기·감쇠 시정수는 VACUUM_MODEL_PARAMETERS에 있습니다.

// ---------------------------------------------------------------------------
// 전 공정 시뮬레이션 적분 설정 (simulateFullVacuumProcess) — 물리/수치 근거 있음, 고정
// ---------------------------------------------------------------------------
// 압력은 V·dP/dt = Q − S(P)·P 를 암시적 오일러로 적분합니다(매 스텝 S(P)를 새 압력으로 자기
// 일관되게 풂 — "직전 압력 기준 배수" 한 스텝 지연에서 생기던 지그재그 제거).
export const SIMULATION_TIME_STEP_HOURS = 0.02;
// 화면/결과용 기록 간격(적분은 위 스텝으로 하고, 이 간격마다 + 단계 경계에 기록).
export const SIMULATION_OUTPUT_INTERVAL_HOURS = 0.1;

// 이온펌프 배기속도의 압력 의존성(정격 대비 비율, N2 기준 일반적인 다이오드형 카탈로그
// 곡선 모양의 근사). 1e-6~1e-5 Torr 부근에서 정격, UHV로 갈수록 줄어듭니다.
// [압력(Torr), 정격 대비 비율] — 사이 값은 log(P) 기준 선형 보간, 범위 밖은 양 끝값 유지.
export const ION_PUMP_SPEED_VS_PRESSURE = [
  [1e-11, 0.45],
  [1e-10, 0.55],
  [1e-9, 0.65],
  [1e-8, 0.8],
  [1e-7, 0.95],
  [1e-6, 1.0],
  [1e-5, 1.0],
  [1e-4, 0.85],
];

// ===========================================================================
// ⭐ 모델 파라미터 (현장 로그 피팅 대상) — 근거가 약한 경험 상수를 전부 여기 한곳에 모읍니다.
// ===========================================================================
// 각 항목: { low, nominal, high, pessimistic, unit, label, basis }
//  - nominal: 기본 시뮬레이션 값
//  - low/high: 근거가 부족해 그럴 법한 범위. 결과는 낙관/기준/비관 3개 세트로 돌려 범위로 표시
//  - pessimistic: "high" 또는 "low" — 압력이 더 나쁘게 나오는 쪽(비관 세트에 쓰는 쪽)
//  - basis: 값의 출처/근거 상태. "추정"은 현장 베이크아웃 압력·온도 로그로 피팅해 바꿀 값입니다.
// low === high 인 항목은 범위 계산에서 고정(피팅 대상이지만 현재는 단일값).
// 피팅 시: 현장 로그(시간별 압력·벽온도)를 같은 조건으로 시뮬레이션해 nominal을 맞추고, 오차 폭으로
// low/high를 좁히면 됩니다(fitting 결과는 resolveModelParameters(..., overrides)로도 주입 가능).
export const VACUUM_MODEL_PARAMETERS = {
  bulkBumpPeakHours: {
    low: 16, nominal: 24, high: 32, pessimistic: "high", unit: "h",
    label: "벌크 확산 버블 정점 시각(가열 시작 기준)", basis: "추정(실무 감각 '하루쯤 나빠지다 좋아짐')",
  },
  bulkBumpScale: {
    low: 4, nominal: 8, high: 16, pessimistic: "high", unit: "배",
    label: "버블 정점 크기(q1 × 온도가속 초과분 대비)", basis: "추정",
  },
  bulkBumpFallTauHours: {
    low: 5, nominal: 10, high: 20, pessimistic: "high", unit: "h",
    label: "버블 정점 이후 감쇠 시정수", basis: "추정(2h는 유지 중 급락을 만들어 폐기)",
  },
  ionConditioningInitialFraction: {
    low: 0.3, nominal: 0.5, high: 0.8, pessimistic: "low", unit: "",
    label: "이온펌프 기동 직후 배기속도 비율(컨디셔닝 시작값)", basis: "추정",
  },
  ionConditioningTauHours: {
    low: 2, nominal: 6, high: 12, pessimistic: "high", unit: "h",
    label: "이온펌프 컨디셔닝 시정수", basis: "추정",
  },
  coolingJacketTauFraction: {
    low: 1 / 6, nominal: 1 / 4, high: 1 / 3, pessimistic: "high", unit: "× 냉각시간",
    label: "냉각 재킷 온도 시정수", basis: "추정(2단 지연 구조는 물리 근거, 값은 미측정)",
  },
  coolingWallTauFraction: {
    low: 1 / 12, nominal: 1 / 8, high: 1 / 6, pessimistic: "high", unit: "× 냉각시간",
    label: "냉각 챔버 벽 온도 시정수", basis: "추정(2단 지연 구조는 물리 근거, 값은 미측정)",
  },
  turboValveRampHours: {
    low: 0.05, nominal: 0.25, high: 1, pessimistic: "low", unit: "h",
    label: "터보 게이트밸브 닫힘 램프", basis: "추정(조작 방식에 따라 다름)",
  },
  outgassingFloorScale: {
    low: 1, nominal: 1, high: 1, pessimistic: "high", unit: "배",
    label: "베이크 후 바닥 탈기율 배수(OUTGASSING_FLOOR_RATES에 곱함)",
    basis: "고정(피팅 대상) — 최종압을 가장 크게 좌우. PAL 304L 실측(~1e-12 Torr·L/s/cm²) 대비 현재 스테인리스 2e-12",
  },
  turboH2ReferenceTorr: {
    low: 1e-6, nominal: 1e-6, high: 1e-6, pessimistic: "high", unit: "Torr",
    label: "터보 H2 압축비 한계 기준압", basis: "경험값(고정, 피팅 대상)",
  },
  ionStartupOutgassingC: {
    low: 3e-9, nominal: 3e-9, high: 3e-9, pessimistic: "high", unit: "Torr·L/s per L/s",
    label: "이온펌프 자체 초기 아웃게싱 계수 c", basis: "경험값(고정, 피팅 대상)",
  },
  ionStartupOutgassingN: {
    low: 2, nominal: 2, high: 2, pessimistic: "low", unit: "",
    label: "이온펌프 자체 초기 아웃게싱 감쇠 지수 n", basis: "경험값(고정, 피팅 대상)",
  },
};

// 배이킹 완료 후 잔류 아웃게싱 감소 배수 (120°C/48h 기준 대략치, 경험적 근사).
export const BAKING_REFERENCE_DOSE_HOURS_AT_120C = 48;
export const BAKING_MAX_REDUCTION_FACTOR = 200;

export const LEAK_RATE_BY_SEAL = {
  cf_metal_gasket: { label: "CF 플랜지 (구리 개스킷)", torrLps: 1e-11 },
  kf_viton_oring: { label: "KF 클램프 (Viton O-ring)", torrLps: 1e-9 },
  iso_oring: { label: "ISO (O-ring)", torrLps: 1e-8 },
};

export const BAKING_PRESETS = {
  standard_120_48h: {
    label: "표준 (120°C, 48h)",
    heating: { startTemp: 25, targetTemp: 120, duration: 5 },
    holding: { temperature: 120, duration: 48 },
    cooling: { targetTemp: 24, duration: 24 },
  },
  quick_100_24h: {
    label: "빠른 (100°C, 24h)",
    heating: { startTemp: 25, targetTemp: 100, duration: 3 },
    holding: { temperature: 100, duration: 24 },
    cooling: { targetTemp: 24, duration: 24 },
  },
  intensive_150_72h: {
    label: "강화 (150°C, 72h)",
    heating: { startTemp: 25, targetTemp: 150, duration: 6 },
    holding: { temperature: 150, duration: 72 },
    cooling: { targetTemp: 24, duration: 24 },
  },
};

export const SCOPE_MODE_OPTIONS = [
  { value: "chamber_only", label: "챔버 단독" },
  { value: "beamline_segment", label: "빔라인 연장 (길이 입력, 0~24m 참고)" },
];

export const BEAMLINE_MAX_REFERENCE_LENGTH_M = 24;

export const SEAL_TYPE_OPTIONS = Object.entries(LEAK_RATE_BY_SEAL).map(([key, value]) => ({
  key,
  label: value.label,
}));

export const OUTGASSING_MATERIAL_OPTIONS = Object.entries(OUTGASSING_BASE_RATES).map(([key, value]) => ({
  key,
  label: value.label,
}));
