/**
 * Audit Celebra subito + letture CEI: 24/12/2026 – 15/01/2027.
 * Uso: npx tsx scripts/audit-celebra-period.ts [fromISO] [toISO]
 */
const Module = require("module");
const origRequire = Module.prototype.require;
const store = new Map<string, string>();
const AsyncStorage = {
  getItem: async (k: string) => store.get(k) ?? null,
  setItem: async (k: string, v: string) => void store.set(k, v),
  removeItem: async (k: string) => void store.delete(k),
};
Module.prototype.require = function (id: string) {
  if (id === "@react-native-async-storage/async-storage") {
    return { default: AsyncStorage, __esModule: true };
  }
  if (id === "react-native") {
    return { Platform: { OS: "android" } };
  }
  return origRequire.apply(this, arguments);
};
(globalThis as { __DEV__?: boolean }).__DEV__ = false;

function norm(x: string): string {
  return x
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "");
}

function stripSalmoLine(l: string): string {
  return l
    .replace(/^\s*(R\/?\.|℟\.?|oppure:?|forma breve:?)\s*/i, "")
    .replace(/\s*(R\/?\.|℟\.?)\s*$/i, "")
    .trim();
}

function displayReadingBody(text: string, type: string, reference: string): string {
  const { splitFormaBreve, reflowReadingWraps } = require("../src/liturgy/celebraSegments");
  const { parseReadingAlternativeBlock } = require("../src/liturgyScraper");
  const { long } = splitFormaBreve(text);
  const p = parseReadingAlternativeBlock(long, type);
  const cite = (reference || "").trim() || p.ref.trim();
  const body = (cite && !p.ref ? long : p.body).trim();
  return reflowReadingWraps(body);
}

