/**
 * Master audit V1 — checker Ore.
 * Pipeline come in app: parseHourHtml + migrateOreBlocks(blocks, { hour }).
 * Compieta: getBundledCompline se !complineNeedsCeiFetch, altrimenti fetch CEI.
 */
(globalThis as { __DEV__?: boolean }).__DEV__ = false;

import { parseLocalDate } from "../../src/dateUtils";
import { fetchCeiUrl } from "../../src/liturgyScraper";
import { complineNeedsCeiFetch, getBundledCompline } from "../../src/ore/complineBundled";
import { hasHoursMarkup, liturgicalFragment, stripTags } from "../../src/ore/html";
import { migrateOreBlocks, parseHourHtml, splitOraMediaHtml } from "../../src/ore/parseHour";
import { hoursUrlForHour } from "../../src/ore/scraper";
import type { MediaId, OreBlock, OreHourId } from "../../src/ore/types";

export type AuditIssue = {
  scope: "ore" | "messa";
  date: string;
  code: string;
  detail: string;
  hour?: string;
};

const MAIN_HOURS: OreHourId[] = ["ufficio", "lodi", "vespri", "compieta"];
const RESP_HOURS: Array<OreHourId | MediaId> = ["ufficio", "lodi", "vespri", "compieta"];
const LOWER = /^[a-zàèéìòùáâäç]/;
const NUMBERED_ANT = /^\d+\s*ant\.$/i;
const OR_ELSE = /^Oppure\s*:?\s*$/i;

type LoadedHour = {
  hour: OreHourId | MediaId;
  html: string | null;
  blocks: OreBlock[];
  source: "cei" | "bundled" | "missing";
  skip?: string;
  empty?: boolean;
};

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

function issue(
  date: string,
  code: string,
  detail: string,
  hour?: string,
): AuditIssue {
  return { scope: "ore", date, code, detail, ...(hour ? { hour } : {}) };
}

function ceiHtmlOk(html: string | null): html is string {
  if (!html || html.length < 500) return false;
  if (/nessun contenuto trovato/i.test(html) && !hasHoursMarkup(html)) return false;
  return hasHoursMarkup(html) || html.length >= 800;
}

function migrateAppBlocks(blocks: OreBlock[], hour: OreHourId | MediaId): OreBlock[] {
  return migrateOreBlocks(blocks, { hour });
}

async function fetchHourHtml(iso: string, hour: OreHourId): Promise<string | null> {
  try {
    return await fetchCeiUrl(hoursUrlForHour(iso, hour));
  } catch {
    return null;
  }
}

async function loadHour(iso: string, hour: OreHourId): Promise<LoadedHour | LoadedHour[]> {
  const date = parseLocalDate(iso);

  if (hour === "compieta" && !complineNeedsCeiFetch(date)) {
    const bundled = getBundledCompline(iso);
    if (!bundled?.blocks?.length) {
      return {
        hour,
        html: null,
        blocks: [],
        source: "bundled",
        skip: "bundled Compieta assente",
        empty: true,
      };
    }
    return {
      hour,
      html: null,
      blocks: migrateAppBlocks(bundled.blocks, "compieta"),
      source: "bundled",
    };
  }

  const html = await fetchHourHtml(iso, hour);
  if (!ceiHtmlOk(html)) {
    return {
      hour,
      html,
      blocks: [],
      source: "missing",
      skip: html ? "CEI senza markup Ore" : "CEI non disponibile",
    };
  }

  if (hour === "ora-media") {
    const parts = splitOraMediaHtml(html);
    return (["terza", "sesta", "nona"] as MediaId[]).map((id) => {
      const parsed = parseHourHtml(parts[id] || "", id, iso);
      if (parsed.error || !parsed.blocks.length) {
        return {
          hour: id,
          html: parts[id] || html,
          blocks: [],
          source: "cei" as const,
          skip: parsed.error || "ora media vuota",
          empty: true,
        };
      }
      return {
        hour: id,
        html: parts[id] || html,
        blocks: migrateAppBlocks(parsed.blocks, id),
        source: "cei" as const,
      };
    });
  }

  const parsed = parseHourHtml(html, hour, iso);
  if (parsed.error && !parsed.blocks.length) {
    return {
      hour,
      html,
      blocks: [],
      source: "cei",
      skip: parsed.error,
      empty: true,
    };
  }
  return {
    hour,
    html,
    blocks: migrateAppBlocks(parsed.blocks, hour),
    source: "cei",
  };
}

