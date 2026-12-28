/**
 * Master audit V1 — checker Messa / Celebra.
 * Segmenti come in app: buildSegments + preSplitSegments (stesso controllo di audit-impaginazione).
 */
(globalThis as { __DEV__?: boolean }).__DEV__ = false;

import { buildSegments, preSplitSegments, type Segment } from "../../src/liturgy/celebraSegments";
import { buildDefaultMassSession } from "../../src/defaultMassSession";
import { getMassToggleDefaults } from "../../src/massToggleDefaults";
import { getLiturgicalSeasonKey } from "../../src/prefaceUtils";
import {
  getEucharisticPrayers,
  getFixedParts,
  getFullLiturgyByDateStr,
  getMysteryAcclamations,
  getPrefaces,
  getSolemnBlessings,
} from "../../src/localLiturgy";

export type AuditIssue = {
  scope: "ore" | "messa";
  date: string;
  code: string;
  detail: string;
  hour?: string;
};

const fixed = getFixedParts().parts;
const prefaces = getPrefaces().prefaces;
const prayers = getEucharisticPrayers().prayers;
const acclamations = getMysteryAcclamations().acclamations;
const blessings = getSolemnBlessings();

function issue(date: string, code: string, detail = ""): AuditIssue {
  return { scope: "messa", date, code, detail };
}

function hasTitle(segs: Segment[], re: RegExp): boolean {
  return segs.some(
    (s) =>
      (s.kind === "sectionTitle" || s.kind === "sectionTitleBreak" || s.kind === "readingTitle") &&
      re.test(s.text || ""),
  );
}

function sectionSlice(segs: Segment[], startRe: RegExp, endRe: RegExp): Segment[] {
  const start = segs.findIndex(
    (s) =>
      (s.kind === "sectionTitle" || s.kind === "sectionTitleBreak" || s.kind === "readingTitle") &&
      startRe.test(s.text || ""),
  );
  if (start < 0) return [];
  const rest = segs.slice(start + 1);
  const end = rest.findIndex(
    (s) =>
      (s.kind === "sectionTitle" || s.kind === "sectionTitleBreak" || s.kind === "readingTitle") &&
      endRe.test(s.text || ""),
  );
  return rest.slice(0, end < 0 ? rest.length : end);
}

function isSigla(line: string): boolean {
  return /^(?:[1-3]\s*)?[A-ZÈÉ][a-zèéì]{0,6}\.?\s*\d+[,.:]/.test(line.trim());
}

