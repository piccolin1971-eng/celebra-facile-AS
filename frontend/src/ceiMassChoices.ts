/** Tipi e etichette per le scelte messa CEI (notte/aurora, feria/vigilia, Messa N). */
import type { CelebrationMode } from "./massSession";
import { isVigilOrVespertineMass } from "./liturgicalColorUtils";
export type CeiMassChoice = {
  mode: CelebrationMode;
  formula: number;
};

export type CeiMassChoiceOption = {
  mode: CelebrationMode;
  formula: number;
  title: string;
  shortLabel: string;
  entranceAntiphon: string;
};

export function ceiMassChoiceKey(c: CeiMassChoice): string {
  return `${c.mode}:${c.formula}`;
}

export function parseCeiMassChoiceKey(raw: string): CeiMassChoice | null {
  const m = (raw || "").match(/^(calendar_day|vigil_proper|solemnity_day|sunday_day):(\d+)$/);
  if (!m) return null;
  const formula = Number(m[2]);
  if (!Number.isFinite(formula) || formula < 1) return null;
  return { mode: m[1] as CelebrationMode, formula: Math.floor(formula) };
}

export function choicesEqual(a: CeiMassChoice, b: CeiMassChoice): boolean {
  return a.mode === b.mode && a.formula === b.formula;
}

export function shortLabelFromCeiMassTitle(title: string): string {
  const t = (title || "").replace(/\s+/g, " ").trim();
  const slot = t.match(/\(MESSA\s+([^)]+)\)/i)?.[1]?.trim();
  if (slot) {
    if (/^\d+$/i.test(slot)) return `Messa ${slot}`;
    if (/^NELLA\s+NOTTE$/i.test(slot)) return "Nella notte";
    if (/^DELL['']AURORA$/i.test(slot)) return "All’aurora";
    if (/^DEL\s+GIORNO$/i.test(slot)) return "Del giorno";
    if (/^DEL\s+MATTINO$/i.test(slot)) return "Messa del mattino";
    if (/VESPERTINA/i.test(slot)) return "Vespertina nella vigilia";
    return slot.charAt(0).toUpperCase() + slot.slice(1).toLowerCase();
  }
  if (/\bferia\b/i.test(t)) return "Feria del giorno";
  if (isVigilOrVespertineMass(t)) return "Vespertina nella vigilia";
  return t.length > 48 ? `${t.slice(0, 45)}…` : t;
}