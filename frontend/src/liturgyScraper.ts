/**
 * Scraper standalone per le letture del giorno da chiesacattolica.it
 * Eseguito direttamente dall'app (nessun backend richiesto).
 *
 * Note:
 * - chiesacattolica.it supporta CORS sul mobile (native fetch non applica CORS)
 * - Su web potrebbe essere necessario un proxy CORS, ma l'app finale è un APK Android
 */
import {
  resolveCeiPrimaryCelebration,
  extractCelebrationColorBlocksFromHtml,
  pickCeiMassBlockForMode,
  celebrationTitlesMatch,
  isVigilOrVespertineMass,
} from "./liturgicalColorUtils";
import {
  eveningFestiveDateISO,
  eveningFestiveTitle,
  getMassEveningChoiceContext,
  type MassEveningChoiceContext,
} from "./massEveningContext";
import type { CelebrationMode } from "./massSession";
import { filterMassChunksForMode } from "./liturgicalColorUtils";
import { ceiMassChoiceKey, shortLabelFromCeiMassTitle } from "./ceiMassChoices";
import { localDateStr, parseLocalDate } from "./dateUtils";
import { normalizeTypewriterCapAccents } from "./litTextNormalize";
import { withRetries } from "./fetchRetry";

/** Indice formula «Messa N» sulla pagina CEI (N ≥ 1; default celebrazione = 1). */
export type CeiMassFormula = number;

export const DEFAULT_CEI_MASS_FORMULA: CeiMassFormula = 1;

export function parseCeiMassFormulaFromTitle(title: string): CeiMassFormula | null {
  const m = (title || "").match(/\(MESSA\s*(\d+)\)/i);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n < 1) return null;
  return Math.floor(n);
}