function numberedAntLabelsFromHtml(html: string): string[] {
  const frag = liturgicalFragment(html) || html;
  const out: string[] = [];
  const re = /<div[^>]*class="[^"]*lo_antifona[^"]*"[^>]*>([\s\S]*?)<\/div>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(frag))) {
    const lab = stripTags(m[1]).replace(/\s+/g, " ").trim();
    if (NUMBERED_ANT.test(lab)) out.push(lab);
  }
  return out;
}

function numberedAntRubrics(blocks: OreBlock[]): OreBlock[] {
  return blocks.filter(
    (b) => b.k === "rubric" && NUMBERED_ANT.test(b.lab) && !!(b.text || "").trim(),
  );
}

/** Schema salmodia: 1ant salmo 1ant, 2ant salmo 2ant, 3ant salmo 3ant … */
function validateNumberedAntPairs(appAnts: OreBlock[]): string | null {
  const nums = appAnts.map((b) => parseInt(b.lab, 10));
  if (!nums.length) return null;
  if (nums.length % 2 !== 0) {
    return `antifone numerate dispari (${nums.length}): attese coppie apertura/chiusura per salmo`;
  }
  for (let i = 0; i < nums.length; i += 2) {
    const open = nums[i];
    const close = nums[i + 1];
    const psalmIdx = i / 2 + 1;
    if (open !== close) {
      return `salmo ${psalmIdx}: apertura «${open} ant.» e chiusura «${close} ant.»`;
    }
    if (open !== psalmIdx) {
      return `salmo ${psalmIdx}: etichetta «${open} ant.»`;
    }
  }
  return null;
}

function checkNumberedAntiphons(
  iso: string,
  hour: OreHourId,
  html: string,
  blocks: OreBlock[],
): AuditIssue[] {
  const out: AuditIssue[] = [];
  const ceiLabs = numberedAntLabelsFromHtml(html);
  const appAnts = numberedAntRubrics(blocks);
  if (!ceiLabs.length && !appAnts.length) return out;

  const pairErr = validateNumberedAntPairs(appAnts);
  if (pairErr) {
    out.push(issue(iso, "ANT_PAIR", pairErr, hour));
  }

  // Il CEI a volte omette lo_antifona sulla chiusura del 3° salmo (5 div invece di 6);
  // se in app le coppie 1-1, 2-2, 3-3 sono corrette, non segnalare mismatch.
  if (
    !pairErr &&
    appAnts.length < ceiLabs.length
  ) {
    out.push(
      issue(
        iso,
        "ANT_COUNT_MISMATCH",
        `app rubriche=${appAnts.length} < CEI lo_antifona=${ceiLabs.length} (manca testo in app)`,
        hour,
      ),
    );
  } else if (
    !pairErr &&
    ceiLabs.length !== appAnts.length &&
    !(
      appAnts.length === ceiLabs.length + 1 &&
      ceiLabs.length >= 5 &&
      /^3\s*ant\.$/i.test(ceiLabs[ceiLabs.length - 1] || "")
    )
  ) {
    out.push(
      issue(
        iso,
        "ANT_COUNT_MISMATCH",
        `CEI lo_antifona numerate=${ceiLabs.length} app=${appAnts.length} (schema coppie ok ma conteggio CEI atipico)`,
        hour,
      ),
    );
  }

  const empty = blocks.filter(
    (b) => b.k === "rubric" && NUMBERED_ANT.test(b.lab) && !(b.text || "").trim(),
  );
  if (empty.length) {
    out.push(
      issue(iso, "ANT_EMPTY", `${empty.length} antifone numerate senza testo`, hour),
    );
  }

  // Non controllare «1,2,3,4…» per testi distinti: Lodi/Vespri/Ufficio hanno al massimo
  // 1 ant. / 2 ant. / 3 ant. (apertura e chiusura salmo, stesso numero ripetuto).
  // Piccole differenze CEI tra apertura e chiusura (punteggiatura, caratteri spurii) non
  // implicano una «4ª» antifona.
  return out;
}

function isOrElseBlock(b: OreBlock): boolean {
  if (b.k === "omit" || b.k === "prose" || b.k === "title" || b.k === "sub") {
    return OR_ELSE.test((b.text || "").replace(/\s+/g, " ").trim());
  }
  if (b.k === "rubric") {
    return OR_ELSE.test((b.lab || "").trim()) || OR_ELSE.test((b.text || "").trim());
  }
  return false;
}

