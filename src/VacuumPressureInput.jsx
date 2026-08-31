// 진공압력은 항상 "계수 × 10^지수" 꼴(예: 1e-9)로 다루는데, 매번 "1e-9" 같은 지수 표기를
// 직접 타이핑하게 하면 오타가 나기 쉽습니다. 숫자(계수)와 자릿수(지수)를 따로 입력받아 값을
// 합성하는 방식으로 바꿔, "1"을 넣고 "10⁻⁹"을 고르는 식으로 더 실수하기 쉽게 만듭니다.
import { useState } from "react";

const EXPONENT_OPTIONS = [-3, -4, -5, -6, -7, -8, -9, -10, -11, -12, -13];

const SUPERSCRIPT_DIGITS = { "-": "⁻", 0: "⁰", 1: "¹", 2: "²", 3: "³", 4: "⁴", 5: "⁵", 6: "⁶", 7: "⁷", 8: "⁸", 9: "⁹" };

function toSuperscript(exponent) {
  return String(exponent)
    .split("")
    .map((ch) => SUPERSCRIPT_DIGITS[ch] ?? ch)
    .join("");
}

// n.toExponential()로 파싱하면 부동소수점 log10 오차(예: log10(1e-9)가 -8.999999...로 나와
// 지수가 한 칸 어긋나는 문제) 없이 정확한 계수/지수를 얻을 수 있습니다.
function decompose(value, fallbackExponent) {
  const n = Number(value);
  if (value === "" || value == null || !Number.isFinite(n) || n === 0) {
    return { mantissa: "", exponent: fallbackExponent };
  }
  const [mantissaStr, expStr] = n.toExponential().split("e");
  return { mantissa: Number(mantissaStr), exponent: Number(expStr) };
}

export default function VacuumPressureInput({ value, onChange, defaultExponent = -9, mantissaPlaceholder = "예: 1" }) {
  const initial = decompose(value, defaultExponent);
  const [mantissa, setMantissa] = useState(initial.mantissa);
  const [exponent, setExponent] = useState(initial.exponent);

  function emit(nextMantissa, nextExponent) {
    if (nextMantissa === "" || nextMantissa == null) {
      onChange("");
      return;
    }
    onChange(Number(nextMantissa) * 10 ** Number(nextExponent));
  }

  return (
    <div className="vacuum-pressure-input">
      <input
        type="number"
        step="any"
        placeholder={mantissaPlaceholder}
        value={mantissa}
        onChange={(event) => {
          const next = event.target.value === "" ? "" : Number(event.target.value);
          setMantissa(next);
          emit(next, exponent);
        }}
      />
      <span className="vacuum-pressure-input__times">×</span>
      <select
        value={exponent}
        onChange={(event) => {
          const next = Number(event.target.value);
          setExponent(next);
          emit(mantissa, next);
        }}
      >
        {EXPONENT_OPTIONS.map((option) => (
          <option key={option} value={option}>
            10{toSuperscript(option)}
          </option>
        ))}
      </select>
      <span className="vacuum-pressure-input__unit">Torr</span>
    </div>
  );
}