async function main() {
  const { api } = require("../src/api");
  const { ensureQuickCelebrateSession, buildDefaultMassSession } = require("../src/defaultMassSession");
  const { buildSegments, preSplitSegments } = require("../src/liturgy/celebraSegments");
  const { getMassEveningChoiceContextForISO, availableEveningCelebrationModes } =
    require("../src/massEveningContext");
  const { getSuggestedPrefacesForLiturgy } = require("../src/prefaceUtils");
  const { suggestPrayerForLiturgy } = require("../src/orazionale");
  const { getMassToggleDefaults } = require("../src/massToggleDefaults");
  const { getLiturgicalSeasonKey } = require("../src/prefaceUtils");
  const { getLiturgicalSeason } = require("../src/liturgicalDates");
  const { addDays, localDateStr, parseLocalDate } = require("../src/dateUtils");
  const { saveSession } = require("../src/massSession");
  const { listCeiMassFormulaOptionsFromHtml, fetchCeiHtml } = require("../src/liturgyScraper");
  const { liturgyTitleForMode } = require("../src/celebrationModeLabels");

  const [fp, pr, pe, acc, bless] = await Promise.all([
    api.fixedParts(),
    api.prefaces(),
    api.eucharisticPrayers(),
    api.mysteryAcclamations(),
    api.solemnBlessings(),
  ]);

  const from = process.argv[2] || "2026-12-24";
  const to = process.argv[3] || "2027-01-15";
  const problems: { iso: string; mode: string; formula: number; issues: string[] }[] = [];
  let cases = 0;

  for (let d = parseLocalDate(from); localDateStr(d) <= to; d = addDays(d, 1)) {
    const iso = localDateStr(d);
    const eveningCtx = getMassEveningChoiceContextForISO(iso);
    const opts = await api.getCeiMassFormulaOptions(iso);
    const choices =
      opts.length >= 2
        ? opts.map((o: { mode: string; formula: number }) => ({
            mode: o.mode,
            formula: o.formula,
          }))
        : (eveningCtx ? availableEveningCelebrationModes(eveningCtx) : ["calendar_day"]).map(
            (mode: string) => ({ mode, formula: 1 }),
          );

    const html = await fetchCeiHtml(d);
    const ceiOpts = html ? listCeiMassFormulaOptionsFromHtml(html, d) : [];
    if (ceiOpts.length >= 2) {
      for (const o of ceiOpts) {
        if (!o.title?.trim()) {
          problems.push({
            iso,
            mode: o.mode,
            formula: o.formula,
            issues: ["opzione CEI senza titolo"],
          });
        }
      }
    }

    for (const c of choices) {
      cases += 1;
      const issues: string[] = [];
      try {
        const lit = await api.liturgyForDate(iso, c.mode, c.formula);
        const sessionDefaults = buildDefaultMassSession({
          liturgy: lit,
          mode: c.mode,
          prefaces: pr.prefaces,
          solemnBlessings: bless.blessings || [],
          eveningCtx: getMassEveningChoiceContextForISO(iso),
        });
        const session = await ensureQuickCelebrateSession(iso, c.mode, c.formula);
        const expectedTitle = liturgyTitleForMode(c.mode, lit.title || "", eveningCtx);
        if (session.liturgyTitle !== expectedTitle) {
          issues.push(`titolo sessione diverso: ${session.liturgyTitle}`);
        }

        const season = getLiturgicalSeason(parseLocalDate(lit.date || iso));
        if (iso >= "2027-01-11" && season.season !== "Tempo Ordinario") {
          issues.push(`stagione ${season.season}`);
        }
        if (iso >= "2026-12-25" && iso <= "2027-01-10" && c.mode === "calendar_day" && season.season !== "Natale") {
          issues.push(`stagione ${season.season}`);
        }

        const toggles = getMassToggleDefaults({ ...lit, celebrationMode: c.mode });
        const sugPref = getSuggestedPrefacesForLiturgy(pr.prefaces, { ...lit, celebrationMode: c.mode });
        const sugOr = suggestPrayerForLiturgy({ ...lit, celebrationMode: c.mode });
        if (session.selectedPrefaceId && sugPref[0] && session.selectedPrefaceId !== sugPref[0].id) {
          issues.push(
            `prefazio sessione ${session.selectedPrefaceId} != suggerito ${sugPref[0].id}`,
          );
        }
        if (
          sessionDefaults.selectedOrazionaleId &&
          sugOr &&
          sessionDefaults.selectedOrazionaleId !== sugOr &&
          !session.selectedOrazionaleId
        ) {
          issues.push(`orazionale atteso ${sugOr}`);
        }

        const by: Record<string, { text?: string; reference?: string; type: string }> = {};
        for (const r of lit.readings) by[r.type] = r;

        for (const t of [
          "antifona_ingresso",
          "colletta",
          "prima_lettura",
          "salmo",
          "acclamazione",
          "vangelo",
          "sulle_offerte",
          "antifona_comunione",
          "dopo_comunione",
        ]) {
          if (!by[t]?.text?.trim()) issues.push(`manca ${t}`);
        }

        for (const r of lit.readings) {
          if (["prima_lettura", "seconda_lettura", "vangelo"].includes(r.type)) {
            const body = displayReadingBody(r.text || "", r.type, r.reference || "");
            if (body && /^[a-zàèéìòù]/.test(body.trim())) {
              issues.push(`minuscola ${r.type}: ${body.slice(0, 35)}`);
            }
          }
        }

        const segs = preSplitSegments(
          buildSegments({
            liturgy: lit,
            fixedParts: fp.parts,
            prefaces: pr.prefaces,
            prayers: pe.prayers,
            acclamations: acc.acclamations,
            solemnBlessings: bless.blessings || [],
            prayersOverPeople: bless.prayersOverPeople || [],
            pasquaDismissal: bless.pasqua_dismissal,
            currentSeasonKey: getLiturgicalSeasonKey(lit.season?.season || ""),
            session,
          }),
        );
        const shown = norm(segs.map((s: { text?: string }) => s.text || "").join(" "));
        const salmo = by.salmo?.text;
        if (salmo) {
          for (const raw of salmo.split("\n")) {
            const line = stripSalmoLine(raw);
            if (norm(line).length < 14) continue;
            if (!shown.includes(norm(line))) {
              issues.push(`salmo: ${line.slice(0, 45)}`);
              break;
            }
          }
        }

        const md = iso.slice(5);
        if (md >= "12-29" && md <= "12-31" && c.mode === "calendar_day" && !toggles.showGloria) {
          issues.push("Gloria OFF ottava");
        }
        if (iso === "2026-12-24" && c.mode === "calendar_day") {
          const pf = pr.prefaces.find((p: { id: string }) => p.id === session.selectedPrefaceId);
          if (!pf?.id?.startsWith("dell_avvento_ii")) issues.push(`prefazio ${pf?.id}`);
        }
        if (iso <= "2027-01-05" && c.mode === "calendar_day") {
          const pf = pr.prefaces.find((p: { id: string }) => p.id === session.selectedPrefaceId);
          if (pf?.id?.startsWith("dell_epifania")) issues.push("prefazio Epifania troppo presto");
        }
        if (c.mode === "sunday_day" && iso === "2026-12-26") {
          const pf = pr.prefaces.find((p: { id: string }) => p.id === session.selectedPrefaceId);
          if (!pf?.id?.startsWith("di_natale")) issues.push(`sabato sera prefazio ${pf?.id}`);
        }

        await saveSession(iso, c.mode, { ...session, selectedPrayerId: "pe3" }, c.formula);
        const again = await ensureQuickCelebrateSession(iso, c.mode, c.formula);
        if (again.selectedPrayerId !== "pe3") issues.push("sovrascrive PE salvata");

        void lit;
      } catch (e: unknown) {
        issues.push(`ERRORE ${e instanceof Error ? e.message : String(e)}`);
      }
      if (issues.length) problems.push({ iso, mode: c.mode, formula: c.formula, issues });
    }
  }

  console.log(`Audit ${from} → ${to}: ${cases} celebrazioni, ${problems.length} con problemi`);
  for (const p of problems) {
    console.log(`  ${p.iso} [${p.mode}:${p.formula}] ${p.issues.join(" ; ")}`);
  }
  if (!problems.length) console.log("OK — nessun problema automatico.");
}

main();