function salmodiaSlice(blocks: OreBlock[]): OreBlock[] {
  const start = blocks.findIndex(
    (b) => b.k === "rubric" && (/^\d+\s*ant\./i.test(b.lab) || /^Ant\.?$/i.test(b.lab)),
  );
  if (start < 0) return [];
  const rest = blocks.slice(start);
  const end = rest.findIndex(
    (b, i) => i > 0 && b.k === "title" && /LETTURA\s+BREVE/i.test(b.text),
  );
  return end < 0 ? rest : rest.slice(0, end);
}

function countCeiSalmodiaOppure(html: string): number {
  const frag = liturgicalFragment(html) || html;
  const start = frag.search(
    /lo_antifona[^>]*>\s*(?:\d+\s*ant\.|Ant\.)/i,
  );
  if (start < 0) return 0;
  const rest = frag.slice(start);
  const end = rest.search(/LETTURA\s+BREVE/i);
  const slice = end > 0 ? rest.slice(0, end) : rest;
  const tagged =
    slice.match(
      /<(?:div|span)[^>]*class="[^"]*(?:lo_titolo|lo_rosso)[^"]*"[^>]*>[\s\S]{0,120}?oppure/gi,
    ) || [];
  if (tagged.length) return tagged.length;
  return (slice.match(/\boppure\b/gi) || []).length;
}

function altAfterOppure(blocks: OreBlock[], idx: number): OreBlock | undefined {
  return blocks[idx + 1];
}

function looksMergedAlt(text: string): boolean {
  const t = text.replace(/\s+/g, " ").trim();
  return /,\s*Signore\s+e\s+/i.test(t) || (t.length > 40 && !/\n/.test(text) && / e in pace /i.test(t));
}

function checkCompline(
  iso: string,
  loaded: LoadedHour,
): AuditIssue[] {
  const out: AuditIssue[] = [];
  const { blocks, html, source } = loaded;
  const hour = "compieta";

  const marian = blocks.filter((b) => b.k === "marian");
  if (!marian.length) {
    out.push(issue(iso, "MARIAN_MISSING", "nessun blocco marian in Compieta", hour));
  }

  const salm = salmodiaSlice(blocks);
  const appOpp = salm.filter(isOrElseBlock);
  const ceiOpp = html ? countCeiSalmodiaOppure(html) : 0;

  if (html && ceiOpp >= 2 && appOpp.length < 2) {
    out.push(
      issue(
        iso,
        "COMPIETA_OPPURE_COUNT",
        `CEI Oppure salmodia=${ceiOpp} app=${appOpp.length}`,
        hour,
      ),
    );
  } else if (!html && source === "bundled") {
    const openingHasOpp = (() => {
      const iAnt = salm.findIndex((b) => b.k === "rubric" && /1\s*ant\./i.test(b.lab));
      if (iAnt < 0) return false;
      const after = salm.slice(iAnt + 1, iAnt + 4);
      return after.some(isOrElseBlock);
    })();
    if (openingHasOpp && appOpp.length < 2) {
      out.push(
        issue(
          iso,
          "COMPIETA_OPPURE_COUNT",
          `bundled: Oppure in apertura ma app=${appOpp.length} (attesi 2)`,
          hour,
        ),
      );
    }
  }

  for (let i = 0; i < salm.length; i++) {
    if (!isOrElseBlock(salm[i])) continue;
    const alt = altAfterOppure(salm, i);
    if (!alt) {
      out.push(issue(iso, "COMPIETA_ALT_MISSING", "Oppure senza antifona alternativa", hour));
      continue;
    }
    if (alt.k === "prose") {
      const merged = looksMergedAlt(alt.text) || !alt.text.includes("\n");
      out.push(
        issue(
          iso,
          merged ? "COMPIETA_ALT_MERGED" : "COMPIETA_ALT_NOT_STANZA",
          `alternativa ancora in prosa: «${alt.text.replace(/\s+/g, " ").slice(0, 70)}»`,
          hour,
        ),
      );
      continue;
    }
    if (alt.k === "stanza") {
      if (alt.lines.length === 1 && looksMergedAlt(alt.lines[0] || "")) {
        out.push(
          issue(
            iso,
            "COMPIETA_ALT_MERGED",
            `strofa alternativa su una riga: «${(alt.lines[0] || "").slice(0, 70)}»`,
            hour,
          ),
        );
      } else if (alt.lines.length < 2 && /In te confido/i.test(alt.lines.join(" "))) {
        out.push(
          issue(
            iso,
            "COMPIETA_ALT_LINES",
            `alternativa attesa su 2 righe, trovate ${alt.lines.length}`,
            hour,
          ),
        );
      }
    }
  }

  const openIdx = salm.findIndex((b) => b.k === "rubric" && /1\s*ant\./i.test(b.lab));
  if (openIdx >= 0) {
    const openingHasOpp = salm.slice(openIdx + 1, openIdx + 4).some(isOrElseBlock);
    const psalmIdx = salm.findIndex((b, i) => i > openIdx && b.k === "psalmHead");
    if (psalmIdx >= 0) {
      const closeIdx = salm.findIndex(
        (b, i) => i > psalmIdx && b.k === "rubric" && /1\s*ant\./i.test(b.lab),
      );
      if (closeIdx < 0) {
        out.push(issue(iso, "COMPIETA_CLOSING_MISSING", "manca 1 ant. di chiusura dopo il salmo", hour));
      } else if (openingHasOpp) {
        const closeTail = salm.slice(closeIdx + 1, closeIdx + 4);
        const hasOpp = closeTail.some(isOrElseBlock);
        const oppAt = closeTail.findIndex(isOrElseBlock);
        const alt = oppAt >= 0 ? closeTail[oppAt + 1] : undefined;
        const altOk =
          !!alt &&
          ((alt.k === "stanza" && alt.lines.length >= 2) ||
            (alt.k === "stanza" && alt.lines.length === 1 && !looksMergedAlt(alt.lines[0] || "")));
        if (!hasOpp || !altOk) {
          out.push(
            issue(
              iso,
              "COMPIETA_CLOSING_INCOMPLETE",
              `chiusura senza blocco completo 1 ant. + Oppure + alternativa (oppure=${hasOpp} alt=${alt ? alt.k : "manca"})`,
              hour,
            ),
          );
        }
      }
    }
  }

  return out;
}