export function stripCeiMassFormulaFromTitle(title: string): string {
  return (title || "")
    .replace(/\s*\(\s*MESSA\s*\d+\s*\)\s*/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export type CeiMassFormulaOption = {
  formula: CeiMassFormula;
  mode: CelebrationMode;
  title: string;
  shortLabel: string;
  entranceAntiphon: string;
};

export function entranceAntiphonFromCeiMassChunk(chunkHtml: string): string {
  const sections = extractSections(chunkHtml);
  const ant = sections.find((s) => /^antifona$/i.test(s.title.trim()));
  if (!ant) return "";
  return (ant.subtitle || ant.body.split("\n")[0] || "").trim();
}

function isLikelyMassChunk(chunk: { title: string; chunk: string }): boolean {
  if (entranceAntiphonFromCeiMassChunk(chunk.chunk)) return true;
  return /<h2[^>]*>[\s\S]*?colletta/i.test(chunk.chunk);
}

/** Opzioni messa CEI (≥ 2); altrimenti []. */
export function listCeiMassFormulaOptionsFromHtml(
  html: string,
  targetDate: Date,
): CeiMassFormulaOption[] {
  const massChunks = extractH3Chunks(html)
    .filter(isLikelyMassChunk)
    .filter((c) => !/memoria\s+facoltativa/i.test(c.title));
  if (massChunks.length < 2) return [];

  const eveningCtx = getMassEveningChoiceContext(targetDate);
  const options: CeiMassFormulaOption[] = [];
  const seen = new Set<string>();

  const push = (
    mode: CelebrationMode,
    formula: CeiMassFormula,
    title: string,
    chunk: string,
  ) => {
    const key = ceiMassChoiceKey({ mode, formula });
    if (seen.has(key)) return;
    seen.add(key);
    options.push({
      mode,
      formula,
      title,
      shortLabel: shortLabelFromCeiMassTitle(title),
      entranceAntiphon: entranceAntiphonFromCeiMassChunk(chunk),
    });
  };

  if (eveningCtx?.hasVigilProper) {
    const cal = filterMassChunksForMode(massChunks, "calendar_day", eveningCtx);
    const vig = filterMassChunksForMode(massChunks, "vigil_proper", eveningCtx);
    if (cal.length) push("calendar_day", 1, cal[0].title, cal[0].chunk);
    if (vig.length) push("vigil_proper", 1, vig[0].title, vig[0].chunk);
  } else if (eveningCtx) {
    const cal = filterMassChunksForMode(massChunks, "calendar_day", eveningCtx);
    const sol = filterMassChunksForMode(massChunks, "solemnity_day", eveningCtx);
    if (cal.length) push("calendar_day", 1, cal[0].title, cal[0].chunk);
    if (sol.length) push("solemnity_day", 1, sol[0].title, sol[0].chunk);
  } else {
    const pool = filterMassChunksForMode(massChunks, "calendar_day", null);
    pool.forEach((c, i) => {
      const formula = parseCeiMassFormulaFromTitle(c.title) ?? i + 1;
      push("calendar_day", formula, c.title, c.chunk);
    });
  }

  return options.length >= 2 ? options : [];
}

export type Reading = {
  type: string;
  reference: string;
  title: string;
  /** Sottotitolo CEI (h3), es. «Abbiate in voi…». */
  subtitle?: string;
  text: string;
};

export type ScrapedLiturgy = {
  date: string;          // YYYY-MM-DD
  date_label: string;
  season: { season: string; color: string; color_hex: string };
  saints: { title: string; rank: string; color: string }[];
  readings: Reading[];
  title: string;
  liturgical_color: string;
  source_url: string;
  error?: string;
};

const SECTION_TYPES: Array<[RegExp, string]> = [
  [/^antifona\s+d?['’ ]?ingresso|^antifona$/i, "antifona_ingresso"],
  [/^colletta/i, "colletta"],
  [/^prima lettura/i, "prima_lettura"],
  [/^salmo/i, "salmo"],
  [/^seconda lettura/i, "seconda_lettura"],
  [/^sequenza/i, "sequenza"],
  [/^acclamazione|^canto al vangelo/i, "acclamazione"],
  [/^vangelo/i, "vangelo"],
  [/^sulle offerte|^preghiera sulle offerte/i, "sulle_offerte"],
  [/^antifona alla comunione|^antifona di comunione/i, "antifona_comunione"],
  [/^dopo la comunione|^preghiera dopo la comunione/i, "dopo_comunione"],
];

const TYPE_LABELS: Record<string, string> = {
  antifona_ingresso: "Antifona d'ingresso",
  colletta: "Colletta",
  prima_lettura: "Prima Lettura",
  salmo: "Salmo Responsoriale",
  seconda_lettura: "Seconda Lettura",
  sequenza: "Sequenza",
  acclamazione: "Acclamazione al Vangelo",
  vangelo: "Vangelo",
  sulle_offerte: "Sulle offerte",
  antifona_comunione: "Antifona alla Comunione",
  dopo_comunione: "Dopo la Comunione",
};

const ORDER = [
  "antifona_ingresso", "colletta", "prima_lettura", "salmo", "seconda_lettura",
  "sequenza", "acclamazione", "vangelo", "sulle_offerte",
  "antifona_comunione", "dopo_comunione",
];

function decodeHtmlEntities(s: string): string {
  return normalizeTypewriterCapAccents(
    s
      .replace(/&nbsp;/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;|&apos;/g, "'")
      .replace(/&rsquo;/g, "’")
      .replace(/&lsquo;/g, "‘")
      .replace(/&ldquo;/g, "“")
      .replace(/&rdquo;/g, "”")
      .replace(/&Egrave;/g, "È")
      .replace(/&egrave;/g, "è")
      .replace(/&Eacute;/g, "É")
      .replace(/&eacute;/g, "é")
      .replace(/&Agrave;/g, "À")
      .replace(/&agrave;/g, "à")
      .replace(/&Ograve;/g, "Ò")
      .replace(/&ograve;/g, "ò")
      .replace(/&Ugrave;/g, "Ù")
      .replace(/&ugrave;/g, "ù")
      .replace(/&Igrave;/g, "Ì")
      .replace(/&igrave;/g, "ì")
      .replace(/&Uuml;/g, "Ü")
      .replace(/&uuml;/gi, "ü")
      .replace(/&Iuml;/g, "Ï")
      .replace(/&iuml;/gi, "ï")
      .replace(/&Auml;/g, "Ä")
      .replace(/&auml;/gi, "ä")
      .replace(/&Ouml;/g, "Ö")
      .replace(/&ouml;/gi, "ö")
      .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(parseInt(n, 10)))
      .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCharCode(parseInt(h, 16))),
  );
}

function stripTags(html: string, insertNewlines = true): string {
  if (!html) return "";
  let s = html;
  // Converte <br> e blocchi in newline
  if (insertNewlines) {
    s = s.replace(/<br[^>]*\/?>/gi, "\n");
    s = s.replace(/<\/(p|div|li|h[1-6]|section|article)>/gi, "\n");
    s = s.replace(/<(p|div|li|h[1-6]|section|article)[^>]*>/gi, "\n");
  }
  // Rimuove tutti i tag restanti
  s = s.replace(/<[^>]+>/g, "");
  // Decodifica entità
  s = decodeHtmlEntities(s);
  return s;
}

function cleanText(text: string): string {
  if (!text) return "";
  let t = text.replace(/\r\n/g, "\n");
  t = t.replace(/[ \t]+/g, " ");
  t = t.replace(/\n{3,}/g, "\n\n");
  // Ricompone parentesi spezzate su più righe
  t = t.replace(/\(\s*\n\s*([^()\n]+?)\s*\n\s*\)/g, "($1)");
  t = t.replace(/\(\s*\n+\s*/g, "(");
  t = t.replace(/\s*\n+\s*\)/g, ")");
  // Trim ogni riga mantenendo gli a-capo
  t = t.split("\n").map((line) => line.trim()).join("\n");
  return t.trim();
}

function classify(title: string): string | null {
  const t = title.trim();
  for (const [pattern, key] of SECTION_TYPES) {
    if (pattern.test(t)) return key;
  }
  return null;
}

/**
 * Sigla su riga propria: «Lc 9,43b-45», «Fm 7-20», «2Gv 1a.3-9», «1Ts 4,13-14».
 */
export function isBibleSiglaLine(line: string): boolean {
  return /^(?:[1-3]\s*)?[A-ZÈÉ][a-zèéì]{0,6}\.?\s*\d+(?:[,.:;][\dA-Za-z.\-–;,\s]*|[a-zA-Z][,.:][\dA-Za-z.\-–;,\s]*|[-–]\d[\dA-Za-z.\-–;,\s]*)$/.test(
    line.trim(),
  );
}

/** Riga fonte lettura CEI (es. «Dal libro…», «Dal Vangelo…»), non versetto che inizia con «Dalla…». */
export function isCeiReadingSourceLine(line: string): boolean {
  const t = line.trim();
  if (!t) return false;
  if (isBibleSiglaLine(t)) return true;
  return /^(?:Dal|Dalla|Dagli|Dall['’])\s+(?:libro|libri|Vangelo|lettera|secondo|primo|sacro|Atti|«)/i.test(
    t,
  );
}

function findIntroSplitBeforeCeiSource(text: string): number {
  let pos = 0;
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (i > 0 && isCeiReadingSourceLine(lines[i])) return pos;
    pos += lines[i].length;
    if (i < lines.length - 1) pos += 1;
  }
  return -1;
}

const GLUED_ABBR =
  "1Cor|2Cor|1Ts|2Ts|1Tm|2Tm|1Pt|2Pt|1Gv|2Gv|3Gv|1Sam|2Sam|1Re|2Re|1Cr|2Cr|1Mac|2Mac|Mt|Mc|Lc|Gv|At|Rm|Gal|Ef|Fil|Col|Tt|Fm|Eb|Gc|Gd|Ap|Gen|Es|Lv|Nm|Dt|Gs|Gdc|Rt|Esd|Ne|Tb|Gdt|Est|Gb|Sal|Pr|Qo|Ct|Sap|Sir|Is|Ger|Lam|Bar|Ez|Dn|Os|Gl|Am|Abd|Gio|Mi|Na|Ab|Sof|Ag|Zc|Ml";

/** «MatteoMt 25,31-46» o «LucaLc 21,1-4 In quel tempo…»: la sigla è incollata al titolo. */
function splitGluedSigla(line: string): { intro: string; sigla: string; rest: string } | null {
  const re = new RegExp(
    `^(Dal(?:la|l['’])?|Dagli?|Dall['’]?)\\s+(.+?[a-zàèéìòù])((?:[1-3])?(?:${GLUED_ABBR}))\\s*(\\d[\\d,.:a-zA-Z\\-–;]*)(?:\\s+([\\s\\S]+))?$`,
  );
  const m = line.trim().match(re);
  if (!m) return null;
  const intro = `${m[1]} ${m[2].replace(/\s+/g, " ").trim()}`;
  const sigla = `${m[3]} ${m[4]}`.replace(/\s+/g, " ").trim();
  return { intro, sigla, rest: (m[5] || "").trim() };
}

export function extractReference(fullText: string, rtype: string): [string, string] {
  if (!["prima_lettura", "seconda_lettura", "vangelo"].includes(rtype)) {
    return ["", fullText];
  }
  // Pattern: "Dal/Dagli/Dalla ... <Abbr bibl.> <Testo...>"
  const m = fullText.match(
    /^(Dal(?:la|l')?|Dagli?|Dall['’]?)\s+([^.]{2,80}?)\s+([1-3]?\s?[A-ZÈÉ][a-zèéì]{0,4}\.?\s*\d+[,.:]\s?[\d\-\.\,aA–\s]+)\s+([\s\S]+)$/,
  );
  if (m) {
    const intro = `${m[1]} ${m[2].replace(/\s+/g, " ").trim()}`;
    const refBody = m[3].trim();
    const body = m[4].trim();
    return [`${intro} (${refBody})`, body];
  }
  const lines = fullText.split("\n");
  const introLine = (lines[0] || "").trim();
  const glued = splitGluedSigla(introLine);
  if (glued) {
    const after = lines.slice(1).join("\n").trim();
    const body = [glued.rest, after].filter(Boolean).join("\n").trim();
    return [`${glued.intro} (${glued.sigla})`, body];
  }
  // Il CEI mette spesso la sigla a capo, anche con lettere (43b), «;» o senza virgola («Fm 7-20»).
  if (isCeiReadingSourceLine(introLine)) {
    let i = 1;
    while (i < lines.length && !lines[i].trim()) i += 1;
    const sigla = (lines[i] || "").trim();
    if (isBibleSiglaLine(sigla)) {
      i += 1;
      while (i < lines.length && !lines[i].trim()) i += 1;
      return [`${introLine} (${sigla})`, lines.slice(i).join("\n").trim()];
    }
  }
  // Fallback: prima riga solo se sembra riferimento (il CEI spezza spesso il testo biblico a capo).
  const firstNl = fullText.indexOf("\n");
  if (firstNl > 0 && firstNl < 100) {
    const first = fullText.slice(0, firstNl).trim();
    const looksLikeRef =
      isCeiReadingSourceLine(first) ||
      /^\d+\.\s/.test(first) ||
      /\b(Lettura|Leggenda)\b/i.test(first);
    if (looksLikeRef) {
      return [first, fullText.slice(firstNl + 1).trim()];
    }
  }
  return ["", fullText];
}

export type ReadingAlternativeParts = {
  ref: string;
  body: string;
  /** Incipit prima di «Dal libro…» (seconda proposta: il CEI non lo mette nell’h3). */
  intro: string;
};

/** Blocco lettura dopo split «Oppure» (es. incipit avventizio prima di «Dal libro…»). */
export function parseReadingAlternativeBlock(
  fullText: string,
  rtype: string,
): ReadingAlternativeParts {
  const trimmed = fullText.trim();
  const splitAt = findIntroSplitBeforeCeiSource(trimmed);
  if (splitAt > 0) {
    const intro = trimmed.slice(0, splitAt).trim();
    const [ref, body] = extractReference(trimmed.slice(splitAt).trim(), rtype);
    return { ref, body, intro };
  }
  const [ref, body] = extractReference(trimmed, rtype);
  return { ref, body, intro: "" };
}

export function extractH3Chunks(html: string): Array<{ title: string; chunk: string }> {
  const h3Re = /<h3[^>]*class="[^"]*single_title[^"]*"[^>]*>([\s\S]*?)<\/h3>/gi;
  const headers: Array<{ title: string; after: number; start: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = h3Re.exec(html)) !== null) {
    if (/visually-hidden/i.test(m[1])) continue;
    const title = cleanText(stripTags(m[1]));
    if (!title) continue;
    headers.push({ title, start: m.index, after: m.index + m[0].length });
  }
  return headers.map((h, i) => ({
    title: h.title,
    chunk: html.slice(h.after, i + 1 < headers.length ? headers[i + 1].start : html.length),
  }));
}

function readingsFromHtmlChunk(chunkHtml: string): Reading[] {
  const sections = extractSections(chunkHtml);
  const seen = new Set<string>();
  const readings: Reading[] = [];
  for (const sec of sections) {
    const rtype = classify(sec.title);
    if (!rtype || seen.has(rtype)) continue;
    seen.add(rtype);
    const [reference, body] = extractReference(sec.body, rtype);
    readings.push({
      type: rtype,
      title: TYPE_LABELS[rtype] || sec.title,
      reference,
      subtitle: sec.subtitle || "",
      text: body,
    });
  }
  readings.sort((a, b) => {
    const ia = ORDER.indexOf(a.type);
    const ib = ORDER.indexOf(b.type);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  });
  return readings;
}

function pickChunkForMode(
  chunks: Array<{ title: string; chunk: string }>,
  colorBlock: { title: string } | null,
  mode: CelebrationMode,
  eveningCtx: MassEveningChoiceContext | null,
  massFormula?: CeiMassFormula,
): { title: string; chunk: string } | null {
  if (chunks.length === 0) return null;

  if (massFormula && massFormula >= 1) {
    const byFormula = chunks.find(
      (c) => parseCeiMassFormulaFromTitle(c.title) === massFormula,
    );
    if (byFormula) return byFormula;
    const pool = filterMassChunksForMode(chunks, mode, eveningCtx);
    const idx = massFormula - 1;
    if (idx >= 0 && idx < pool.length) return pool[idx];
  }

  if (colorBlock && !(massFormula && massFormula > 1)) {
    const matched = chunks.find((c) => celebrationTitlesMatch(c.title, colorBlock.title));
    if (matched) return matched;
  }

  const festiveTitle = eveningCtx ? eveningFestiveTitle(eveningCtx) : "";

  if (eveningCtx && mode === "vigil_proper") {
    const vigil = chunks.find(
      (c) =>
        isVigilOrVespertineMass(c.title) && celebrationTitlesMatch(c.title, festiveTitle),
    );
    if (vigil) return vigil;
    return chunks.find((c) => isVigilOrVespertineMass(c.title)) ?? null;
  }

  if (eveningCtx && (mode === "solemnity_day" || mode === "sunday_day")) {
    const sol = chunks.find(
      (c) =>
        !isVigilOrVespertineMass(c.title) && celebrationTitlesMatch(c.title, festiveTitle),
    );
    if (sol) return sol;
    if (mode === "sunday_day") {
      return (
        chunks.find(
          (c) => /\bdomenica\b/i.test(c.title) && !isVigilOrVespertineMass(c.title),
        ) ?? null
      );
    }
    return null;
  }

  if (eveningCtx) {
    const fallback = chunks.find(
      (c) =>
        !isVigilOrVespertineMass(c.title) && !celebrationTitlesMatch(c.title, festiveTitle),
    );
    if (fallback) return fallback;
  }

  return chunks[0];
}

function resolveLiturgyFromCeiHtmlInternal(
  html: string,
  targetDate: Date,
  mode: CelebrationMode,
  massFormula?: CeiMassFormula,
): { title: string; liturgical_color: string; readings: Reading[] } | null {
  const chunks = extractH3Chunks(html);
  if (chunks.length === 0) return null;

  const colorBlocks = extractCelebrationColorBlocksFromHtml(html);
  const eveningCtx = getMassEveningChoiceContext(targetDate);
  const colorBlock = pickCeiMassBlockForMode(colorBlocks, mode, eveningCtx);
  const primaryChunk = pickChunkForMode(chunks, colorBlock, mode, eveningCtx, massFormula);
  if (!primaryChunk) return null;

  const readings = readingsFromHtmlChunk(primaryChunk.chunk);
  const multiOnPage =
    filterMassChunksForMode(chunks, mode, eveningCtx).length >= 2 ||
    (massFormula != null && massFormula > 1);
  const chunkColor =
    colorBlocks.find((b) => celebrationTitlesMatch(b.title, primaryChunk.title)) ?? null;
  const title = multiOnPage
    ? primaryChunk.title
    : colorBlock?.title || primaryChunk.title;
  const liturgical_color =
    chunkColor?.color ||
    colorBlock?.color ||
    resolveCeiPrimaryCelebration(html, extractOgTitle(html)).color ||
    "";

  if (!title && readings.length === 0) return null;
  return { title, liturgical_color, readings };
}

/** Blocco CEI della memoria facoltativa / santo locale che coincide con il titolo scelto. */
export function resolveLiturgyFromCeiHtmlForOptionalSaint(
  html: string,
  targetDate: Date,
  saintTitle: string,
): { title: string; liturgical_color: string; readings: Reading[] } {
  const chunks = extractH3Chunks(html);
  const colorBlocks = extractCelebrationColorBlocksFromHtml(html);
  const want = saintTitle.trim();
  if (!want || chunks.length === 0) {
    return { title: want, liturgical_color: "", readings: [] };
  }

  const pickChunk =
    chunks.find((c) => celebrationTitlesMatch(c.title, want)) ??
    chunks.find(
      (c) =>
        /\bmemoria\s+facoltativa\b/i.test(c.title) && celebrationTitlesMatch(c.title, want),
    );

  if (!pickChunk) {
    const pageTitle = extractOgTitle(html);
    if (
      pageTitle &&
      /\bmemoria\s+facoltativa\b/i.test(pageTitle) &&
      celebrationTitlesMatch(pageTitle, want)
    ) {
      const fromPage = resolveLiturgyFromCeiHtmlInternal(html, targetDate, "calendar_day");
      if (fromPage && celebrationTitlesMatch(fromPage.title, want)) {
        return fromPage;
      }
    }
    return { title: want, liturgical_color: "", readings: [] };
  }

  const colorBlock =
    colorBlocks.find((b) => celebrationTitlesMatch(b.title, pickChunk.title)) ?? null;
  const readings = readingsFromHtmlChunk(pickChunk.chunk);
  const title = colorBlock?.title || pickChunk.title;
  const liturgical_color =
    colorBlock?.color ||
    resolveCeiPrimaryCelebration(html, extractOgTitle(html)).color ||
    "";

  return { title, liturgical_color, readings };
}

/** Risolve titolo, colore e letture da HTML CEI (testabile / offline). */
export function resolveLiturgyFromCeiHtml(
  html: string,
  targetDate: Date,
  mode: CelebrationMode = "calendar_day",
  massFormula?: CeiMassFormula,
): { title: string; liturgical_color: string; readings: Reading[] } {
  const fromBlocks = resolveLiturgyFromCeiHtmlInternal(html, targetDate, mode, massFormula);

  if (fromBlocks && fromBlocks.readings.length > 0) {
    return fromBlocks;
  }

  const eveningCtx = getMassEveningChoiceContext(targetDate);
  if (eveningCtx && mode !== "calendar_day") {
    return {
      title: fromBlocks?.title || "",
      liturgical_color: fromBlocks?.liturgical_color || "",
      readings: [],
    };
  }

  const pageTitle = extractOgTitle(html);
  const ceiPrimary = resolveCeiPrimaryCelebration(html, pageTitle);
  const sections = extractSections(html);
  const seen = new Set<string>();
  const readings: Reading[] = [];
  for (const sec of sections) {
    const rtype = classify(sec.title);
    if (!rtype || seen.has(rtype)) continue;
    seen.add(rtype);
    const [reference, body] = extractReference(sec.body, rtype);
    readings.push({
      type: rtype,
      title: TYPE_LABELS[rtype] || sec.title,
      reference,
      subtitle: sec.subtitle || "",
      text: body,
    });
  }
  readings.sort((a, b) => {
    const ia = ORDER.indexOf(a.type);
    const ib = ORDER.indexOf(b.type);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  });

  return {
    title: fromBlocks?.title || ceiPrimary.title,
    liturgical_color: fromBlocks?.liturgical_color || ceiPrimary.color || "",
    readings: fromBlocks?.readings?.length ? fromBlocks.readings : readings,
  };
}

function resolvePrimaryFromMassBlocks(
  html: string,
  targetDate: Date,
  _pageTitle: string,
  mode: CelebrationMode = "calendar_day",
): { title: string; liturgical_color: string; readings: Reading[] } | null {
  return resolveLiturgyFromCeiHtmlInternal(html, targetDate, mode);
}

function extractSections(html: string): Array<{ title: string; subtitle: string; body: string }> {
  const sections: Array<{ title: string; subtitle: string; body: string }> = [];
  const re = /<h2[^>]*class="[^"]*cci-liturgia-giorno-section-title[^"]*"[^>]*>([\s\S]*?)<\/h2>([\s\S]*?)(?=<h2[^>]*class="[^"]*cci-liturgia-giorno-section-title|$)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const titleHtml = m[1];
    const afterTitle = m[2];
    const divMatch = afterTitle.match(/<div[^>]*class="[^"]*cci-liturgia-giorno-section-content[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
    if (!divMatch) continue;
    const title = cleanText(stripTags(titleHtml));
    const subMatch = afterTitle.match(
      /<h3[^>]*class="[^"]*cci-liturgia-giorno-section-subtitle[^"]*"[^>]*>([\s\S]*?)<\/h3>/i,
    );
    const versettoMatch = afterTitle.match(
      /<p[^>]*class="[^"]*cci-liturgia-giorno-section-versetto[^"]*"[^>]*>([\s\S]*?)<\/p>/i,
    );
    const subtitle = subMatch
      ? cleanText(stripTags(subMatch[1]))
      : versettoMatch
        ? cleanText(stripTags(versettoMatch[1]))
        : "";
    const body = cleanText(stripTags(divMatch[1]));
    if (title && body) sections.push({ title, subtitle, body });
  }
  return sections;
}

