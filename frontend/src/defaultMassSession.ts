/**
 * Sessione liturgica di default (Gloria/Credo/prefazio/PE II, ecc.)
 * allineata a «Scegli la liturgia» quando non c'è ancora una preparazione.
 */
import { api, type Liturgy, type Preface, type SolemnBlessing } from "./api";
import { liturgyTitleForMode } from "./celebrationModeLabels";
import { getMassToggleDefaults } from "./massToggleDefaults";
import {
  loadSession,
  saveSession,
  loadOptionalSaintSession,
  saveOptionalSaintSession,
  type CelebrationMode,
  type MassSession,
  DEFAULT_CONGEDO_ID,
} from "./massSession";
import { suggestPrayerForLiturgy } from "./orazionale";
import { getLiturgicalSeasonKey, getSuggestedPrefacesForLiturgy } from "./prefaceUtils";
import {
  getMassEveningChoiceContextForISO,
  type MassEveningChoiceContext,
} from "./massEveningContext";

export const DEFAULT_PRAYER_ID = "pe2";

export function buildDefaultMassSession(args: {
  liturgy: Liturgy;
  mode: CelebrationMode;
  prefaces: Preface[];
  solemnBlessings: SolemnBlessing[];
  eveningCtx: MassEveningChoiceContext | null;
}): MassSession {
  const { liturgy, mode, prefaces, solemnBlessings, eveningCtx } = args;
  const seasonKey = getLiturgicalSeasonKey(liturgy?.season?.season || "");
  const penitentialSeason = seasonKey === "passione" ? "quaresima" : seasonKey;
  const suggested = getSuggestedPrefacesForLiturgy(prefaces, liturgy);
  const preface = suggested[0] || prefaces[0];
  const toggleDefaults = getMassToggleDefaults(liturgy);
  const suggestedOrId = suggestPrayerForLiturgy(liturgy);
  const seasBless =
    solemnBlessings.find((b) => b.id === seasonKey) ||
    solemnBlessings.find((b) => b.season === seasonKey);
  const liturgyTitle = liturgyTitleForMode(mode, liturgy.title || "", eveningCtx);

  return {
    celebrationMode: mode,
    liturgyKind: "calendar",
    liturgyTitle,
    prepSource: "subito",
    showGloria: toggleDefaults.showGloria,
    showCredo: toggleDefaults.showCredo,
    showOrazionalePray: toggleDefaults.showOrazionalePray,
    selectedOrazionaleId: suggestedOrId,
    selectedPrefaceId: preface?.id,
    selectedPrayerId: DEFAULT_PRAYER_ID,
    benedizioneId: "A",
    congedoId: seasonKey === "pasqua" ? "pasqua_alleluia" : DEFAULT_CONGEDO_ID,
    acclamationId: "A",
    padreNostroIntroId: "I",
    useSolemnBlessing: false,
    solemnBlessingId: seasBless?.id,
    penitentialForm: "A",
    penitentialSeason,
    selectedCredoId: "niceno",
    orateFratresId: "A",
    peSelections: {},
    useOrazionePopolo: false,
    useSaintProperReadings: false,
  };
}

/** Se manca una sessione per data+modo (o è di un'altra celebrazione), la crea con i default
 *  del giorno (prepSource: subito). Altrimenti prefazio/PE già scelti restano. */
export async function ensureQuickCelebrateSession(
  dateISO: string,
  mode: CelebrationMode,
  massFormula: import("./liturgyScraper").CeiMassFormula = 1,
): Promise<MassSession> {
  const [lit, pr, bless] = await Promise.all([
    api.liturgyForDate(dateISO, mode, massFormula),
    api.prefaces(),
    api.solemnBlessings(),
  ]);
  const session = buildDefaultMassSession({
    liturgy: lit,
    mode,
    prefaces: pr.prefaces,
    solemnBlessings: bless.blessings || [],
    eveningCtx: getMassEveningChoiceContextForISO(dateISO),
  });
  // Stessa celebrazione: le scelte già fatte (prefazio, PE, congedo…) restano.
  // Se il titolo è cambiato, la sessione salvata è vecchia e si rifà.
  const existing = await loadSession(dateISO, mode, massFormula);
  if (existing && existing.liturgyTitle === session.liturgyTitle) return existing;

  const withFormula: MassSession = {
    ...session,
    prepSource: "subito",
    ...(mode === "calendar_day" && massFormula !== 1
      ? { ceiMassFormula: massFormula }
      : {}),
  };
  await saveSession(dateISO, mode, withFormula, massFormula);
  return withFormula;
}

export async function ensureQuickCelebrateOptionalSaintSession(
  dateISO: string,
  saintId: string,
): Promise<MassSession> {
  const existing = await loadOptionalSaintSession(dateISO, saintId);
  if (existing) return existing;

  const [lit, pr, bless] = await Promise.all([
    api.liturgyForOptionalSaint(dateISO, saintId),
    api.prefaces(),
    api.solemnBlessings(),
  ]);
  const session = buildDefaultMassSession({
    liturgy: lit,
    mode: "calendar_day",
    prefaces: pr.prefaces,
    solemnBlessings: bless.blessings || [],
    eveningCtx: getMassEveningChoiceContextForISO(dateISO),
  });
  const withKind: MassSession = {
    ...session,
    liturgyKind: "optional_saint",
    optionalSaintId: saintId,
    liturgyTitle: lit.title || session.liturgyTitle,
  };
  await saveOptionalSaintSession(dateISO, saintId, withKind);
  return withKind;
}