function responsoryStanza(blocks: OreBlock[]): string[] | null {
  let inResp = false;
  for (const b of blocks) {
    if (b.k === "title") {
      if (inResp) break;
      inResp = /RESPONSORIO(?:\s+BREVE)?/i.test(b.text);
      continue;
    }
    if (inResp && b.k === "stanza") return b.lines.map((l) => l.trim());
  }
  return null;
}

function normalizeCeiRespLines(html: string): string[] {
  const m = html.match(
    /RESPONSORIO\s+BREVE[\s\S]{0,5000}?(?=<div[^>]*class="[^"]*lo_titolo[^"]*"[^>]*>|LETTURA\s+BREVE|INVOCAZIONI|INTERCESSIONI|ORAZIONE|Ant\.\s*al|PADRE\s+NOSTRO|Si conclude|$)/i,
  );
  if (!m) return [];
  const frag = m[0]
    .replace(/RESPONSORIO\s+BREVE[^<\n]*/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ");
  const parts = frag
    .split(/\n+/)
    .map((l) => l.trim())
    .filter((l) => l.length > 1);
  const lines: string[] = [];
  for (const p of parts) {
    if (lines.length === 0 && !/^R\.|^V\.|^Gloria|^Cristo/i.test(p)) continue;
    lines.push(p);
  }
  if (!lines.length) {
    const inline = frag.trim();
    if (/R\./.test(inline)) {
      return inline
        .split(/(?=\s*(?:R\.|V\.|Gloria al Padre))\s*/)
        .map((l) => l.trim())
        .filter(Boolean);
    }
  }
  return lines;
}

function auditResponsoryAgainstCeiRaw(raw: string[], parsed: string[]): string[] {
  const issues: string[] = [];
  if (!raw.length || !parsed.length) return issues;

  for (let i = 0; i < raw.length - 1; i++) {
    const a = raw[i].trim();
    const b = raw[i + 1].trim();
    if (!/^V\./i.test(a)) continue;
    if (/^(R\.|V\.|Gloria\b)/i.test(b)) continue;
    if (!LOWER.test(b)) continue;
    if (/[,:;]$/.test(a)) continue;

    const vIdx = parsed.findIndex((l) => /^V\./i.test(l.trim()));
    if (vIdx < 0) {
      issues.push("manca riga V. nel parse");
      continue;
    }
    const pv = parsed[vIdx].trim();
    const normB = b.replace(/\s+/g, " ");
    const normPv = pv.replace(/\s+/g, " ");
    if (normPv.includes(normB)) {
      issues.push(`V. ingloba capo CEI: «${b.slice(0, 55)}»`);
      continue;
    }
    const next = parsed[vIdx + 1]?.trim() ?? "";
    if (
      (!next || !next.startsWith(b.split(/\s+/)[0])) &&
      pv.length > a.length + 8 &&
      /\sper\s+[a-zàèéìòù]/i.test(pv)
    ) {
      issues.push(`V. troppo lungo vs CEI (${pv.length}c): ${pv.slice(0, 70)}`);
    }
  }
  return issues;
}

function heuristicResponsory(lines: string[]): string[] {
  const issues: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!/^V\./i.test(t)) continue;
    const next = lines[i + 1]?.trim() ?? "";
    if (
      /^per\s+[a-zàèéìòù]/i.test(next) ||
      (/[,:]$/.test(t.split(/\s+/).slice(-2, -1)[0] || "") && LOWER.test(next))
    ) {
      continue;
    }
    if (/\b(uomini|uomo|terra|gente)\s+per\s+[a-zàèéìòù]/i.test(t)) {
      issues.push("euristico: V. con «…uomini per…» su una riga");
    }
  }
  return issues;
}