function extractOgTitle(html: string): string {
  // 1) Prima prova: <title>...</title> (contiene il nome del santo/celebrazione)
  //    Es: "Liturgia del giorno 02 Maggio 2026 - SANT'ATANASIO, VESCOVO E DOTTORE DELLA CHIESA - MEMORIA - sito ufficiale della CEI - Chiesacattolica.it"
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (titleMatch) {
    let t = decodeHtmlEntities(stripTags(titleMatch[1])).trim();
    // Rimuovi suffisso "- sito ufficiale..."
    t = t.replace(/\s*[-–—]\s*sito\s+ufficiale.*$/i, "").trim();
    // Rimuovi prefisso "Liturgia del giorno DD Mese YYYY -"
    t = t.replace(/^Liturgi[ae]?\s+del(?:l['’]a)?\s+giorno\s+\d{1,2}\s+\w+\s+\d{4}\s*[-–—]\s*/i, "").trim();
    // Rimuovi "Chiesacattolica.it" finale se presente
    t = t.replace(/\s*[-–—]\s*Chiesacattolica\.it\s*$/i, "").trim();
    if (t && !/^\d{6,8}$/.test(t) && !/^Liturgi[ae]\s+del/i.test(t)) {
      return t;
    }
  }
  // 2) Fallback: og:title (di solito contiene solo la data)
  const m = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i);
  if (!m) return "";
  let content = decodeHtmlEntities(m[1]).trim();
  content = content.replace(/^(Liturgi[ae])\s+(del|di|dei)\s+/i, "").trim();
  content = content.replace(/\s*[-–—]\s*\d{6,8}\s*$/, "").trim();
  if (/^\d{6,8}$/.test(content)) content = "";
  return content;
}

function buildUrl(d: Date): string {
  const y = d.getFullYear();
  const mo = String(d.getMonth() + 1).padStart(2, "0");
  const da = String(d.getDate()).padStart(2, "0");
  return `https://www.chiesacattolica.it/liturgia-del-giorno/?data-liturgia=${y}${mo}${da}`;
}

// Su web (browser/preview Expo) il fetch cross-origin è bloccato dal CORS.
// Su React Native (APK Android) non c'è CORS e il fetch è diretto.
// Usiamo proxy CORS pubblici solo in browser, in parallelo (prima risposta valida).
const CORS_PROXIES: Array<(u: string) => string> = [
  (u) => `https://corsproxy.io/?${encodeURIComponent(u)}`,
  (u) => `https://api.allorigins.win/raw?url=${encodeURIComponent(u)}`,
  (u) => `https://api.codetabs.com/v1/proxy?quest=${u}`,
];

const CEI_ACCEPT_HEADERS = {
  "Accept-Language": "it-IT,it;q=0.9",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
} as const;

const CEI_FETCH_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Linux; Android 10) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36",
  ...CEI_ACCEPT_HEADERS,
} as const;

