import { addDays, localDateStr, parseLocalDate } from "../dateUtils";
import { getSolemnityCelebratedOnDate, getVigilEveContext } from "../vigilCatalog";
import type { OreHourId } from "./types";

const HOUR_FIXED: Record<Exclude<OreHourId, "vespri">, string> = {
  invitatorio: "Invitatorio",
  ufficio: "Ufficio delle letture",
  lodi: "Lodi mattutine",
  "ora-media": "Ora media",
  compieta: "Compieta",
};

export const INDEX_HOURS: OreHourId[] = [
  "invitatorio",
  "ufficio",
  "lodi",
  "ora-media",
  "vespri",
  "compieta",
];

export function isSolemnityVigilEvening(date: Date): boolean {
  return getVigilEveContext(date) != null;
}

/** Sera di sabato o vigilia di solennità: i Primi vespri appartengono al giorno dopo. */
export function isFirstVespersEve(date: Date, solemnityVigil = isSolemnityVigilEvening(date)): boolean {
  return solemnityVigil || date.getDay() === 6;
}

/** Giorno di calendario in cui si celebra la solennità (non la sera di vigilia). */
export function isSolemnityFeastDay(date: Date): boolean {
  return getSolemnityCelebratedOnDate(date) != null;
}

/**
 * Secondi vespri sul CEI: domenica; oppure il giorno festivo di una solennità feriale
 * (i Primi vespri della stessa solennità sono la sera prima).
 */
export function usesSecondVespersCei(date: Date, solemnityVigil = isSolemnityVigilEvening(date)): boolean {
  if (isFirstVespersEve(date, solemnityVigil)) return false;
  if (date.getDay() === 0) return true;
  return isSolemnityFeastDay(date);
}

export function vespersTitle(date: Date, solemnityVigil = isSolemnityVigilEvening(date)): string {
  if (isFirstVespersEve(date, solemnityVigil)) return "Primi vespri";
  if (usesSecondVespersCei(date, solemnityVigil)) return "Secondi vespri";
  return "Vespri";
}

export function hourTitle(
  hour: OreHourId,
  date: Date,
  solemnityVigil = isSolemnityVigilEvening(date),
): string {
  if (hour === "vespri") return vespersTitle(date, solemnityVigil);
  return HOUR_FIXED[hour];
}

/** Slug CEI: sabato/vigilia → primi; domenica o solennità feriale (giorno festivo) → secondi. */
export function vespersCeiSlug(date: Date, solemnityVigil = isSolemnityVigilEvening(date)): string {
  if (isFirstVespersEve(date, solemnityVigil)) return "primi-vespri";
  if (usesSecondVespersCei(date, solemnityVigil)) return "secondi-vespri";
  return "vespri";
}

export function complineCeiSlug(date: Date, solemnityVigil = isSolemnityVigilEvening(date)): string {
  if (isFirstVespersEve(date, solemnityVigil)) return "compieta-dopo-i-primi-vespri";
  if (usesSecondVespersCei(date, solemnityVigil)) return "compieta-dopo-i-secondi-vespri";
  return "compieta";
}

export function ceiHourSlug(hour: OreHourId, date: Date): string {
  if (hour === "invitatorio") return "invitatorio";
  if (hour === "ufficio") return "ufficio-delle-letture";
  if (hour === "lodi") return "lodi-mattutine";
  if (hour === "ora-media") return "ora-media";
  if (hour === "vespri") return vespersCeiSlug(date);
  return complineCeiSlug(date);
}

/**
 * Il CEI pubblica Primi vespri (e Compieta dopo i primi) sulla data del giorno
 * festivo (domenica/solennità), non sulla sera di calendario. Per sabato e
 * vigilia di solennità il fetch usa quindi il giorno successivo.
 */
export function ceiFetchDateISO(dateISO: string, hour: OreHourId): string {
  if (hour !== "vespri" && hour !== "compieta") return dateISO;
  const date = parseLocalDate(dateISO);
  if (!isFirstVespersEve(date)) return dateISO;
  return localDateStr(addDays(date, 1));
}