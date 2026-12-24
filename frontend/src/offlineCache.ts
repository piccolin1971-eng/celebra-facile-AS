/**
 * Cache offline per letture liturgiche.
 * Salva su AsyncStorage le letture scaricate, così l'app funziona anche senza rete.
 *
 * Struttura in AsyncStorage:
 *   messale_liturgy_v5_<YYYY-MM-DD>    → JSON della liturgia completa
 *   messale_liturgy_index              → array di date cached + timestamp
 *   messale_static_cache               → { order, fixedParts, prefaces, eucharisticPrayers,
 *                                          mysteryAcclamations, solemnBlessings, votiveMasses, timestamp }
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import { localDateStr } from "./dateUtils";
import type { CelebrationMode } from "./massSession";
import type { CeiMassFormula } from "./liturgyScraper";

const LITURGY_PREFIX = "messale_liturgy_v5_";
const LITURGY_PREFIX_LEGACY = "messale_liturgy_v4_";
const INDEX_KEY = "messale_liturgy_index";
const STATIC_KEY = "messale_static_cache";

function liturgyStorageKey(
  date: string,
  mode: CelebrationMode = "calendar_day",
  formula?: CeiMassFormula,
): string {
  if (mode === "calendar_day") {
    if (formula && formula !== 1) return `${LITURGY_PREFIX}${date}_m${formula}`;
    return `${LITURGY_PREFIX}${date}`;
  }
  return `${LITURGY_PREFIX}${date}_${mode}`;
}

function optionalSaintLiturgyStorageKey(date: string, saintId: string): string {
  return `${LITURGY_PREFIX}${date}_opt_${saintId}`;
}

function legacyLiturgyStorageKey(
  date: string,
  mode: CelebrationMode = "calendar_day",
  formula?: CeiMassFormula,
): string {
  if (mode === "calendar_day") {
    if (formula && formula !== 1) return `${LITURGY_PREFIX_LEGACY}${date}_m${formula}`;
    return `${LITURGY_PREFIX_LEGACY}${date}`;
  }
  return `${LITURGY_PREFIX_LEGACY}${date}_${mode}`;
}

export async function saveOptionalSaintLiturgy(
  date: string,
  saintId: string,
  data: any,
): Promise<void> {
  try {
    const key = optionalSaintLiturgyStorageKey(date, saintId);
    await AsyncStorage.setItem(key, JSON.stringify({ ...data, optionalSaintId: saintId }));
    const index = await getLiturgyIndex();
    const indexId = `${date}:opt:${saintId}`;
    const next = index.filter((e) => e.date !== indexId);
    next.push({
      date: indexId,
      cachedAt: Date.now(),
      title: data?.title,
      date_label: data?.date_label,
    });
    next.sort((a, b) => a.date.localeCompare(b.date));
    await AsyncStorage.setItem(INDEX_KEY, JSON.stringify(next));
  } catch (e) {
    console.log("saveOptionalSaintLiturgy error:", e);
  }
}

export async function loadOptionalSaintLiturgy(
  date: string,
  saintId: string,
): Promise<any | null> {
  try {
    const raw = await AsyncStorage.getItem(optionalSaintLiturgyStorageKey(date, saintId));
    if (!raw) return null;
    return JSON.parse(raw);
  } catch (e) {
    console.log("loadOptionalSaintLiturgy error:", e);
    return null;
  }
}

function massFormulaFromIndexTail(tail: string): CeiMassFormula | null {
  const m = tail.match(/^m(\d+)$/i);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n < 2) return null;
  return Math.floor(n);
}

/** Indice: `YYYY-MM-DD` oppure `YYYY-MM-DD:vigil_proper` → chiave AsyncStorage. */
function storageKeyFromIndexId(indexId: string): string {
  const colon = indexId.indexOf(":");
  if (colon < 0) return `${LITURGY_PREFIX}${indexId}`;
  const date = indexId.slice(0, colon);
  const tail = indexId.slice(colon + 1);
  const formula = massFormulaFromIndexTail(tail);
  if (formula != null) {
    return liturgyStorageKey(date, "calendar_day", formula);
  }
  const mode = tail as CelebrationMode;
  return liturgyStorageKey(date, mode || "calendar_day");
}

function datePartFromIndexId(indexId: string): string {
  const colon = indexId.indexOf(":");
  return colon < 0 ? indexId : indexId.slice(0, colon);
}

export type CachedLiturgyIndexEntry = {
  date: string;          // YYYY-MM-DD
  cachedAt: number;      // timestamp ms
  title?: string;
  date_label?: string;
};

export async function saveLiturgy(
  date: string,
  data: any,
  mode: CelebrationMode = "calendar_day",
  formula?: CeiMassFormula,
): Promise<void> {
  try {
    const key = liturgyStorageKey(date, mode, formula);
    const massFormula = formula && formula !== 1 ? formula : data?.ceiMassFormula;
    await AsyncStorage.setItem(
      key,
      JSON.stringify({
        ...data,
        celebrationMode: mode,
        ...(massFormula && massFormula !== 1 ? { ceiMassFormula: massFormula } : {}),
      }),
    );
    const index = await getLiturgyIndex();
    let indexId = mode === "calendar_day" ? date : `${date}:${mode}`;
    if (mode === "calendar_day" && formula && formula !== 1) {
      indexId = `${date}:m${formula}`;
    }
    const next = index.filter((e) => e.date !== indexId);
    next.push({
      date: indexId,
      cachedAt: Date.now(),
      title: data?.title,
      date_label: data?.date_label,
    });
    next.sort((a, b) => a.date.localeCompare(b.date));
    await AsyncStorage.setItem(INDEX_KEY, JSON.stringify(next));
  } catch (e) {
    console.log("saveLiturgy error:", e);
  }
}