/** Timeout per singolo tentativo. Le Ore CEI pesano ~300 KB (immagine in pagina). */
const CEI_FETCH_TIMEOUT_MS = 25_000;

export function isCeiWebFetch(): boolean {
  // @ts-ignore - "document" esiste solo nei browser
  return typeof document !== "undefined";
}

function isWebEnvironment(): boolean {
  return isCeiWebFetch();
}

const ceiHtmlCache = new Map<string, string>();
const ceiHtmlInflight = new Map<string, Promise<string | null>>();

/** Fetch HTML CEI (Ore, letture). Su APK: diretto; su web: proxy CORS. Ritenta se la rete falla. */
export async function fetchCeiUrl(url: string): Promise<string | null> {
  return withRetries(
    async () => {
      if (!isWebEnvironment()) {
        try {
          return await fetchCeiHtmlViaCandidate(url);
        } catch (e) {
          if (__DEV__) console.log("fetchCeiUrl err:", e);
          return null;
        }
      }
      try {
        return await Promise.any(CORS_PROXIES.map((p) => fetchCeiHtmlViaCandidate(p(url))));
      } catch (e) {
        if (__DEV__) console.log("fetchCeiUrl web err:", e);
        return null;
      }
    },
    {
      attempts: 2,
      delayMs: 500,
      isOk: (html) => !!(html && html.length > 500),
    },
  );
}

