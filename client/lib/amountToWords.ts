const NUMBER_WORDS = ["Zero", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"];
const TENS_WORDS = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];
const INDIAN_NUMBER_SCALES = [
  { value: 10_000_000, label: "Crore" },
  { value: 100_000, label: "Lakh" },
  { value: 1_000, label: "Thousand" },
];

function numberBelowHundredWords(value: number) {
  if (value < 20) return NUMBER_WORDS[value];
  return `${TENS_WORDS[Math.floor(value / 10)]}${value % 10 ? ` ${NUMBER_WORDS[value % 10]}` : ""}`;
}

function numberToIndianWords(value: number): string {
  if (value < 100) return numberBelowHundredWords(value);
  if (value < 1_000) {
    const remainder = value % 100;
    return `${NUMBER_WORDS[Math.floor(value / 100)]} Hundred${remainder ? ` ${numberToIndianWords(remainder)}` : ""}`;
  }

  const scale = INDIAN_NUMBER_SCALES.find(({ value: scaleValue }) => value >= scaleValue);
  if (!scale) return numberBelowHundredWords(value);

  const quotient = Math.floor(value / scale.value);
  const remainder = value % scale.value;
  return `${numberToIndianWords(quotient)} ${scale.label}${remainder ? ` ${numberToIndianWords(remainder)}` : ""}`;
}

export function amountToWords(value: string) {
  const normalized = value.replace(/,/g, "").trim();
  if (!/^\d+(?:\.\d{0,2})?$/.test(normalized)) return "";

  const [rupeesPart, paisePart] = normalized.split(".");
  const rupees = Number(rupeesPart);
  if (!Number.isSafeInteger(rupees)) return "";

  const paise = paisePart ? Number(paisePart.padEnd(2, "0")) : 0;
  const rupeeWords = `${numberToIndianWords(rupees)} Rupees`;
  return paise ? `${rupeeWords} and ${numberToIndianWords(paise)} Paise Only` : `${rupeeWords} Only`;
}