export async function loadLiturgy(
  date: string,
  mode: CelebrationMode = "calendar_day",
  formula?: CeiMassFormula,
): Promise<any | null> {
  try {
    const key = liturgyStorageKey(date, mode, formula);
    let raw = await AsyncStorage.getItem(key);
    if (!raw) {
      raw = await AsyncStorage.getItem(legacyLiturgyStorageKey(date, mode, formula));
    }
    if (!raw) return null;
    return JSON.parse(raw);
  } catch (e) {
    console.log("loadLiturgy error:", e);
    return null;
  }
}

export async function getLiturgyIndex(): Promise<CachedLiturgyIndexEntry[]> {
  try {
    const raw = await AsyncStorage.getItem(INDEX_KEY);
    if (!raw) return [];
    return JSON.parse(raw);
  } catch {
    return [];
  }
}

/** Formule Messa N>1 presenti in cache per quella data (es. m2, m4). */
export async function listCachedMassFormulaNumbers(date: string): Promise<number[]> {
  const index = await getLiturgyIndex();
  const prefix = `${date}:m`;
  const out: number[] = [];
  for (const e of index) {
    if (!e.date.startsWith(prefix)) continue;
    const tail = e.date.slice(prefix.length);
    const n = Number(tail);
    if (n >= 2 && Number.isFinite(n)) out.push(Math.floor(n));
  }
  return [...new Set(out)].sort((a, b) => a - b);
}

export async function removeLiturgyEntry(
  date: string,
  mode: CelebrationMode = "calendar_day",
  formula?: CeiMassFormula,
): Promise<void> {
  try {
    let indexId = mode === "calendar_day" ? date : `${date}:${mode}`;
    if (mode === "calendar_day" && formula && formula !== 1) {
      indexId = `${date}:m${formula}`;
    }
    await AsyncStorage.removeItem(liturgyStorageKey(date, mode, formula));
    await AsyncStorage.removeItem(legacyLiturgyStorageKey(date, mode, formula));
    const index = await getLiturgyIndex();
    await AsyncStorage.setItem(
      INDEX_KEY,
      JSON.stringify(index.filter((e) => e.date !== indexId)),
    );
  } catch (e) {
    console.log("removeLiturgyEntry error:", e);
  }
}

export async function removeLiturgy(date: string): Promise<void> {
  try {
    await AsyncStorage.removeItem(storageKeyFromIndexId(date));
    // Rimuovi anche eventuali varianti di modalità per quella data.
    const index = await getLiturgyIndex();
    const next: CachedLiturgyIndexEntry[] = [];
    for (const e of index) {
      if (e.date === date || datePartFromIndexId(e.date) === date) {
        await AsyncStorage.removeItem(storageKeyFromIndexId(e.date));
        continue;
      }
      next.push(e);
    }
    await AsyncStorage.setItem(INDEX_KEY, JSON.stringify(next));
  } catch (e) {
    console.log("removeLiturgy error:", e);
  }
}

export async function clearAllLiturgies(): Promise<number> {
  const index = await getLiturgyIndex();
  let count = 0;
  for (const e of index) {
    await AsyncStorage.removeItem(storageKeyFromIndexId(e.date));
    count++;
  }
  await AsyncStorage.removeItem(INDEX_KEY);
  return count;
}

// ===== Pulizia automatica: rimuovi letture più vecchie di N giorni =====
export async function pruneOldLiturgies(keepDaysBack = 3): Promise<number> {
  const index = await getLiturgyIndex();
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const threshold = new Date(today);
  threshold.setDate(threshold.getDate() - keepDaysBack);
  const thresholdStr = localDateStr(threshold);

  let removed = 0;
  const next: CachedLiturgyIndexEntry[] = [];
  for (const e of index) {
    const day = datePartFromIndexId(e.date);
    if (day < thresholdStr) {
      await AsyncStorage.removeItem(storageKeyFromIndexId(e.date));
      removed++;
    } else {
      next.push(e);
    }
  }
  await AsyncStorage.setItem(INDEX_KEY, JSON.stringify(next));
  return removed;
}

// ===== Cache testi statici (ordinario, prefazi, preghiere ecc.) =====
export type StaticCacheBundle = {
  order?: any;
  fixedParts?: any;
  prefaces?: any;
  eucharisticPrayers?: any;
  mysteryAcclamations?: any;
  solemnBlessings?: any;
  votiveMasses?: any;
  timestamp?: number;
};

export async function loadStaticCache(): Promise<StaticCacheBundle | null> {
  try {
    const raw = await AsyncStorage.getItem(STATIC_KEY);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export async function saveStaticCache(partial: StaticCacheBundle): Promise<void> {
  try {
    const cur = (await loadStaticCache()) || {};
    const next = { ...cur, ...partial, timestamp: Date.now() };
    await AsyncStorage.setItem(STATIC_KEY, JSON.stringify(next));
  } catch (e) {
    console.log("saveStaticCache error:", e);
  }
}

// ===== Utility: elenco prossime N date =====
export function nextDates(days: number, startDate?: Date): string[] {
  const out: string[] = [];
  const d = startDate ? new Date(startDate) : new Date();
  d.setHours(0, 0, 0, 0);
  for (let i = 0; i < days; i++) {
    const c = new Date(d);
    c.setDate(c.getDate() + i);
    out.push(localDateStr(c));
  }
  return out;
}