async function fetchCeiHtmlOnce(
  candidate: string,
  headers: Record<string, string>,
): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CEI_FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(candidate, { headers, signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const txt = await res.text();
    if (txt.length < 500 || /\"error\":/i.test(txt.substring(0, 200))) {
      throw new Error("Risposta proxy non valida");
    }
    return txt;
  } catch (e) {
    clearTimeout(timer);
    throw e;
  }
}

async function fetchCeiHtmlViaCandidate(candidate: string): Promise<string> {
  try {
    return await fetchCeiHtmlOnce(candidate, { ...CEI_FETCH_HEADERS });
  } catch (e) {
    // Su alcuni Android vecchi User-Agent è un header vietato e il fetch fallisce.
    return await fetchCeiHtmlOnce(candidate, { ...CEI_ACCEPT_HEADERS });
  }
}

async function fetchCeiHtmlUncached(targetDate: Date): Promise<string | null> {
  const url = buildUrl(targetDate);
  if (!isWebEnvironment()) {
    try {
      return await fetchCeiHtmlViaCandidate(url);
    } catch (e) {
      if (__DEV__) console.log("fetchCeiHtml err:", e);
      return null;
    }
  }

  // 1) Proxy locale Metro (stesso origin del preview web) — affidabile in DEV.
  try {
    const y = targetDate.getFullYear();
    const mo = String(targetDate.getMonth() + 1).padStart(2, "0");
    const da = String(targetDate.getDate()).padStart(2, "0");
    const localProxy = `/cei-liturgia?data-liturgia=${y}${mo}${da}`;
    const localTxt = await fetchCeiHtmlViaCandidate(localProxy);
    if (localTxt) return localTxt;
  } catch (e) {
    if (__DEV__) console.log("fetchCeiHtml local proxy:", e);
  }

  // 2) Fallback: proxy CORS pubblici
  const candidates = CORS_PROXIES.map((p) => p(url));
  try {
    return await Promise.any(candidates.map((candidate) => fetchCeiHtmlViaCandidate(candidate)));
  } catch (e) {
    if (__DEV__) console.log("fetchCeiHtml err:", e);
    return null;
  }
}

