import AsyncStorage from "@react-native-async-storage/async-storage";
import type { CeiMassFormula } from "./liturgyScraper";
import type { CelebrationMode } from "./massSession";
import {
  ceiMassChoiceKey,
  choicesEqual,
  parseCeiMassChoiceKey,
  type CeiMassChoice,
} from "./ceiMassChoices";

const KEY = "@cei_mass_formula_v1";
const CHOICE_KEY = "@cei_mass_choice_v1";

export function parseCeiMassFormula(raw: unknown): CeiMassFormula {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.floor(n);
}

async function readAll(): Promise<Record<string, CeiMassFormula>> {
  try {
    const raw = await AsyncStorage.getItem(KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Record<string, CeiMassFormula> = {};
    for (const [k, v] of Object.entries(parsed)) {
      out[k] = parseCeiMassFormula(v);
    }
    return out;
  } catch {
    return {};
  }
}

async function readChoices(): Promise<Record<string, string>> {
  try {
    const raw = await AsyncStorage.getItem(CHOICE_KEY);
    if (!raw) return {};
    return JSON.parse(raw) as Record<string, string>;
  } catch {
    return {};
  }
}

export async function getPreferredCeiMassFormula(dateISO: string): Promise<CeiMassFormula> {
  const choice = await getPreferredCeiMassChoice(dateISO);
  return choice.formula;
}

export async function getPreferredCeiMassChoice(dateISO: string): Promise<CeiMassChoice> {
  const choices = await readChoices();
  const fromChoice = parseCeiMassChoiceKey(choices[dateISO] || "");
  if (fromChoice) return fromChoice;
  const legacy = await readAll();
  const formula = legacy[dateISO] ?? 1;
  return { mode: "calendar_day", formula };
}

export async function setPreferredCeiMassChoice(
  dateISO: string,
  choice: CeiMassChoice,
): Promise<void> {
  const choices = await readChoices();
  if (choice.mode === "calendar_day" && choice.formula === 1) {
    delete choices[dateISO];
  } else {
    choices[dateISO] = ceiMassChoiceKey(choice);
  }
  await AsyncStorage.setItem(CHOICE_KEY, JSON.stringify(choices));

  const all = await readAll();
  if (choice.mode === "calendar_day") {
    if (choice.formula === 1) delete all[dateISO];
    else all[dateISO] = choice.formula;
  } else {
    delete all[dateISO];
  }
  await AsyncStorage.setItem(KEY, JSON.stringify(all));
}

export async function setPreferredCeiMassFormula(
  dateISO: string,
  formula: CeiMassFormula,
): Promise<void> {
  const cur = await getPreferredCeiMassChoice(dateISO);
  await setPreferredCeiMassChoice(dateISO, { ...cur, formula });
}

export function matchPreferredChoice(
  options: Array<{ mode: CelebrationMode; formula: CeiMassFormula }>,
  preferred: CeiMassChoice,
): CeiMassChoice {
  const hit = options.find((o) => choicesEqual(o, preferred));
  if (hit) return { mode: hit.mode, formula: hit.formula };
  return { mode: options[0].mode, formula: options[0].formula };
}