function checkResponsory(iso: string, loaded: LoadedHour): AuditIssue[] {
  if (!RESP_HOURS.includes(loaded.hour)) return [];
  const stanza = responsoryStanza(loaded.blocks);
  if (!stanza?.length) {
    if (loaded.html && /RESPONSORIO\s+BREVE/i.test(loaded.html)) {
      return [issue(iso, "RESPONSORIO_ASSENTE", "CEI ha RESPONSORIO BREVE, parse senza strofa", loaded.hour)];
    }
    return [];
  }
  const raw = loaded.html ? normalizeCeiRespLines(loaded.html) : [];
  const found = loaded.html
    ? auditResponsoryAgainstCeiRaw(raw, stanza)
    : heuristicResponsory(stanza);
  return found.map((detail) =>
    issue(
      iso,
      detail.startsWith("manca riga V.") ? "RESPONSORIO_V_MISSING" : "RESPONSORIO_V_MERGED",
      detail,
      loaded.hour,
    ),
  );
}

function checkLoaded(iso: string, loaded: LoadedHour): AuditIssue[] {
  if (loaded.skip) {
    if (loaded.empty || loaded.source === "bundled") {
      return [issue(iso, "EMPTY_HOUR", loaded.skip, loaded.hour)];
    }
    return [issue(iso, "CEI_SKIP", loaded.skip, loaded.hour)];
  }
  if (!loaded.blocks.length) {
    if (loaded.source === "cei" && loaded.html) {
      return [issue(iso, "EMPTY_HOUR", "nessun blocco dopo parse/migrate", loaded.hour)];
    }
    return [issue(iso, "CEI_SKIP", "ora senza contenuto", loaded.hour)];
  }

  const out: AuditIssue[] = [];
  if (
    loaded.html &&
    (loaded.hour === "lodi" || loaded.hour === "vespri" || loaded.hour === "ufficio")
  ) {
    out.push(...checkNumberedAntiphons(iso, loaded.hour, loaded.html, loaded.blocks));
  }
  if (loaded.hour === "compieta") {
    out.push(...checkCompline(iso, loaded));
  }
  out.push(...checkResponsory(iso, loaded));
  return out;
}

export async function auditOreDay(iso: string): Promise<AuditIssue[]> {
  const issues: AuditIssue[] = [];
  const hours: OreHourId[] = [...MAIN_HOURS, "ora-media"];
  for (const hour of hours) {
    try {
      const loaded = await loadHour(iso, hour);
      const list = Array.isArray(loaded) ? loaded : [loaded];
      for (const item of list) issues.push(...checkLoaded(iso, item));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      issues.push(issue(iso, "CEI_SKIP", msg.slice(0, 160), hour));
    }
    await sleep(80);
  }
  return issues;
}

export async function auditOreDays(isos: string[]): Promise<AuditIssue[]> {
  const out: AuditIssue[] = [];
  for (const iso of isos) out.push(...(await auditOreDay(iso)));
  return out;
}