/** Scarica HTML grezzo dalla pagina CEI del giorno (o via proxy su web). */
export async function fetchCeiHtml(targetDate: Date): Promise<string | null> {
  const iso = localDateStr(targetDate);
  const cached = ceiHtmlCache.get(iso);
  if (cached) return cached;

  let inflight = ceiHtmlInflight.get(iso);
  if (!inflight) {
    inflight = fetchCeiHtmlUncached(targetDate).then((txt) => {
      ceiHtmlInflight.delete(iso);
      if (txt) ceiHtmlCache.set(iso, txt);
      return txt;
    });
    ceiHtmlInflight.set(iso, inflight);
  }
  return inflight;
}

export async function scrapeLiturgy(
  targetDate: Date,
  mode: CelebrationMode = "calendar_day",
  massFormula?: CeiMassFormula,
): Promise<{
  date: string;
  title: string;
  liturgical_color: string;
  readings: Reading[];
  source_url: string;
  error?: string;
}> {
  const url = buildUrl(targetDate);
  const y = targetDate.getFullYear();
  const mo = String(targetDate.getMonth() + 1).padStart(2, "0");
  const da = String(targetDate.getDate()).padStart(2, "0");
  const iso = `${y}-${mo}-${da}`;
  const result = {
    date: iso,
    title: "",
    liturgical_color: "",
    readings: [] as Reading[],
    source_url: url,
  };

  const eveningCtx = getMassEveningChoiceContext(targetDate);
  const html = await fetchCeiHtml(targetDate);
  if (!html) {
    return {
      ...result,
      error: "Impossibile connettersi a chiesacattolica.it",
    };
  }

  let resolved = resolveLiturgyFromCeiHtml(html, targetDate, mode, massFormula);

  if (
    (mode === "solemnity_day" || mode === "sunday_day") &&
    eveningCtx &&
    resolved.readings.length === 0
  ) {
    const solDate = parseLocalDate(eveningFestiveDateISO(eveningCtx));
    const htmlSol = await fetchCeiHtml(solDate);
    if (htmlSol) {
      const fromSol = resolveLiturgyFromCeiHtml(htmlSol, solDate, "calendar_day");
      if (fromSol.readings.length > 0) {
        resolved = fromSol;
        result.source_url = buildUrl(solDate);
      }
    }
  }

  result.title = resolved.title;
  if (resolved.liturgical_color) result.liturgical_color = resolved.liturgical_color;
  result.readings = resolved.readings;

  if (result.readings.length === 0) {
    (result as { error?: string }).error = "Impossibile estrarre le letture dalla pagina.";
  }
  return result;
}