function checkMass(
  iso: string,
  segs: Segment[],
  toggles: { showGloria: boolean; showCredo: boolean; showOrazionalePray: boolean },
  prayerId: string | undefined,
  liturgyReadings?: Array<{ type?: string; text?: string }>,
): AuditIssue[] {
  const issues: AuditIssue[] = [];
  const push = (code: string, detail = "") => issues.push(issue(iso, code, detail));

  if (!segs.length) {
    push("MESSA_VUOTA");
    return issues;
  }

  const gloria = hasTitle(segs, /^Gloria$/);
  const credo = hasTitle(segs, /Professione di Fede/);
  const fedeli = hasTitle(segs, /Preghiera dei Fedeli/);
  if (toggles.showGloria !== gloria) push(gloria ? "GLORIA_INDEBITA" : "GLORIA_ASSENTE");
  if (toggles.showCredo !== credo) push(credo ? "CREDO_INDEBITO" : "CREDO_ASSENTE");
  if (toggles.showOrazionalePray !== fedeli) push(fedeli ? "FEDELI_INDEBITI" : "FEDELI_ASSENTI");
  if (toggles.showOrazionalePray && !prayerId) push("FEDELI_SENZA_TESTO");

  const hasIng = !!liturgyReadings?.find((r) => r.type === "antifona_ingresso" && (r.text || "").trim());
  const hasCom = !!liturgyReadings?.find((r) => r.type === "antifona_comunione" && (r.text || "").trim());
  const antIng = segs.some((s) => s.kind === "antifonaTitle" && /ingresso/i.test(s.text || ""));
  const antCom = segs.some((s) => s.kind === "antifonaTitle" && /comunione/i.test(s.text || ""));
  const antBody = segs.filter((s) => s.kind === "antifona");
  if (hasIng && !antIng) push("ANTIFONA_INGRESSO_ASSENTE");
  if (hasCom && !antCom) push("ANTIFONA_COMUNIONE_ASSENTE");
  if ((antIng || antCom) && antBody.length === 0) push("ANTIFONA_SENZA_CORPO");

  const pnIdx = segs.findIndex(
    (s) => (s.kind === "sectionTitle" || s.kind === "sectionTitleBreak") && /Padre Nostro/i.test(s.text || ""),
  );
  if (pnIdx >= 0) {
    const paterIdx = segs.findIndex(
      (s, i) => i > pnIdx && s.kind === "normal" && /^Padre nostro/i.test(s.text || ""),
    );
    const embIdx = segs.findIndex(
      (s, i) => i > pnIdx && (s.kind === "celebrante" || s.kind === "normal") && /^Liberaci/i.test(s.text || ""),
    );
    if (paterIdx >= 0 && embIdx > paterIdx) {
      const between = segs.slice(paterIdx + 1, embIdx);
      if (!between.some((s) => s.kind === "spacer")) push("PADRE_NOSTRO_SENZA_SPAZIO");
    }
  }

  if (gloria) {
    const body = sectionSlice(segs, /^Gloria$/, /Colletta|Liturgia della Parola/);
    const blob = body.map((s) => s.text).join("\n");
    if (!/Gloria a Dio/i.test(blob)) push("GLORIA_SENZA_TESTO");
  }
  if (credo) {
    const body = sectionSlice(segs, /Professione di Fede/, /Preghiera dei Fedeli|Presentazione/);
    if (!/Credo in/i.test(body.map((s) => s.text).join("\n"))) push("CREDO_SENZA_TESTO");
  }

  for (const title of [
    "Riti di Introduzione",
    "Atto Penitenziale",
    "Colletta",
    "Liturgia della Parola",
    "Presentazione dei Doni",
    "Sulle offerte",
    "Prefazio",
    "Preghiera Eucaristica",
    "Padre Nostro",
    "Comunione",
    "Dopo la Comunione",
    "Riti di Conclusione",
  ]) {
    if (!hasTitle(segs, new RegExp(title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"))) {
      push("MANCA_SEZIONE", title);
    }
  }

  const colletta = sectionSlice(segs, /^Colletta$/, /Liturgia della Parola/);
  if (colletta.filter((s) => s.kind !== "spacer" && s.text.trim()).length === 0) push("COLLETTA_VUOTA");

  const dopo = sectionSlice(segs, /Dopo la Comunione/, /Riti di Conclusione/);
  if (dopo.filter((s) => /normal|celebrante|assemblea/.test(s.kind) && s.text.trim()).length === 0) {
    push("DOPO_COMUNIONE_VUOTO");
  }

  const pref = sectionSlice(segs, /^Prefazio$/, /Preghiera Eucaristica/);
  if (!pref.some((s) => s.kind === "celebrante" || s.kind === "assemblea" || s.kind === "normal")) {
    push("PREFAZIO_VUOTO");
  }

  const pe = sectionSlice(segs, /Preghiera Eucaristica/, /Padre Nostro/);
  const peText = pe
    .filter((s) => s.kind === "peText" || s.kind === "normal" || s.kind === "celebrante")
    .map((s) => s.text)
    .join("\n");
  if (peText.length < 80) push("PE_CORTA", String(peText.length));

  let buf: Segment[] = [];
  const flushPage = () => {
    const meaningful = buf.filter(
      (s) => s.kind !== "spacer" && s.kind !== "kindleBreak" && (s.text || "").trim(),
    );
    if (
      meaningful.length > 0 &&
      meaningful.every(
        (s) =>
          s.kind === "sectionTitle" ||
          s.kind === "sectionTitleBreak" ||
          s.kind === "readingTitle" ||
          s.kind === "peTitle",
      )
    ) {
      push("PAGINA_SOLO_TITOLO", meaningful.map((s) => s.text).join(" / "));
    }
    buf = [];
  };
  for (const s of segs) {
    if (s.kind === "sectionTitleBreak" && buf.length) {
      flushPage();
      buf = [s];
    } else buf.push(s);
  }
  flushPage();

  let run = 0;
  let runSample = "";
  const flushRun = () => {
    if (run >= 4) push("FEDELI_SPEZZATE", `${run} righe: ${runSample}`);
    run = 0;
    runSample = "";
  };
  for (const s of segs) {
    if (s.kind === "preghieraFedeli" && !(s.text || "").includes("\n")) {
      run += 1;
      if (!runSample) runSample = (s.text || "").slice(0, 60);
    } else flushRun();
    if (s.kind === "preghieraFedeli" && /Preghiamo[\s\S]{0,30}R\/?\.[\s\S]*\n\s*Per /i.test(s.text || "")) {
      push("FEDELI_ATTACCATE", (s.text || "").slice(0, 80));
    }
  }
  flushRun();

  if (fedeli) {
    const blocks = segs.filter((s) => s.kind === "preghieraFedeli");
    if (blocks.length < 2) push("FEDELI_POCHE", String(blocks.length));
    const withR = blocks.filter((s) => /R\/?\.|R\./.test(s.text || "")).length;
    if (withR < 2) push("FEDELI_SENZA_R", String(withR));
  }

  const readingNames = ["Prima Lettura", "Seconda Lettura", "Vangelo"];
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    if (s.kind !== "readingTitle" || !readingNames.includes(s.text)) continue;
    const chunk: Segment[] = [];
    for (let j = i + 1; j < segs.length; j++) {
      const n = segs[j];
      if (n.kind === "readingTitle" || n.kind === "sectionTitle" || n.kind === "sectionTitleBreak") break;
      chunk.push(n);
    }
    let mainChunk: Segment[] = [];
    for (const c of chunk) {
      if (c.kind === "rubric" && /^oppure\s*:?\s*$/i.test((c.text || "").trim())) break;
      if (c.kind === "readingRef" && c.text === "Forma breve") break;
      mainChunk.push(c);
    }
    const subs = mainChunk.filter((c) => c.kind === "readingSubtitle");
    const sub = subs[0];
    if (subs.length > 1) {
      push(
        "SOTTOTITOLO_DOPPIO",
        `${s.text}: ${subs.length}× ${(subs[0].text || "").replace(/\s+/g, " ").trim().slice(0, 72)}`,
      );
    }
    const ref = chunk.find((c) => c.kind === "readingRef" && c.text !== "Forma breve");
    if (!sub) push("SENZA_SOTTOTITOLO", s.text);
    if (!ref) push("SENZA_CITAZIONE", s.text);
    else if (!/\([^)]+\d/.test(ref.text)) push("CITAZIONE_SENZA_SIGLA", `${s.text}: ${ref.text}`);
    const firstNormal = chunk.find((c) => c.kind === "normal");
    if (firstNormal && isSigla(firstNormal.text)) push("SIGLA_NEL_TESTO", `${s.text}: ${firstNormal.text}`);
    const forma = chunk.findIndex((c) => c.kind === "readingRef" && c.text === "Forma breve");
    if (forma >= 0) {
      const after = chunk.slice(forma + 1);
      if (!after.some((c) => c.kind === "readingSubtitle")) push("FORMA_BREVE_SENZA_SOTTOTITOLO", s.text);
      const cite = after.find((c) => c.kind === "readingRef");
      if (!cite || !/\([^)]+\d/.test(cite.text)) {
        push("FORMA_BREVE_CITAZIONE", s.text + (cite ? `: ${cite.text}` : ""));
      }
    }
    const normals = chunk.filter((c) => c.kind === "normal").map((c) => c.text.trim());
    for (let k = 1; k < normals.length; k++) {
      const prev = normals[k - 1];
      const line = normals[k];
      if (prev.length >= 60 && !/[.!?…:;»"”']$/.test(prev) && /^[a-zàèéìòù]/.test(line) && line.length < 40) {
        push("ACAPO_COLONNA", `${s.text}: …${prev.slice(-30)} / ${line}`);
      }
    }
  }

  const salmo = segs.filter((s) => s.kind === "salmo");
  const opening = salmo.find((s) => s.salmoPart === "opening");
  if (!opening) push("SALMO_SENZA_RITORNELLO");
  else if (/^R\./i.test(opening.text) && !/[.!?…»"”']$/.test(opening.text) && !opening.text.includes("\n")) {
    push("RITORNELLO_MONCO", opening.text.slice(0, 80));
  }

  return issues;
}

export async function auditMessaDay(iso: string): Promise<AuditIssue[]> {
  try {
    const liturgy = await getFullLiturgyByDateStr(iso, "calendar_day");
    if (liturgy.error && !liturgy.readings?.length) {
      return [issue(iso, "CEI_SKIP", liturgy.error)];
    }
    const toggles = getMassToggleDefaults(liturgy);
    const session = buildDefaultMassSession({
      liturgy,
      mode: "calendar_day",
      prefaces: prefaces as any,
      solemnBlessings: blessings.blessings as any,
      eveningCtx: null,
    });
    const raw = buildSegments({
      liturgy,
      fixedParts: fixed,
      prefaces: prefaces as any,
      prayers: prayers as any,
      acclamations: acclamations as any,
      solemnBlessings: blessings.blessings as any,
      prayersOverPeople: blessings.prayersOverPeople,
      pasquaDismissal: blessings.pasqua_dismissal,
      currentSeasonKey: getLiturgicalSeasonKey(liturgy.season?.season || ""),
      session,
    });
    const segs = preSplitSegments(raw);
    const issues = checkMass(iso, segs, toggles, session.selectedOrazionaleId, liturgy.readings as any);
    if (!liturgy.readings?.length) {
      issues.push(issue(iso, liturgy.error ? "CEI_SKIP" : "SENZA_LETTURE", liturgy.error || liturgy.title || ""));
    }
    return issues;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return [issue(iso, "ERRORE", msg.slice(0, 160))];
  }
}

export async function auditMessaDays(isos: string[]): Promise<AuditIssue[]> {
  const out: AuditIssue[] = [];
  for (const iso of isos) out.push(...(await auditMessaDay(iso)));
  return out;
}
