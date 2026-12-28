import {
  decodeHtmlEntities,
  liturgicalFragment,
  flattenLiturgyNodes,
  hasClass,
  hasClassPrefix,
  hasHoursMarkup,
  stripTags,
  topLevelNodes,
  type HtmlNode,
} from "./html";
import { normalizeTypewriterCapAccents } from "../litTextNormalize";
import { hymnConsume, isExactInnoTitle, isInnoMarkerNode, parseCeiHymnsHtml } from "./hymns";
import {
  applyBundledGospelCanticles,
  marianAntiphonsForDate,
  scrubLoneParenLines,
  splitPsalmTitle,
  stripCeiMarianTail,
  repairComplineMarianSection,
} from "./bundled";
import { ensureBenediciteNoGloriaRubric } from "./benediciteRubric";
import { enrichPsalmHeads } from "./psalmHeadings";
import { JOIN_CROSS_MARK, hasJoinCross, normalizeJoinCrossBlocks, stripJoinCross } from "./joinCross";
import { parseLocalDate } from "../dateUtils";
import type { MediaId, OreBlock, OreHourId, ParsedHour, ReadHeadRole } from "./types";

function isMarianTitle(t: string): boolean {
  return /ANTIFONE DELLA BEATA VERGINE/i.test(t) || /antifona della beata vergine/i.test(t);
}

function looksLikePsalmTitle(t: string): boolean {
  return /^(SALMO|CANTICO)\b/i.test(t);
}

/** Nota CEI (`lo_nota`) dopo Gloria d’apertura: rubrica, non testo da recitare. */
function isIntroOmitNote(t: string): boolean {
  return /Questa introduzione si omette/i.test(t);
}

/** Rubrica prima del cantico (es. «Quando il seguente cantico si canta…»): resta in rosso. */
function isCanticleSingingNote(t: string): boolean {
  return /quando il seguente cantico si canta/i.test(t);
}

function psalmHeadFromTitle(text: string, sub = "", cite = ""): OreBlock {
  let { num, name } = splitPsalmTitle(text);
  if (
    !cite &&
    /^(?:[1-3]\s*)?(?:Is|Mt|Mc|Lc|Gv|At|Rm|1\s*Cor|Gal|Ef|Fil|Col|Eb|1\s*Pt|Ap|Dn|Ger|Ez)\b/i.test(name) &&
    /\d/.test(name)
  ) {
    cite = name;
    name = "";
  }
  return {
    k: "psalmHead",
    num,
    name,
    sub: tidyLitText(sub),
    cite: tidyLitText(cite),
  };
}

function tidyLitText(t: string): string {
  return normalizeTypewriterCapAccents(
    t
      .replace(/[\u200B\uFEFF\u200C\u200D]/g, "")
      .replace(/\s+/g, " ")
      .replace(/\s*\bbr\s*$/i, "")
      .replace(/\s*(?:div|span)\s+class\s*=\s*"?\s*$/i, "")
      // Refusi ricorrenti sul CEI
      .replace(/\bintatta a sua fede\b/gi, "intatta la sua fede")
      // Benedictus: il sito scrive «liberàti»; CEI 2008 è «liberati» (Lc 1, 74).
      .replace(/\bliberàti\b/g, "liberati")
      // Cantico Is 66: «cosi» senza accento.
      .replace(/\bcosi\b/gi, (m) => (m[0] === "C" ? "Così" : "così"))
      // Spazio prima del punto (es. Salmo 45 vespri: «la terra .»).
      .replace(/ +([.!?…])/g, "$1")
      .trim(),
  );
}

/** Maiuscola iniziale (è→È) senza toccare V./R./*†/croce di congiunzione. */
function capitalizeLitStart(t: string): string {
  if (t.startsWith(JOIN_CROSS_MARK)) {
    const rest = t.slice(JOIN_CROSS_MARK.length);
    const m = rest.match(/^(\s*)([\s\S]*)$/);
    return JOIN_CROSS_MARK + (m?.[1] || "") + capitalizeLitStart(m?.[2] || "");
  }
  const s = tidyLitText(t);
  if (!s || /^(V\.|R\.|\*|†|—)/.test(s)) return s;
  const ch = s[0];
  if (/[a-zàáâäåèéêëìíîïòóôöùúûüçœæ]/i.test(ch) && ch === ch.toLocaleLowerCase("it-IT")) {
    return ch.toLocaleUpperCase("it-IT") + s.slice(1);
  }
  return s;
}

/** Antifone e primo verso dopo il titolo del salmo/cantico. */
function capitalizePsalmOpenings(blocks: OreBlock[]): OreBlock[] {
  const out: OreBlock[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.k === "rubric" && /ant/i.test(b.lab) && b.text) {
      out.push({ ...b, text: capitalizeLitStart(b.text) });
      continue;
    }
    if (b.k === "stanza" && out[out.length - 1]?.k === "psalmHead" && b.lines.length) {
      const lines = [...b.lines];
      lines[0] = capitalizeLitStart(lines[0]);
      out.push({ ...b, lines });
      continue;
    }
    out.push(b);
  }
  return out;
}

function extractCite(sub: string): { sub: string; cite: string } {
  const flat = sub.replace(/\s+/g, " ").trim();
  const m = flat.match(/^(.*?)(\([^)]+\)\.?)\s*$/);
  if (!m) return { sub: flat, cite: "" };
  return { sub: m[1].trim(), cite: m[2].trim() };
}

function extractRif(inner: string): { title: string; rif: string } {
  const m = inner.match(/<div[^>]*class="[^"]*lo_rif[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
  const rif = m ? stripTags(m[1]) : "";
  const title = stripTags(inner.replace(/<div[^>]*lo_rif[\s\S]*?<\/div>/i, "")).replace(/\s+/g, " ").trim();
  return { title, rif };
}

type VerseLine = { text: string; hang: number };

/** 0 = colonna, 1 = secondo emistichio, 2 = wrap del verso (indentazione CEI più profonda). */
function indentHang(spaces: number): number {
  if (spaces >= 4) return 2;
  if (spaces >= 2) return 1;
  return 0;
}

/**
 * Testo orfano fuori da `lo_versetto`: un solo `<br>` è a capo,
 * `<br><br>` è una strofa nuova (come in coalesceCeiVerseGroups).
 */
function splitOrphanRows(rawRows: string[]): string[][] {
  const groups: string[][] = [];
  let cur: string[] = [];
  let blanks = 0;
  const flush = () => {
    if (cur.some((r) => r.trim())) groups.push(cur);
    cur = [];
  };
  for (const row of rawRows) {
    if (!row.trim()) {
      blanks += 1;
      if (blanks >= 2) flush();
      else cur.push(row);
      continue;
    }
    blanks = 0;
    cur.push(row);
  }
  flush();
  return groups.length ? groups : [rawRows];
}

function pushOrphanVerseGroup(blocks: OreBlock[], rawRows: string[]): void {
  const merged = verseLinesFromRawRows(rawRows);
  const lines = merged.map((l) => tidyLitText(l.text)).filter(Boolean);
  if (!lines.length) return;
  const looseProse =
    lines.length > 0 &&
    lines.every(
      (l) =>
        l.trim().length >= 45 &&
        !/[*†]/.test(l) &&
        !hasJoinCross(l) &&
        l !== JOIN_CROSS_MARK &&
        !/\s\/\s/.test(l) &&
        !/^(V\.|R\.|Ant\.|—)/.test(l.trim()),
    );
  if (looseProse) {
    for (const line of lines) blocks.push({ k: "prose", text: line });
    return;
  }
  if (lines.length === 1 && !/[*†]/.test(lines[0]) && lines[0] !== JOIN_CROSS_MARK && !/^(V\.|R\.)/.test(lines[0])) {
    blocks.push({ k: "prose", text: lines[0] });
    return;
  }
  const hangs = merged.filter((l) => tidyLitText(l.text)).map((l) => l.hang);
  blocks.push({ k: "stanza", lines, hang: hangs });
}

/**
 * Costruisce versetti da righe già spezzate (spazi iniziali = rientro CEI).
 * Prosa senza *†/—: niente rientri (evita &nbsp; spurio nelle letture brevi).
 */
function verseLinesFromRawRows(rawLines: string[]): VerseLine[] {
  const merged: VerseLine[] = [];
  for (const raw of rawLines) {
    if (!raw.trim()) continue;
    // Rientro CEI salvato prima del collapse degli spazi (vedi coalesceCeiVerseGroups).
    const hangMark = raw.match(/\{\{HANG([12])\}\}/);
    let hangBoost = hangMark ? Number(hangMark[1]) : 0;
    const rawBody = raw.replace(/\{\{HANG[12]\}\}/, "");
    const spaces = (rawBody.match(/^[ \t]+/) || [""])[0].length;
    const indent = spaces >= 2;
    const t = rawBody.replace(/\s+/g, " ").trim();
    if (!t) continue;
    const prev = merged[merged.length - 1];
    const joinWrap =
      indent &&
      prev &&
      !/[*†]\s*$/.test(prev.text) &&
      prev.text.length >= 40 &&
      !/^—/.test(t) &&
      !/^(V\.|R\.|Ant\.)/i.test(t);
    if (joinWrap) {
      prev.text = `${prev.text} ${t}`;
      continue;
    }
    // CEI spezza a volte l’ultima parola su un <br> («la» / «lode.»).
    // Un emistichio vero è più lungo, o segue una riga che chiude con *† o con un punto.
    const loneTail =
      prev &&
      /^[A-Za-zÀ-ÿ'’]{2,14}[.!?…]?$/.test(t) &&
      !/[*†.!?…:;]$/.test(prev.text) &&
      prev.text.length >= 18 &&
      !/^—/.test(prev.text) &&
      !/^—/.test(t);
    if (loneTail) {
      prev.text = `${prev.text} ${t}`;
      continue;
    }
      let hang = indentHang(spaces);
      if (/^—/.test(t)) hang = Math.max(hang, 1);
      if (prev && /[*†]\s*$/.test(prev.text)) hang = Math.max(hang, 1);
      // Wrap più profondo del CEI (es. 4–5 &nbsp; dopo un emistichio già rientrato).
      else if (prev && prev.hang > 0 && (spaces >= 4 || hangBoost >= 2)) hang = Math.max(hang, 2);
      // 4 spazi su una riga nuova (es. «Gloria…» nel responsorio) è un rientro lieve.
      // Se la riga chiude con *† è il primo emistichio spezzato (Dn 3: «il Signore, *»): resta profondo.
      if (
        hangBoost >= 2 &&
        !/[*†]\s*$/.test(t) &&
        !(prev && (prev.hang > 0 || /[*†]\s*$/.test(prev.text)))
      ) {
        hangBoost = 1;
      }
      hang = Math.max(hang, hangBoost);
      merged.push({ text: t, hang });
  }
  const withRubrics = mergeLoneRubricLines(merged);
  const hasMarks = withRubrics.some((l) => /[*†]/.test(l.text) || /^—/.test(l.text));
  if (!hasMarks) return withRubrics.map((l) => ({ ...l, hang: 0 }));
  return withRubrics;
}

/**
 * Spezza un lo_versetto CEI in più strofe se ci sono <br><br> (riga vuota voluta).
 * Un solo <br> (anche seguito da \\n nel HTML) non spezza.
 * Es. cantico Tb: «Convertitevi…» e «e allora egli…» nello stesso div.
 *
 * I soli a capo ammessi sono i `<br>` (e i marcatori da serializeRosso per R./V.).
 * I newline «di markup» tra nodi HTML non spezzano: così il responsorio CEI
 * «R. … * risposta.» resta su una riga (sul CEI non c’è <br> tra * e risposta),
 * mentre i salmi restano a due emistichi perché dopo * c’è un <br>.
 */
function coalesceCeiVerseGroups(inner: string): VerseLine[][] {
  const marked = inner
    .replace(/<br\s*\/?>\s*<br\s*\/?>/gi, "{{STANZA_BREAK}}")
    .replace(/<br\s*\/?>/gi, "{{LINE_BREAK}}");
  let text = decodeHtmlEntities(marked.replace(/<[^>]+>/g, "")).replace(/\u00a0/g, " ");
  // Il newline subito dopo <br> è markup, non rientro. Gli &nbsp; che seguono sì.
  text = text.replace(/\{\{(LINE_BREAK|STANZA_BREAK)\}\}[ \t]*\r?\n/g, "{{$1}}");
  text = text.replace(/[\r\n]+/g, " ");
  // Il collapse qui sotto cancellerebbe il rientro. Si marca prima:
  // 4+ spazi = wrap del secondo emistichio, 2–3 = emistichio ordinario.
  text = text.replace(/\{\{LINE_BREAK\}\} {4,}/g, "{{LINE_BREAK}}{{HANG2}}");
  text = text.replace(/\{\{LINE_BREAK\}\} {2,3}/g, "{{LINE_BREAK}}{{HANG1}}");
  text = text
    .replace(/\s+/g, " ")
    .replace(/ ?\{\{LINE_BREAK\}\} ?/g, "\n")
    .replace(/ ?\{\{STANZA_BREAK\}\} ?/g, "{{STANZA_BREAK}}");
  const chunks = text.split("{{STANZA_BREAK}}");
  const groups: VerseLine[][] = [];
  for (const chunk of chunks) {
    const group = verseLinesFromRawRows(chunk.split(/\n/));
    if (group.length) groups.push(group);
  }
  return groups;
}

function blocksFromCoalescedVersetto(inner: string): OreBlock[] {
  const out: OreBlock[] = [];
  for (const group of coalesceCeiVerseGroups(inner)) {
    out.push(...blocksFromVerseLines(group));
  }
  return out;
}

function parseRubricLine(inner: string): OreBlock | null {
  const t = stripTags(inner);
  const m = t.match(/^(V\.|R\.|Ant\.)\s*(.*)$/i);
  if (m) return { k: "rubric", lab: m[1].replace(/\.$/, "."), text: m[2].trim() };
  return null;
}

/** CEI a volte «INTERCESSIONE»; sul cartaceo e in app è sempre «INTERCESSIONI». */
function normalizeSectionTitles(blocks: OreBlock[]): OreBlock[] {
  return blocks.map((b) => {
    if (b.k !== "title") return b;
    const t = b.text.replace(/\s+/g, " ").trim();
    if (/^INTERCESSIONE$/i.test(t)) return { ...b, text: "INTERCESSIONI" };
    return b;
  });
}

function normalizeLab(raw: string): string {
  const t = raw
    .replace(new RegExp(JOIN_CROSS_MARK, "g"), "")
    .replace(/^†\s*/, "")
    .replace(/\s+/g, " ")
    .trim();
  if (/^V\.?$/i.test(t)) return "V.";
  if (/^R\.?$/i.test(t)) return "R.";
  return t;
}

function isAntiphonLabel(t: string): boolean {
  const s = t.replace(/\s+/g, " ").trim();
  return (
    /^\d+\s*ant\.$/i.test(s) ||
    /^Ant\.\s*al\s+(Ben|Magn)\.$/i.test(s) ||
    /^Ant\.$/i.test(s)
  );
}

function gospelCanticleKindFromBlock(b: OreBlock): "mag" | "ben" | null {
  const t =
    b.k === "title" ? b.text : b.k === "psalmHead" ? `${b.num} ${b.name}` : "";
  if (!t) return null;
  if (/CANTICO DELLA BEATA|CANTICO DI MARIA|\bMAGNIFICAT\b/i.test(t)) return "mag";
  if (/CANTICO DI ZACCARIA|\bBENEDICTUS\b/i.test(t)) return "ben";
  return null;
}

/**
 * Il CEI a volte stampa numeri sbagliati (es. «3 ant.» al posto di «1 ant.» nella salmodia).
 * Rinumera 1, 2, 3… nell’ordine delle antifone distinte (inizio/fine salmo ripetono lo stesso testo).
 */
function salmodiaAntiphonKey(text: string): string {
  return stripJoinCross(text)
    .replace(/['’]/g, "'")
    .toLowerCase();
}

function antiphonTextKeepJoinCross(raw: string): string {
  const core = stripJoinCross(raw).replace(/\s+/g, " ").trim();
  if (!core) return core;
  return hasJoinCross(raw) ? `${core} ${JOIN_CROSS_MARK}`.replace(/\s+/g, " ").trim() : core;
}

export function renumberSalmodiaAntiphons(blocks: OreBlock[]): OreBlock[] {
  let seq = 0;
  const labByText = new Map<string, string>();
  return blocks.map((b) => {
    if (b.k !== "rubric" || !/^\d+\s*ant\.$/i.test(b.lab)) return b;
    const raw = (b.text || "").replace(/\s+/g, " ").trim();
    if (!raw) return b;
    const key = salmodiaAntiphonKey(raw);
    const text = antiphonTextKeepJoinCross(raw);
    if (!key) return { ...b, text };
    const hit = labByText.get(key);
    if (hit) return { ...b, lab: hit, text };
    seq += 1;
    const lab = `${seq} ant.`;
    labByText.set(key, lab);
    return { ...b, lab, text };
  });
}

/** Il CEI a volte abbrevia «Ant. al Ben.» anche ai vespri (Magnificat). */
function normalizeGospelCanticleAntLabels(blocks: OreBlock[]): OreBlock[] {
  const window = 48;
  return blocks.map((b, i) => {
    if (b.k !== "rubric" || !/^Ant\.\s*al\s+(Ben|Magn)\.?$/i.test(b.lab)) return b;
    let kind: "mag" | "ben" | null = null;
    for (let j = i + 1; j < Math.min(blocks.length, i + window); j++) {
      const g = gospelCanticleKindFromBlock(blocks[j]);
      if (g) {
        kind = g;
        break;
      }
      if (
        blocks[j].k === "title" &&
        /^(INTERCESSION(?:E|I)?|ORAZIONE|INVOCAZIONI|PREGHIERA)\b/i.test(blocks[j].text)
      ) {
        break;
      }
    }
    if (!kind) {
      for (let j = i - 1; j >= Math.max(0, i - window); j--) {
        const g = gospelCanticleKindFromBlock(blocks[j]);
        if (g) {
          kind = g;
          break;
        }
      }
    }
    if (kind === "mag" && /^Ant\.\s*al\s+Ben\.?$/i.test(b.lab)) return { ...b, lab: "Ant. al Magn." };
    if (kind === "ben" && /^Ant\.\s*al\s+Magn\.?$/i.test(b.lab)) return { ...b, lab: "Ant. al Ben." };
    return b;
  });
}

/**
 * `lo_rosso` con solo † = croce di congiunzione (antifona = inizio/fine salmo).
 * `lo_rosso` con solo * = asterisco liturgico (es. risposta del responsorio): conservalo.
 * Non eliminarlo: sul CEI marca la parte ripetuta da chi risponde.
 */
function stripDecorativeRosso(inner: string): string {
  return inner
    .replace(
      /<div[^>]*class="[^"]*lo_rosso[^"]*"[^>]*>\s*(?:<br\s*\/?>|&nbsp;|\s)*(?:&dagger;|†)(?:&nbsp;|\s|<br\s*\/?>)*<\/div>/gi,
      JOIN_CROSS_MARK,
    )
    .replace(
      /<div[^>]*class="[^"]*lo_rosso[^"]*"[^>]*>\s*(?:<br\s*\/?>|&nbsp;|\s)*(?:\*)(?:&nbsp;|\s|<br\s*\/?>)*<\/div>/gi,
      " * ",
    );
}

/** Il nodo contiene solo la citazione di edizione, non la fonte. */
function editionCiteOnly(text: string, editionEarly: string): boolean {
  const t = text.replace(/\s+/g, " ").trim();
  if (!t) return !!editionEarly;
  if (isEditionCiteTitle(t)) return true;
  return !!editionEarly && t === editionEarly;
}

function withoutEditionCite(text: string, editionEarly: string): string {
  if (!editionEarly) return text;
  return text.replace(editionEarly, "").replace(/\s+/g, " ").trim();
}

function isEditionCiteTitle(t: string): boolean {
  const s = t.replace(/\s+/g, " ").trim();
  // Citazioni di edizione CEI spesso in lo_titolo centrato: (Disc. …), (Nn. …; CCL …)
  if (!/^\(/.test(s)) return false;
  if (/\)$/.test(s) && /\b(?:Disc\.|Nn\.|Capp\.|Om\.|CCL|CSEL|SCh|PG|PL|Lib\.|Lett\.|Funk|Opera omnia|Cisterc|ed\.\s*Cisterc)\b/i.test(s)) {
    return true;
  }
  return /^\([^)]*(?:Disc\.|Nn\.|Capp\.|Om\.|CCL|CSEL|SCh|PG|PL|Lib\.|Lett\.|Funk)\b[^)]*\)/i.test(s);
}

function editionCiteFromHtmlInner(inner: string): string {
  const re = /<div[^>]*class="[^"]*lo_rosso[^"]*"[^>]*>([\s\S]*?)<\/div>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(inner))) {
    const t = tidyLitText(stripTags(m[1]));
    if (isEditionCiteTitle(t)) return t;
  }
  return "";
}

/** Fonte patristica con citazione editoriale in coda: «…martire (Capp. …)». */
function peelEditionFromSourceLine(line: string): { source: string; edition: string } {
  const flat = line.replace(/\s+/g, " ").trim();
  const m = flat.match(
    /^([\s\S]+?)\s+(\([^)]*(?:\bCapp\.|\bDisc\.|\bCCL\b|\bCSEL\b|\bFunk\b|\bLett\.|\bOpera omnia|\bNn\.)[^)]*\))\s*$/i,
  );
  if (m && isReadingSourceLine(m[1])) return { source: m[1].trim(), edition: m[2].trim() };
  return { source: flat, edition: "" };
}

function reorderReadingHeads(blocks: OreBlock[]): OreBlock[] {
  const rank: Record<ReadHeadRole, number> = { source: 0, ref: 1, edition: 2, theme: 3 };
  const out: OreBlock[] = [];
  let i = 0;
  while (i < blocks.length) {
    const b = blocks[i];
    if (b.k === "title" && /^(PRIMA|SECONDA)\s+LETTURA\b/i.test(b.text)) {
      out.push(b);
      i += 1;
      const heads: OreBlock[] = [];
      while (i < blocks.length && blocks[i].k === "readHead") {
        heads.push(blocks[i]);
        i += 1;
      }
      heads.sort((a, bb) => rank[(a as Extract<OreBlock, { k: "readHead" }>).role] - rank[(bb as Extract<OreBlock, { k: "readHead" }>).role]);
      out.push(...heads);
      continue;
    }
    out.push(b);
    i += 1;
  }
  return out;
}

function splitEmbeddedReadingEditions(blocks: OreBlock[]): OreBlock[] {
  const out: OreBlock[] = [];
  for (const b of blocks) {
    if (b.k === "readHead" && b.role === "source") {
      const { source, edition } = peelEditionFromSourceLine(b.text);
      if (edition) {
        out.push({ k: "readHead", role: "source", text: source });
        out.push({ k: "readHead", role: "edition", text: edition });
        continue;
      }
    }
    out.push(b);
  }
  return out;
}

/** Rif. biblico ancora nella riga fonte (CEI compatto / cache legacy). */
function splitEmbeddedReadingRefs(blocks: OreBlock[]): OreBlock[] {
  const out: OreBlock[] = [];
  for (const b of blocks) {
    if (b.k === "readHead" && b.role === "source") {
      const { source, ref } = splitReadingSourceAndRef(b.text);
      if (ref) {
        out.push({ k: "readHead", role: "source", text: source });
        out.push({ k: "readHead", role: "ref", text: ref });
        continue;
      }
    }
    out.push(b);
  }
  return out;
}

/** «I (1-9)», «II (10-13)»: titolo di sezione del salmo, non frase-tono. */
function isPsalmPartMarker(t: string): boolean {
  return /^[IVXLCDM]{1,6}\s*\(\d[\d\s,–\-]*\)$/.test(t.replace(/\s+/g, " ").trim());
}

function normalizePsalmPart(t: string): string {
  const m = t.replace(/\s+/g, " ").trim().match(/^([IVXLCDM]{1,6})\s*(\([^)]+\))$/);
  if (!m) return t.replace(/\s+/g, " ").trim();
  return `${m[1]} ${m[2].replace(/\s+/g, "")}`;
}

/**
 * Il CEI a volte chiude male il sottotitolo e ci incolla «I (1-9)».
 * Lo stacca, così resta titolo in oro come «II (10-13)».
 */
function peelPsalmPartMarker(text: string): { text: string; part: string } {
  const flat = text.replace(/\s+/g, " ").trim();
  if (isPsalmPartMarker(flat)) return { text: "", part: normalizePsalmPart(flat) };
  const m = flat.match(/^(.*\S)\s+([IVXLCDM]{1,6})\s*(\(\d[\d\s,–\-]*\))\s*$/);
  if (!m) return { text: flat, part: "" };
  return { text: m[1].trim(), part: normalizePsalmPart(`${m[2]} ${m[3]}`) };
}

function splitCaptionParts(raw: string): { sub: string; cite: string; part: string } {
  const peeled = peelPsalmPartMarker(raw);
  const parsed = extractCite(peeled.text);
  return { sub: parsed.sub, cite: parsed.cite, part: peeled.part };
}

function isReadingSourceLine(t: string): boolean {
  const s = t.replace(/\s+/g, " ").trim();
  return /^(?:Dal|Dalla|Dallo|Dai|Dalle|Dall['’])(?:\s|[«"“'’])/i.test(s);
}

function isReadingSectionTitle(b: OreBlock | undefined): boolean {
  return !!(b && b.k === "title" && /^(PRIMA|SECONDA)\s+LETTURA\b/i.test(b.text));
}

/** Dopo PRIMA/SECONDA LETTURA e prima del corpo (fonte, rif., tema). */
function isInUfficioReadingHead(blocks: OreBlock[]): boolean {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b.k === "omit") continue;
    if (isReadingSectionTitle(b)) return true;
    if (b.k === "readHead") return true;
    if (b.k === "prose" || b.k === "stanza" || b.k === "hymn") return false;
    if (b.k === "title") return false;
    return false;
  }
  return false;
}

function pushReadHead(blocks: OreBlock[], role: ReadHeadRole, text: string) {
  const t = text.replace(/\s+/g, " ").trim();
  if (t) blocks.push({ k: "readHead", role, text: t });
}

function peelLetturaTitleFromSub(text: string): { sectionTitle: string; tail: string } | null {
  const m = text.replace(/\s+/g, " ").trim().match(/^(PRIMA|SECONDA)\s+LETTURA\s+([\s\S]+)$/i);
  if (!m) return null;
  return { sectionTitle: `${m[1].toUpperCase()} LETTURA`, tail: m[2].trim() };
}

function isReadingRefOnlyLine(t: string): boolean {
  return /^\d[\d,\s.\-–]+$/i.test(t.replace(/\s+/g, " ").trim());
}

/** Fonte (+ lo_rif) subito dopo lo_titolo PRIMA/SECONDA LETTURA, prima dei sottotitoli. */
function takeReadingSourcePrefix(nodes: HtmlNode[], start: number, blocks: OreBlock[]): number | null {
  let j = start;
  const chunks: string[] = [];
  let rif = "";
  const stopAt = (n: HtmlNode) =>
    n.kind === "el" &&
    (hasClass(n.cls, "lo_titolo") ||
      hasClass(n.cls, "lo_versetto") ||
      hasClassPrefix(n.cls, "lo_sottotitolo"));

  while (j < nodes.length) {
    const n = nodes[j];
    if (n.kind === "br") {
      j += 1;
      continue;
    }
    if (n.kind === "text") {
      const t = tidyLitText(decodeHtmlEntities(n.text));
      if (t) chunks.push(t);
      j += 1;
      continue;
    }
    if (n.kind === "el" && hasClassPrefix(n.cls, "lo_rif")) {
      rif = tidyLitText(stripTags(n.inner));
      j += 1;
      continue;
    }
    if (stopAt(n)) break;
    if (n.kind === "el" && !isLo(n.cls)) {
      const inner = topLevelNodes(n.inner);
      let k = 0;
      let got = false;
      while (k < inner.length) {
        const c = inner[k];
        if (c.kind === "br") {
          k += 1;
          continue;
        }
        if (c.kind === "text") {
          const t = tidyLitText(decodeHtmlEntities(c.text));
          if (t) {
            chunks.push(t);
            got = true;
          }
          k += 1;
          continue;
        }
        if (c.kind === "el" && hasClassPrefix(c.cls, "lo_rif")) {
          rif = tidyLitText(stripTags(c.inner));
          k += 1;
          got = true;
          continue;
        }
        if (c.kind === "el" && stopAt(c)) break;
        break;
      }
      if (got) {
        j += 1;
        continue;
      }
    }
    break;
  }
  const joined = chunks.join(" ").replace(/\s+/g, " ").trim();
  if (!joined || !isReadingSourceLine(joined)) return null;
  const { source, ref } = splitReadingSourceAndRef(joined);
  pushReadHead(blocks, "source", source);
  const r = ref || rif;
  if (r) pushReadHead(blocks, "ref", r);
  return j;
}

function pushReadingSubtitoloFromNode(blocks: OreBlock[], node: HtmlNode) {
  if (node.kind !== "el") return;
  if (hasClass(node.cls, "lo_sottotitolorosso")) {
    const editionEarly = editionCiteFromHtmlInner(node.inner);
    if (editionEarly && isInUfficioReadingHead(blocks)) {
      pushReadHead(blocks, "edition", editionEarly);
      return;
    }
    const t = tidyLitText(stripTags(node.inner));
    if (!t) return;
    if (isEditionCiteTitle(t) && isInUfficioReadingHead(blocks)) {
      pushReadHead(blocks, "edition", t);
      return;
    }
    if (isInUfficioReadingHead(blocks)) pushReadHead(blocks, "theme", t);
    else blocks.push({ k: "sub", text: t });
    return;
  }
  if (hasClass(node.cls, "lo_sottotitolonoi")) {
    const editionEarly = editionCiteFromHtmlInner(node.inner);
    const { title, rif } = extractRif(node.inner);
    const t = tidyLitText(title || stripTags(node.inner));
    if (isInUfficioReadingHead(blocks) && editionCiteOnly(t, editionEarly)) {
      pushReadHead(blocks, "edition", editionEarly || t);
      return;
    }
    if (!t) return;
    if (isReadingSourceLine(t) || isInUfficioReadingHead(blocks)) {
      const { source, ref } = splitReadingSourceAndRef(t);
      pushReadHead(blocks, "source", source);
      if (ref) pushReadHead(blocks, "ref", ref);
      else if (rif.trim()) pushReadHead(blocks, "ref", rif.trim());
    } else blocks.push({ k: "sub", text: t });
    return;
  }
  const t = stripTags(node.inner).replace(/\s+/g, " ").trim();
  if (t) blocks.push({ k: "sub", text: t });
}

/** Riferimento biblico incollato in coda alla fonte (parser legacy / CEI compatto). */
function splitReadingSourceAndRef(line: string): { source: string; ref: string } {
  const flat = line.replace(/\s+/g, " ").trim();
  const m = flat.match(/^([\s\S]+?)\s+(\d[\d\s,.\-–]+\s*-\s*[\d\s,.\-–]+)\s*$/);
  if (m && isReadingSourceLine(m[1])) return { source: m[1].trim(), ref: m[2].trim() };
  const mEnd = flat.match(/^(.+)\s+(\d+,\s*\d+(?:\s*[-–]\s*[\d\s,]+)?)\s*$/);
  if (mEnd && isReadingSourceLine(mEnd[1])) return { source: mEnd[1].trim(), ref: mEnd[2].trim() };
  const m2 = flat.match(/^([\s\S]+?)\s+(\d+,\s*\d[\d\s,.\-–]*)\s*$/);
  if (m2 && isReadingSourceLine(m2[1])) return { source: m2[1].trim(), ref: m2[2].trim() };
  return { source: flat, ref: "" };
}

function lastMeaningful(blocks: OreBlock[]): OreBlock | undefined {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b.k === "omit") continue;
    return b;
  }
  return undefined;
}

function peelEmbeddedResponsoryR(nodes: HtmlNode[], i: number, title: string): string {
  const m = title.match(/^(RESPONSORIO(?:\s+BREVE)?)\s+R\.?\s*$/i);
  if (!m) return title;
  const at = gapUntilContent(nodes, i + 1);
  const nxt = nodes[at];
  if (nxt && nxt.kind === "text") {
    const body = nxt.text.replace(/^\s+/, "");
    if (!/^R\./i.test(body.trim())) nxt.text = `R. ${body}`;
  } else {
    nodes.splice(at, 0, { kind: "text", text: "R." });
  }
  return m[1].replace(/\s+/g, " ").trim();
}

function gapUntilContent(nodes: HtmlNode[], i: number): number {
  let j = i;
  while (j < nodes.length) {
    const n = nodes[j];
    if (n.kind === "br") {
      j += 1;
      continue;
    }
    if (n.kind === "text" && !decodeHtmlEntities(n.text).replace(/\u00a0/g, " ").trim()) {
      j += 1;
      continue;
    }
    break;
  }
  return j;
}

/** Righe del sottotitolo. Se il CEI ci incolla il primo versetto (*†), lo stacca. */
function splitCaptionVerse(inner: string): { caption: string; verse: OreBlock | null } {
  const parts = inner.split(/<br\s*\/?>/i);
  const cut = parts.findIndex((p) => /[*†]|&dagger;/i.test(p));
  if (cut < 0) return { caption: tidyLitText(stripTags(inner)), verse: null };
  const caption = tidyLitText(stripTags(parts.slice(0, cut).join(" ")));
  const stanza = blocksFromCoalescedVersetto(parts.slice(cut).join("<br/>")).find((b) => b.k === "stanza");
  return { caption, verse: stanza?.k === "stanza" ? stanza : null };
}

function consumeSubAfterPsalm(
  nodes: HtmlNode[],
  i: number,
): { sub: string; cite: string; skip: number; verse: OreBlock | null; part: string } {
  let sub = "";
  let cite = "";
  let part = "";
  let verse: OreBlock | null = null;
  const at = gapUntilContent(nodes, i);
  const n = nodes[at];
  if (!n || n.kind !== "el") return { sub, cite, skip: 0, verse, part };
  const takeCaption = (caption: string, verseBlock: OreBlock | null) => {
    const parsed = splitCaptionParts(caption);
    sub = parsed.sub;
    cite = parsed.cite;
    part = parsed.part;
    if (verseBlock) verse = verseBlock;
  };
  // lo_sottotitolonoi = nome tematico (come lo_sottotitolorosso), non la frase-tono.
  if (
    hasClassPrefix(n.cls, "lo_sottotitolo") &&
    !hasClass(n.cls, "lo_sottotitolorosso") &&
    !hasClass(n.cls, "lo_sottotitolonoi")
  ) {
    const split = splitCaptionVerse(n.inner);
    if (split.verse) takeCaption(split.caption, split.verse);
    else {
      const parsed = splitCaptionParts(stripTags(n.inner));
      sub = parsed.sub;
      cite = parsed.cite;
      part = parsed.part;
      const innerVerse = topLevelNodes(n.inner).find((x) => x.kind === "el" && hasClass(x.cls, "lo_versetto"));
      if (innerVerse && innerVerse.kind === "el" && !sub) {
        const parsed2 = splitCaptionParts(stripTags(innerVerse.inner));
        sub = parsed2.sub;
        cite = parsed2.cite || cite;
        part = parsed2.part || part;
      }
    }
    return { sub, cite, skip: at - i + 1, verse, part };
  }
  if (hasClass(n.cls, "lo_versetto") || hasClass(n.cls, "lo_strofa")) {
    const kids = topLevelNodes(n.inner);
    const innerSub = kids.find((x) => x.kind === "el" && hasClassPrefix(x.cls, "lo_sottotitolo"));
    if (innerSub && innerSub.kind === "el") {
      const split = splitCaptionVerse(innerSub.inner);
      takeCaption(split.verse ? split.caption : stripTags(innerSub.inner), split.verse);
      const leftover = kids
        .filter((x) => x !== innerSub)
        .map((x) => (x.kind === "el" ? stripTags(x.inner) : x.kind === "text" ? x.text : ""))
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      // Se il CEI mette i versetti (e a volte il resto dell'ora) nello stesso lo_versetto,
      // non saltare il nodo: altrimenti si perdono Benedictus, invocazioni, orazione.
      if (leftover.length < 40) return { sub, cite, skip: at - i + 1, verse, part };
      n.inner = removeFirstClassDiv(n.inner, "lo_sottotitolo");
      return { sub, cite, skip: at - i, verse, part };
    }
    const t = stripTags(n.inner);
    if (t && t.length < 80 && !/[*†]/.test(t) && !/lo_antifona/.test(n.inner) && !/lo_versetto/.test(n.inner)) {
      const peeled = peelPsalmPartMarker(t);
      return { sub: peeled.text, cite: "", skip: at - i + 1, verse: null, part: peeled.part };
    }
  }
  return { sub, cite, skip: 0, verse, part };
}

/** Lettura con cantico in righe brevi: una strofa sola, la prosa resta a paragrafi. */
function isWrappedProse(lines: VerseLine[]): boolean {
  if (lines.length < 2) return false;
  const cont = lines.slice(1).filter((l) => /^[a-zàèéìòù]/.test(l.text.trim())).length;
  return cont >= Math.ceil((lines.length - 1) / 2);
}

function blocksFromReadingLines(lines: VerseLine[]): OreBlock[] {
  const out: OreBlock[] = [];
  const tight = (l: VerseLine) => {
    const s = l.text.trim();
    return s.length > 0 && s.length <= 80;
  };
  let i = 0;
  while (i < lines.length) {
    if (!tight(lines[i])) {
      out.push({ k: "prose", text: lines[i].text });
      i += 1;
      continue;
    }
    let j = i + 1;
    while (j < lines.length && tight(lines[j])) j += 1;
    const run = lines.slice(i, j);
    if (run.length >= 4 && !isWrappedProse(run)) out.push(stanzaFromLines(run));
    else if (run.length >= 4) out.push({ k: "prose", text: run.map((l) => l.text).join(" ") });
    else for (const l of run) out.push({ k: "prose", text: l.text });
    i = j;
  }
  return out;
}

function takeHymn(nodes: HtmlNode[], i: number, blocks: OreBlock[]): number | null {
  const hymns = parseCeiHymnsHtml(restToHtml(nodes.slice(i)));
  if (!hymns.length) return null;
  const { count, tail } = hymnConsume(nodes.slice(i));
  const consumed = Math.max(1, count);
  blocks.push({ k: "hymn", hymns });
  if (tail.length) nodes.splice(i + consumed, 0, ...tail);
  return consumed;
}

function restToHtml(nodes: HtmlNode[]): string {
  return nodes
    .map((n) =>
      n.kind === "el"
        ? `<${n.tag} class="${n.cls}">${n.inner}</${n.tag}>`
        : n.kind === "br"
          ? "<br/>"
          : n.text,
    )
    .join("");
}

function expandIfNestedLiturgy(node: HtmlNode): HtmlNode[] | null {
  if (node.kind !== "el") return null;
  const inner = topLevelNodes(node.inner);
  const lit = inner.filter((n) => n.kind === "el" && isLo(n.cls));
  if (lit.length === 0) return null;
  // Non aprire titolo/sottotitolo: restano un blocco unico.
  if (hasClass(node.cls, "lo_titolo") || hasClassPrefix(node.cls, "lo_sottotitolo")) return null;
  const nestedHours = lit.filter(
    (n) =>
      n.kind === "el" &&
      (hasClass(n.cls, "lo_titolo") ||
        hasClass(n.cls, "lo_versetto") ||
        hasClass(n.cls, "lo_strofa") ||
        hasClass(n.cls, "lo_antifona") ||
        hasClassPrefix(n.cls, "lo_sottotitolo")),
  );
  if (!nestedHours.length) return null;
  // lo_versetto con titoli/sottotitoli annidati, oppure wrapper neutri (es. class=center
  // intorno a lo_sottotitolorosso della lettura dell'Ufficio).
  if (hasClass(node.cls, "lo_versetto") || hasClass(node.cls, "lo_strofa") || !isLo(node.cls)) {
    if (isInnoMarkerNode(node)) return null;
    return flattenKeepText(inner);
  }
  return null;
}

function isLo(cls: string): boolean {
  return cls.split(/\s+/).some((c) => c.startsWith("lo_"));
}

function flattenKeepText(nodes: HtmlNode[]): HtmlNode[] {
  const out: HtmlNode[] = [];
  for (const n of nodes) {
    if (n.kind === "br") continue;
    if (n.kind === "text") {
      if (n.text.replace(/\s+/g, " ").trim()) out.push(n);
      continue;
    }
    out.push(n);
  }
  return out;
}

function blocksFromAntiphonal(inner: string): OreBlock[] {
  const nodes = topLevelNodes(stripDecorativeRosso(inner));
  const out: OreBlock[] = [];
  let lab = "";
  let acc: string[] = [];
  const flush = () => {
    const text = tidyLitText(acc.join(" "));
    if (lab || text) {
      out.push({ k: "rubric", lab: normalizeLab(lab), text });
    }
    lab = "";
    acc = [];
  };
  for (const n of nodes) {
    if (
      n.kind === "el" &&
      (hasClass(n.cls, "lo_cersetto") || (!isLo(n.cls) && /lo_antifona/i.test(n.inner)))
    ) {
      out.push(...blocksFromAntiphonal(n.inner));
      continue;
    }
    if (n.kind === "el" && (hasClass(n.cls, "lo_antifona") || hasClass(n.cls, "lo_rosso"))) {
      const raw = stripTags(n.inner).replace(/\s+/g, " ").trim();
      if (!raw || raw === "*") continue;
      if (raw === "†" || raw === JOIN_CROSS_MARK) {
        acc.push(JOIN_CROSS_MARK);
        continue;
      }
      if (hasClass(n.cls, "lo_antifona") || isAntiphonLabel(raw) || /^(V\.?|R\.?)$/i.test(raw)) {
        if (lab || acc.length) flush();
        lab = raw;
        continue;
      }
    }
    if (n.kind === "br") continue;
    if (n.kind === "text") {
      const t = stripTags(n.text);
      if (t) acc.push(t);
      continue;
    }
    if (n.kind === "el") {
      const t = stripTags(n.inner);
      if (t === "†" || t === JOIN_CROSS_MARK) {
        acc.push(JOIN_CROSS_MARK);
        continue;
      }
      if (t && t !== "*") acc.push(t);
    }
  }
  flush();
  return out.filter((b) => b.k !== "rubric" || !!(b.lab || b.text));
}

function serializeRosso(inner: string): string {
  return inner.replace(/<div[^>]*class="[^"]*lo_rosso[^"]*"[^>]*>([\s\S]*?)<\/div>/gi, (_m, body) => {
    const t = stripTags(body).replace(/\s+/g, " ").trim();
    if (t === "†") return JOIN_CROSS_MARK;
    if (t === "*") return ` ${t} `;
    // Marcatori (non \n grezzi): i newline di markup non devono spezzare
    // «R. … * risposta» del responsorio CEI (lì non c’è <br> tra * e risposta).
    if (/^R\.?$/i.test(t)) return "{{LINE_BREAK}}R. ";
    if (/^V\.?$/i.test(t)) return "{{LINE_BREAK}}V. ";
    if (isAntiphonLabel(t)) return `{{LINE_BREAK}}${t}{{LINE_BREAK}}`;
    if (t === "—" || t === "–" || t === "-") return "{{LINE_BREAK}}— ";
    // «N.,» e il trattino della risposta nello stesso lo_rosso (vespri feriali).
    const gluedDash = t.match(/^(.*?)\s*[—–]\s*(.*)$/);
    if (gluedDash && gluedDash[1].trim()) {
      const before = gluedDash[1].trim();
      const after = gluedDash[2].trim();
      return ` ${before} {{LINE_BREAK}}— ${after}${after ? " " : ""}`;
    }
    return ` ${t} `;
  });
}

function mergeLoneRubricLines(lines: VerseLine[]): VerseLine[] {
  const out: VerseLine[] = [];
  for (let i = 0; i < lines.length; i++) {
    const cur = lines[i].text.trim();
    // Croce di congiunzione sola → inizio della riga successiva (come sul CEI).
    if (cur === JOIN_CROSS_MARK && lines[i + 1]) {
      const next = lines[i + 1].text.replace(/^\s+/, "");
      out.push({
        text: `${JOIN_CROSS_MARK} ${next}`,
        hang: lines[i + 1].hang,
      });
      i += 1;
      continue;
    }
    // Asterisco di risposta/flessa solo → in coda alla riga precedente
    // (es. responsorio: «Ci nutri, Signore,» + «*» + «con fiore…»).
    if (
      cur === "*" &&
      out.length > 0 &&
      !/[*†]\s*$/.test(out[out.length - 1].text) &&
      !hasJoinCross(out[out.length - 1].text)
    ) {
      const prev = out[out.length - 1];
      prev.text = `${prev.text.replace(/\s+$/, "")} *`;
      continue;
    }
    // Responsorio CEI: «R. … *» + risposta sullo stesso verso (senza <br>) → una riga.
    // I salmi restano a due emistichi: lì dopo * c’è un <br>, e la riga non inizia con R.
    if (
      out.length > 0 &&
      /\*\s*$/.test(out[out.length - 1].text) &&
      /^R\./i.test(out[out.length - 1].text.trim()) &&
      !/^(V\.|R\.|Ant\.|—|\*)/i.test(cur) &&
      !hasJoinCross(cur)
    ) {
      const prev = out[out.length - 1];
      prev.text = `${prev.text.replace(/\s+$/, "")} ${cur}`;
      continue;
    }
    // Trattino di flessione del cantico (es. Anna: «…mio Dio.» + «—»), non l’invocazione.
    // L’invocazione ha il trattino come inizio della risposta; qui il verso precedente
    // è un emistichio (la riga prima chiude con *†, oppure questa stessa riga).
    if (/^—\s*$/.test(cur) && out.length > 0) {
      const prev = out[out.length - 1];
      const before = out.length >= 2 ? out[out.length - 2] : null;
      const flexOnHemistich =
        !/^—/.test(prev.text) &&
        ((before != null && /[*†]\s*$/.test(before.text)) || /[*†]\s*$/.test(prev.text));
      if (flexOnHemistich) {
        prev.text = `${prev.text.replace(/\s+$/, "")} —`;
        continue;
      }
    }
    // «* testo» all’inizio riga → * in coda alla precedente, testo resta qui
    if (
      /^\*\s+\S/.test(cur) &&
      out.length > 0 &&
      !/[*†]\s*$/.test(out[out.length - 1].text) &&
      !hasJoinCross(out[out.length - 1].text)
    ) {
      const prev = out[out.length - 1];
      // Stesso caso responsorio se la riga precedente è un R.
      if (/^R\./i.test(prev.text.trim())) {
        prev.text = `${prev.text.replace(/\s+$/, "")} * ${cur.replace(/^\*\s+/, "")}`;
        continue;
      }
      prev.text = `${prev.text.replace(/\s+$/, "")} *`;
      out.push({
        text: cur.replace(/^\*\s+/, ""),
        hang: Math.max(lines[i].hang, 1),
      });
      continue;
    }
    if (/^(V\.|R\.|\*|†|—)\s*$/.test(cur) && lines[i + 1]) {
      out.push({
        text: `${cur} ${lines[i + 1].text}`,
        hang: Math.max(lines[i].hang, /^—/.test(cur) ? 1 : 0),
      });
      i += 1;
    } else {
      out.push(lines[i]);
    }
  }
  return out;
}

/**
 * Croce di congiunzione sola → inizio della riga/strofa successiva (come sul CEI).
 * Copre: strofa intera = †; oppure † in coda a una strofa con altre righe.
 */
function mergeLoneJoinCrossBlocks(blocks: OreBlock[]): OreBlock[] {
  const out: OreBlock[] = [];
  for (let i = 0; i < blocks.length; i++) {
    let b = blocks[i];
    const next = blocks[i + 1];

    // † sola come unica riga della strofa → fusione sulla strofa successiva
    if (
      b.k === "stanza" &&
      b.lines.length === 1 &&
      b.lines[0].trim() === JOIN_CROSS_MARK &&
      next &&
      next.k === "stanza" &&
      next.lines.length > 0
    ) {
      const lines = [`${JOIN_CROSS_MARK} ${next.lines[0].replace(/^\s+/, "")}`, ...next.lines.slice(1)];
      const hang = next.hang ? [next.hang[0] ?? 0, ...next.hang.slice(1)] : undefined;
      out.push({ k: "stanza", lines, hang });
      i += 1;
      continue;
    }

    // † in coda a una strofa (stesso lo_versetto del CEI) → fusione sulla strofa successiva
    if (
      b.k === "stanza" &&
      b.lines.length > 1 &&
      b.lines[b.lines.length - 1].trim() === JOIN_CROSS_MARK &&
      next &&
      next.k === "stanza" &&
      next.lines.length > 0
    ) {
      const kept = b.lines.slice(0, -1);
      const keptHang = b.hang?.slice(0, -1);
      out.push({
        k: "stanza",
        lines: kept,
        hang: keptHang,
      });
      const lines = [`${JOIN_CROSS_MARK} ${next.lines[0].replace(/^\s+/, "")}`, ...next.lines.slice(1)];
      const hang = next.hang ? [next.hang[0] ?? 0, ...next.hang.slice(1)] : undefined;
      out.push({ k: "stanza", lines, hang });
      i += 1;
      continue;
    }

    if (b.k === "stanza" && b.lines.length > 1) {
      const merged = mergeLoneRubricLines(b.lines.map((text, j) => ({ text, hang: b.hang?.[j] ?? 0 })));
      b = {
        k: "stanza",
        lines: merged.map((l) => l.text),
        hang: merged.map((l) => l.hang),
      };
    }
    out.push(b);
  }
  return out;
}

/**
 * CEI digitale (Salmo 94, invitatorio / Lodi): † spuria dopo «Non indurite il cuore, *»;
 * * al posto di † prima di «mi misero…». Forma libri / latino: come a Merìba… senza †; † su «dove mi tentarono…».
 */
function repairPsalm94FlexLine(line: string): string {
  let t = line;
  t = t.replace(/,\s*\*\s*†\s+(come a Mer)/i, ", * $1");
  t = t.replace(/^†\s+(come a Mer)/i, "$1");
  t = t.replace(
    /dove mi tentarono i vostri padri:\s*\*\s*(mi misero)/i,
    "dove mi tentarono i vostri padri: † $1",
  );
  return t;
}

function repairCeiPsalm94FlexAnomaly(blocks: OreBlock[]): OreBlock[] {
  const out: OreBlock[] = [];
  let inPsalm94 = false;

  for (const b of blocks) {
    if (b.k === "psalmHead" && /^SALMO\s*94\b/i.test(b.num)) {
      inPsalm94 = true;
      out.push(b);
      continue;
    }
    if (inPsalm94 && b.k === "psalmHead" && !/^SALMO\s*94\b/i.test(b.num)) {
      inPsalm94 = false;
    }

    if (!inPsalm94) {
      out.push(b);
      continue;
    }

    if (b.k === "stanza") {
      out.push({
        ...b,
        lines: b.lines.map(repairPsalm94FlexLine),
      });
      continue;
    }

    if (b.k === "rubric" && b.text) {
      const text = repairPsalm94FlexLine(b.text);
      if (text !== b.text) {
        out.push({ ...b, text });
        continue;
      }
    }

    out.push(b);
  }
  return out;
}

/**
 * Anomalia CEI ricorrente (Sabato II salterio, Salmo 8 / Lodi):
 * - manca `*` dopo «su tutta la terra:» prima della croce di congiunzione;
 * - † spurio prima della ripresa finale («O Signore, nostro Dio, *»).
 * Forma corretta (libri / liturgiadelleore): terra: * † sopra i cieli… ; ripresa senza †.
 */
function repairCeiPsalm8JoinAnomaly(blocks: OreBlock[]): OreBlock[] {
  const out: OreBlock[] = [];
  let inPsalm8 = false;

  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];

    if (b.k === "psalmHead" && /^SALMO\s*8\b/i.test(b.num)) {
      inPsalm8 = true;
      out.push(b);
      continue;
    }
    if (
      inPsalm8 &&
      (b.k === "rubric" ||
        b.k === "title" ||
        (b.k === "psalmHead" && !/^SALMO\s*8\b/i.test(b.num)))
    ) {
      inPsalm8 = false;
    }

    if (!inPsalm8 || b.k !== "stanza") {
      out.push(b);
      continue;
    }

    let lines = [...b.lines];
    let hang = b.hang ? [...b.hang] : undefined;

    // «su tutta la terra:» → «su tutta la terra: *» (asterisco omesso dal CEI)
    lines = lines.map((l) => {
      const t = l.trim();
      if (/^su tutta la terra:\s*$/i.test(t)) return "su tutta la terra: *";
      return l;
    });

    // Ripresa finale: togli † di congiunzione spurio davanti a «O Signore, nostro Dio, *»
    if (
      lines.length >= 1 &&
      new RegExp(`^${JOIN_CROSS_MARK}\\s+O Signore, nostro Dio,\\s*\\*\\s*$`).test(lines[0].trim())
    ) {
      lines[0] = lines[0].replace(JOIN_CROSS_MARK, "").replace(/^\s+/, "");
    }

    out.push({ k: "stanza", lines, hang });
  }
  return out;
}

/** Toglie il primo `<div class="lo_…">` bilanciando i div annidati. */
function removeFirstClassDiv(html: string, className: string): string {
  const re = new RegExp(`<div[^>]*class="[^"]*${className}[^"]*"[^>]*>`, "i");
  const m = re.exec(html);
  if (!m) return html;
  let i = m.index + m[0].length;
  let depth = 1;
  while (i < html.length && depth > 0) {
    const rest = html.slice(i);
    const open = rest.search(/<div\b/i);
    const close = rest.search(/<\/div>/i);
    if (close < 0) return html;
    if (open >= 0 && open < close) {
      depth += 1;
      const tagEnd = rest.slice(open).indexOf(">");
      i += open + (tagEnd >= 0 ? tagEnd + 1 : 4);
    } else {
      depth -= 1;
      i += close + "</div>".length;
    }
  }
  return html.slice(0, m.index) + html.slice(i);
}

/**
 * Gloria d'apertura: il CEI non mette *†, solo due spazi sul secondo emistichio.
 * Senza questo diventa quattro paragrafi staccati.
 */
function openingGloriaStanza(lines: VerseLine[]): OreBlock | null {
  const texts = lines.map((l) => l.text);
  if (texts.some((t) => /[*†]/.test(t))) return null;
  if (!texts.some((t) => /^Gloria al Padre\b/i.test(t))) return null;
  if (!texts.some((t) => /^e allo Spirito Santo\b/i.test(t))) return null;
  if (!texts.some((t) => /^Come era nel principio\b/i.test(t))) return null;
  if (!texts.some((t) => /^nei secoli dei secoli\b/i.test(t))) return null;
  const hang = texts.map((t) =>
    /^(e allo Spirito Santo|nei secoli dei secoli)\b/i.test(t) ? 1 : 0,
  );
  return { k: "stanza", lines: texts, hang };
}

function stanzaFromLines(lines: VerseLine[]): OreBlock {
  return {
    k: "stanza",
    lines: lines.map((l) => l.text),
    hang: lines.map((l) => l.hang),
  };
}

function blocksFromVerseLines(lines: VerseLine[]): OreBlock[] {
  const kept = lines
    .map((l) => ({ ...l, text: tidyLitText(l.text) }))
    .filter((l) => l.text && !isChromeText(l.text));
  if (!kept.length) return [];
  // «3 ant.» (spesso in lo_rosso) + testo senza *† → antifona in riga, come 1/2 ant.
  if (isAntiphonLabel(kept[0].text)) {
    const lab = normalizeLab(kept[0].text);
    const rest = kept.slice(1);
    if (!rest.length) return [{ k: "rubric", lab, text: "" }];
    if (!rest.some((l) => /[*†]/.test(l.text))) {
      return [{ k: "rubric", lab, text: tidyLitText(rest.map((l) => l.text).join(" ")) }];
    }
    return [{ k: "rubric", lab, text: "" }, stanzaFromLines(rest)];
  }
  if (kept.some((l) => /^—/.test(l.text))) return splitDashStanzas(kept.map((l) => l.text));
  const gloria = openingGloriaStanza(kept);
  if (gloria) return [gloria];
  // Letture / prosa CEI (anche multi-paragrafo via <br>): niente strofa né hang da salmo.
  const hasLitMarks = kept.some(
    (l) => /[*†]/.test(l.text) || /^(V\.|R\.|Ant\.)/i.test(l.text) || hasJoinCross(l.text),
  );
  if (!hasLitMarks) return blocksFromReadingLines(kept);
  // Un lo_versetto CEI è già la strofa (2, 3 o 4 righe): non spezzare a coppie.
  return [stanzaFromLines(kept)];
}

function splitDashStanzas(lines: string[]): OreBlock[] {
  const out: OreBlock[] = [];
  let petition: string[] = [];
  const flushPetition = () => {
    if (!petition.length) return;
    out.push({ k: "stanza", lines: [...petition] });
    petition = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!/^—/.test(line)) {
      const last = out[out.length - 1];
      const lastLine = last && last.k === "stanza" ? last.lines[last.lines.length - 1] : "";
      // Il CEI va a capo dentro la risposta («…spirituali a» / «Dio graditi.»).
      // Si completa la risposta fino al punto. La frase dopo è l’invocazione successiva.
      if (last && last.k === "stanza" && /^—/.test(lastLine) && !/[.!?…][»”"]?\s*$/.test(lastLine)) {
        const combined = `${lastLine} ${line}`.replace(/\s+/g, " ").trim();
        const cut = combined.match(/^(—[\s\S]*?[.!?…])\s+([A-ZÀ-Ù«].+)$/);
        if (cut) {
          last.lines[last.lines.length - 1] = cut[1];
          petition.push(cut[2]);
        } else {
          last.lines[last.lines.length - 1] = combined;
        }
        continue;
      }
      petition.push(line);
      continue;
    }
    let response = line.replace(/^—\s*/, "").trim();
    if (!response && lines[i + 1] && !/^—/.test(lines[i + 1])) {
      response = lines[i + 1].trim();
      i += 1;
    }
    const pet = petition.join(" ").trim();
    petition = [];
    const stanza = pet ? [pet] : [];
    stanza.push(response ? `— ${response}` : "—");
    out.push({ k: "stanza", lines: stanza });
  }
  flushPetition();
  return out;
}

function looksLikeToneIntro(text: string): boolean {
  if (!text || /^—/.test(text) || /[*†]/.test(text)) return false;
  return (
    /:\s*$/.test(text) ||
    /\bacclamiamo\b|\brivolgiamo\b|\bpreghiamo\b|\bdiciamo\b|\buniamo\b/i.test(text)
  );
}

/** Se il CEI mette la risposta nello stesso versetto dopo i due punti. */
function splitIntroRefrain(text: string): { intro: string; refrain: string } {
  const m = text.match(/^(.*?:\s*)(.+)$/s);
  if (!m) return { intro: text.trim(), refrain: "" };
  const refrain = m[2].replace(/\s+/g, " ").trim();
  if (refrain.length < 8 || refrain.length > 140 || /^—/.test(refrain)) {
    return { intro: text.trim(), refrain: "" };
  }
  return { intro: m[1].replace(/\s+/g, " ").trim(), refrain };
}

function flattenPrecesLines(blocks: OreBlock[]): { lines: string[]; refrainHint: string } {
  const lines: string[] = [];
  let refrainHint = "";
  for (const b of blocks) {
    if (b.k === "sub") {
      refrainHint = b.text;
      continue;
    }
    if (b.k === "tone") {
      if (b.intro) lines.push(b.intro);
      if (b.refrain) refrainHint = refrainHint || b.refrain;
      continue;
    }
    if (b.k === "prose") lines.push(b.text);
    if (b.k === "stanza") lines.push(...b.lines);
  }
  return { lines, refrainHint };
}

function joinPrecesWrap(lines: string[]): string[] {
  const out: string[] = [];
  for (const raw of lines) {
    const t = raw.replace(/\s+/g, " ").trim();
    if (!t) continue;
    if (/^—/.test(t)) {
      out.push(/^—\s/.test(t) ? t : `— ${t.replace(/^—\s*/, "")}`);
      continue;
    }
    const prev = out[out.length - 1];
    const prevIsDash = !!prev && /^—/.test(prev);
    const wrapAfterDash = prevIsDash && !/^—/.test(t) && !/[.!?…][»”"]?\s*$/.test(prev);
    // Unisci solo il proseguo di una risposta dopo «—», non le righe d’invito/petizione del CEI.
    const cont = prevIsDash && wrapAfterDash;
    if (cont) out[out.length - 1] = `${prev} ${t}`;
    else out.push(t);
  }
  return out;
}

function blockPlain(b: OreBlock): string {
  if (b.k === "readHead" || b.k === "prose" || b.k === "sub" || b.k === "omit" || b.k === "title") return b.text;
  if (b.k === "stanza") return b.lines.join(" ");
  if (b.k === "tone") return `${b.intro} ${b.refrain}`.trim();
  return "";
}

function responseFromSub(text: string, fallback: string): string {
  const t = text.replace(/\s+/g, " ").trim().replace(/^[–\-—]\s*/, "").trim();
  return t || fallback;
}

/** Intro su più `prose` + un `sub` (risposta comune) + petizioni in un solo versetto CEI. */
function rebuildPrecesFromSingleSub(grabbed: OreBlock[], subIdx: number): OreBlock[] | null {
  const introParts = grabbed
    .slice(0, subIdx)
    .map(blockPlain)
    .map((t) => t.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const subBlock = grabbed[subIdx];
  if (subBlock.k !== "sub") return null;
  const subRaw = subBlock.text.replace(/\s+/g, " ").trim();
  const split = splitIntroRefrain(subRaw);
  let intro = introParts.join(" ").replace(/\s+/g, " ").trim();
  const lead = split.intro.replace(/\s+/g, " ").trim();
  if (lead && lead !== subRaw) {
    intro = intro ? `${intro} ${lead}`.replace(/\s+/g, " ").trim() : lead;
  } else if (!intro && lead) intro = lead;
  let refrain = split.refrain.replace(/\s+/g, " ").trim();
  if (!refrain) refrain = responseFromSub(subRaw, "");
  if (!intro || intro.length < 8 || !refrain) return null;

  const tail: string[] = [];
  for (let i = subIdx + 1; i < grabbed.length; i++) {
    const b = grabbed[i];
    if (b.k === "prose" && /^Padre nostro\b/i.test(b.text.trim())) break;
    if (b.k === "stanza") tail.push(...b.lines);
    else if (b.k === "prose") tail.push(b.text);
  }
  const stanzas = splitDashStanzas(joinPrecesWrap(tail));
  if (!stanzas.length) return null;
  return [{ k: "tone", intro, refrain }, ...stanzas];
}

function precesGrabNeedsRebuild(grabbed: OreBlock[]): boolean {
  if (grabbed.some((b) => b.k === "sub")) return true;
  if (!grabbed.some((b) => b.k === "tone")) return true;
  const dashStanzas = grabbed.filter(
    (b) => b.k === "stanza" && b.lines.some((l) => /^—/.test(l)),
  );
  if (!dashStanzas.length) return true;
  if (dashStanzas.length === 1 && dashStanzas[0].lines.length > 4) return true;
  return false;
}

/** Petizioni CEI con un lo_sottotitolo (risposta) dopo ciascuna. */
function rebuildPrecesFromSubs(grabbed: OreBlock[]): OreBlock[] | null {
  const subIdxs = grabbed.map((b, i) => (b.k === "sub" ? i : -1)).filter((i) => i >= 0);
  if (subIdxs.length === 1) return rebuildPrecesFromSingleSub(grabbed, subIdxs[0]);
  if (subIdxs.length < 2) return null;
  const firstSub = subIdxs[0];
  const intro = grabbed
    .slice(0, firstSub)
    .map(blockPlain)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  const refrain = grabbed[firstSub].k === "sub" ? responseFromSub(grabbed[firstSub].text, "") : "";
  if (!intro || intro.length < 8) return null;
  const out: OreBlock[] = [{ k: "tone", intro, refrain }];
  let pet: string[] = [];
  const flush = (resp: string) => {
    const t = pet.join(" ").replace(/\s+/g, " ").trim();
    pet = [];
    if (!t || /^Padre nostro\b/i.test(t)) return;
    const lines = [t];
    if (resp) lines.push(`— ${resp}`);
    out.push({ k: "stanza", lines });
  };
  for (let i = firstSub + 1; i < grabbed.length; i++) {
    const b = grabbed[i];
    if (b.k === "sub") {
      flush(responseFromSub(b.text, refrain));
    } else {
      const t = blockPlain(b).trim();
      if (t && !/^Padre nostro\b/i.test(t)) pet.push(t);
    }
  }
  if (pet.length) flush(refrain);
  return out.some((b) => b.k === "stanza") ? out : null;
}

function rebuildPreces(grabbed: OreBlock[]): OreBlock[] | null {
  const fromSubs = rebuildPrecesFromSubs(grabbed);
  if (fromSubs) return fromSubs;
  if (!grabbed.length) return null;
  const { lines: rawLines, refrainHint } = flattenPrecesLines(grabbed);
  const lines = joinPrecesWrap(rawLines);
  if (!lines.length && !refrainHint) return null;
  let introEnd = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/:\s*$/.test(lines[i]) || /:\s+\S/.test(lines[i])) {
      introEnd = i;
      break;
    }
  }
  if (introEnd < 0) {
    if (!looksLikeToneIntro(lines.join(" "))) return null;
    // Senza due punti: solo le righe d'invito, non le petizioni del secondo formulario.
    for (let i = 0; i < lines.length; i++) {
      if (/^—/.test(lines[i])) break;
      if (i > 0 && !looksLikeToneIntro(lines[i])) break;
      if (looksLikeToneIntro(lines[i]) || i === 0) introEnd = i;
    }
    if (introEnd < 0) return null;
  }
  let intro = "";
  let refrain = refrainHint;
  let rest = lines.slice(introEnd + 1);
  const last = lines[introEnd] || "";
  const inline = last.match(/^(.*?:\s*)(.+)$/);
  if (inline && inline[2].trim() && inline[2].trim().length <= 140 && !/^—/.test(inline[2].trim())) {
    intro = [...lines.slice(0, introEnd), inline[1].trim()]
      .map((l) => l.replace(/\s+/g, " ").trim())
      .join("\n");
    if (!refrain) refrain = inline[2].trim();
  } else {
    intro = lines
      .slice(0, introEnd + 1)
      .map((l) => l.replace(/\s+/g, " ").trim())
      .join("\n");
    if (!refrain && rest[0] && rest[0].length <= 140 && !/^—/.test(rest[0]) && !/,$/.test(rest[0])) {
      refrain = rest[0];
      rest = rest.slice(1);
    }
  }
  if (!intro.includes("\n")) intro = intro.replace(/\s+/g, " ").trim();
  else intro = intro
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
  refrain = (refrain || "").replace(/\s+/g, " ").trim();
  if (!intro || intro.length < 8) return null;
  const out: OreBlock[] = [{ k: "tone", intro, refrain }];
  out.push(...splitDashStanzas(rest));
  return out;
}

function normalizeOrElseText(t: string): string {
  const s = t.replace(/\s+/g, " ").trim();
  if (!s || /^Oppure\s*:?\s*$/i.test(s)) return "Oppure:";
  return /:$/.test(s) ? s : `${s}:`;
}

/** Solo la rubrica «Oppure:» tra formulari, non versi che iniziano con «oppure». */
function isOrElseRubric(t: string): boolean {
  const s = t.replace(/\s+/g, " ").trim();
  return /^Oppure\s*:?\s*$/i.test(s);
}

function hemistichContinuation(line: string): boolean {
  const t = line.trim();
  if (/^(V\.|R\.|Ant\.|—|\d+\s*ant\.)/i.test(t)) return false;
  if (isOrElseRubric(t)) return false;
  return /^[a-zàèéìòù(«"']/.test(t) || /^oppure\b/i.test(t);
}

function orElseRawText(b: OreBlock): string | null {
  const from = (t: string) => {
    const s = t.replace(/\s+/g, " ").trim();
    return isOrElseRubric(s) ? s : null;
  };
  if (b.k === "omit" || b.k === "prose" || b.k === "sub" || b.k === "title") return from(b.text);
  if (b.k === "rubric") return from(b.lab) || from(b.text) || from(`${b.lab} ${b.text}`.trim());
  return null;
}

/** Porta ogni «Oppure» a un blocco omit, anche se il CEI lo mette in una strofa. */
function explodeOrElse(blocks: OreBlock[]): OreBlock[] {
  const out: OreBlock[] = [];
  for (const b of blocks) {
    if (b.k !== "stanza") {
      const raw = orElseRawText(b);
      if (raw) out.push({ k: "omit", text: normalizeOrElseText(raw) });
      else out.push(b);
      continue;
    }
    let lines: string[] = [];
    let hang: number[] = [];
    const flush = () => {
      if (!lines.length) return;
      out.push({ k: "stanza", lines, hang: hang.length ? hang : undefined });
      lines = [];
      hang = [];
    };
    b.lines.forEach((line, i) => {
      if (isOrElseRubric(line.trim())) {
        flush();
        out.push({ k: "omit", text: normalizeOrElseText(line) });
        return;
      }
      lines.push(line);
      hang.push(b.hang?.[i] ?? 0);
    });
    flush();
  }
  return out;
}

function isPrecesStop(n: OreBlock): boolean {
  if (n.k === "title" || n.k === "marian") return true;
  if (n.k === "omit" && isOrElseRubric(n.text)) return true;
  if (n.k === "prose" && /^Padre nostro\b/i.test(n.text.trim())) return true;
  return false;
}

function unwrapPrecesLine(t: string): string {
  return t.replace(/^\(\s*/, "").replace(/\s*\)\.?$/, "").trim();
}

/** Dopo un «Oppure» che non apre un secondo formulario: petizioni (anche in parentesi). */
function petitionsFromBlocks(grabbed: OreBlock[]): OreBlock[] {
  const { lines } = flattenPrecesLines(grabbed);
  const joined = joinPrecesWrap(lines)
    .map(unwrapPrecesLine)
    .filter((l) => l && !/^Padre nostro\b/i.test(l));
  return splitDashStanzas(joined);
}

/**
 * CEI mette spesso «fiducia:» all’inizio della riga dopo «…e diciamo con»;
 * `rebuildPreces` può lasciarlo come prefisso della prima petizione
 * («fiducia:. Benedetto…»). Lo riattacca all’intro del tono.
 */
/** Vedi commento sopra; esportato per dati già in cache (ensureHour non rifetcha se il giorno è completo). */
export function repairInvocationsFiduciaLead(blocks: OreBlock[]): OreBlock[] {
  const toneIdx = blocks.findIndex((b) => b.k === "tone");
  if (toneIdx < 0) return blocks;
  const firstStanzaIdx = blocks.findIndex((b, i) => i > toneIdx && b.k === "stanza");
  if (firstStanzaIdx < 0) return blocks;
  const tone = blocks[toneIdx];
  const stanza = blocks[firstStanzaIdx];
  if (tone.k !== "tone" || stanza.k !== "stanza" || !stanza.lines.length) return blocks;

  const firstLine = stanza.lines[0].replace(/\s+/g, " ").trim();
  const m = firstLine.match(/^(fiducia\s*:\.?)\s+(.+)$/i);
  if (!m || !m[2].trim()) return blocks;

  const suffix = m[1].trim();
  const restPetition = m[2].trim();
  const introSep = /\n/.test(tone.intro) ? "\n" : " ";
  const newIntro = `${tone.intro.replace(/\s+$/, "")}${introSep}${suffix}`;

  const newLines = [restPetition, ...stanza.lines.slice(1)];
  const newHang =
    stanza.hang && stanza.hang.length === stanza.lines.length
      ? stanza.hang.slice(1)
      : stanza.hang;

  const out = [...blocks];
  out[toneIdx] = { ...tone, intro: newIntro };
  out[firstStanzaIdx] = {
    ...stanza,
    lines: newLines,
    hang: newHang && newHang.length === newLines.length ? newHang : stanza.hang,
  };
  return out;
}

function applyTonePhrases(blocks: OreBlock[]): OreBlock[] {
  const src = explodeOrElse(blocks);
  const out: OreBlock[] = [];
  for (let i = 0; i < src.length; i++) {
    const b = src[i];
    out.push(b);
    if (b.k !== "title" || !/^(INVOCAZIONI|INTERCESSION(?:E|I)?)\b/i.test(b.text)) continue;

    let j = i + 1;
    const rebuiltAll: OreBlock[] = [];
    let hadOrElse = false;
    let rebuiltTone = false;
    while (j < src.length) {
      const grabbed: OreBlock[] = [];
      while (j < src.length && !isPrecesStop(src[j])) {
        grabbed.push(src[j]);
        j += 1;
      }
      const rebuilt =
        precesGrabNeedsRebuild(grabbed) ? rebuildPreces(grabbed) : null;
      if (rebuilt && rebuilt.some((x) => x.k === "tone" && x.intro.length > 8)) {
        rebuiltAll.push(...repairInvocationsFiduciaLead(rebuilt));
        rebuiltTone = true;
      } else if (!rebuilt && !precesGrabNeedsRebuild(grabbed)) {
        rebuiltAll.push(...grabbed);
        rebuiltTone = true;
      } else if (grabbed.length) {
        rebuiltAll.push(...(hadOrElse ? petitionsFromBlocks(grabbed) : grabbed));
      }
      if (j < src.length && src[j].k === "omit" && isOrElseRubric(src[j].text)) {
        rebuiltAll.push(src[j]);
        hadOrElse = true;
        j += 1;
        continue;
      }
      break;
    }
    if (rebuiltTone || hadOrElse) {
      out.push(...rebuiltAll);
      i = j - 1;
    }
  }
  return out;
}

function mergeRubricPrefixLines(blocks: OreBlock[]): OreBlock[] {
  return blocks.map((b) => {
    if (b.k !== "stanza") return b;
    const merged = mergeLoneRubricLines(b.lines.map((text, i) => ({ text, hang: b.hang?.[i] ?? 0 })));
    return {
      k: "stanza" as const,
      lines: merged.map((l) => l.text),
      hang: merged.map((l) => l.hang),
    };
  });
}

/** A capo di colonna dentro il responsorio, a metà frase. Non tocca i salmi.
 *  Il versetto che chiude con virgola o due punti resta su due righe, come sul CEI
 *  («Dicono le tue imprese,» / «la gloria del tuo regno.»). */
function mergeResponsoryColumnWraps(blocks: OreBlock[]): OreBlock[] {
  return blocks.map((b) => {
    if (b.k !== "stanza" || !b.lines.some((l) => /^(R\.|V\.)\s/i.test(l.trim()))) return b;
    const lines: string[] = [];
    const hang: number[] = [];
    b.lines.forEach((raw, i) => {
      const t = raw.trim();
      const prev = lines[lines.length - 1];
      const lower = /^[a-zàèéìòù]/.test(t);
      const verseBreak = !!prev && /[,:;]$/.test(prev.trim());
      const dangling =
        !!prev &&
        !verseBreak &&
        !/[.!?…]$/.test(prev) &&
        /\b(?:di|del|della|dello|dei|degli|delle|e|ed|a|al|allo|alla|il|lo|la|che|per|con|in|nel|nello|nella)\s*$/i.test(
          prev,
        );
      // Non unire al V. solo per minuscola sulla riga dopo («…uomini» / «per rivelare…»).
      // Resta l’unione su preposizione sospesa (a capo colonna CEI).
      const onVLine = !!prev && /^V\.\s/i.test(prev.trim());
      const merge = dangling || (lower && !onVLine);
      if (prev && !verseBreak && !/^(R\.|V\.|Gloria\b)/i.test(t) && merge) {
        lines[lines.length - 1] = `${prev} ${t}`;
        return;
      }
      lines.push(t);
      hang.push(b.hang?.[i] ?? 0);
    });
    return { k: "stanza" as const, lines, hang };
  });
}

/** Unisce «3 ant.» vuota / strofa-sola + testo successivo senza *† (testo fuori dal div CEI). */
/** Secondo emistichio a volte in `lo_nota` (es. Ger 14: «oppure ti sei disgustato di Sion?»). */
function mergeSplitHemistichStanzas(blocks: OreBlock[]): OreBlock[] {
  const out: OreBlock[] = [];
  for (let i = 0; i < blocks.length; i++) {
    let b = blocks[i];
    const next = blocks[i + 1];

    if (
      b.k === "omit" &&
      !isOrElseRubric(b.text) &&
      !/si può omettere/i.test(b.text) &&
      !isIntroOmitNote(b.text) &&
      !isCanticleSingingNote(b.text)
    ) {
      const prev = out[out.length - 1];
      if (prev?.k === "stanza" && prev.lines.length && /[*†]\s*$/.test(prev.lines[prev.lines.length - 1]!)) {
        const hangs = [...(prev.hang || [])];
        while (hangs.length < prev.lines.length) hangs.push(0);
        prev.lines.push(b.text);
        hangs.push(1);
        prev.hang = hangs;
        continue;
      }
      b = { k: "stanza", lines: [b.text], hang: [0] };
    }

    if (
      b.k === "stanza" &&
      next?.k === "stanza" &&
      b.lines.length === 1 &&
      /[*†]\s*$/.test(b.lines[0]) &&
      next.lines.length > 0 &&
      hemistichContinuation(next.lines[0])
    ) {
      out.push({
        k: "stanza",
        lines: [...b.lines, ...next.lines],
        hang: [b.hang?.[0] ?? 0, ...(next.hang || next.lines.map(() => 0))],
      });
      i += 1;
      continue;
    }
    out.push(b);
  }
  return out;
}

/** Rubriche «Ant.» vuote tra i salmi dell’invitatorio (solo ripetizione): non mostrarle. */
function dropRepeatAntiphonRubrics(blocks: OreBlock[]): OreBlock[] {
  return blocks.filter((b) => {
    if (b.k !== "rubric" || !/ant/i.test(b.lab)) return true;
    return !!(b.text || "").trim();
  });
}

function attachOrphanAntiphonText(blocks: OreBlock[]): OreBlock[] {
  const out: OreBlock[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    const next = blocks[i + 1];
    const emptyRubric =
      b.k === "rubric" && /ant/i.test(b.lab) && !b.text && next?.k === "stanza";
    const loneLabelStanza =
      b.k === "stanza" &&
      b.lines.length === 1 &&
      isAntiphonLabel(b.lines[0]) &&
      next?.k === "stanza";
    if (emptyRubric || loneLabelStanza) {
      const lab = b.k === "rubric" ? b.lab : normalizeLab(b.lines[0]);
      const joined = next!.lines.join(" ").replace(/\s+/g, " ").trim();
      if (
        joined.length > 0 &&
        joined.length < 180 &&
        !/[*†]/.test(joined) &&
        !next!.lines.some((l) => /Gloria al Padre/i.test(l))
      ) {
        out.push({ k: "rubric", lab, text: joined });
        i += 1;
        continue;
      }
    }
    out.push(b);
  }
  return out;
}

function isLoneJoinCrossBlock(b: OreBlock): boolean {
  if (b.k === "prose") return b.text.trim() === JOIN_CROSS_MARK;
  if (b.k === "stanza") {
    return b.lines.length === 1 && b.lines[0].trim() === JOIN_CROSS_MARK;
  }
  return false;
}

/**
 * CEI a volte mette il † di congiunzione tra testo ant e titolo SALMO
 * (es. Sabato II salterio, Salmo 8) invece che dentro l’antifona.
 * Lo riattacca all’antifona precedente.
 */
function isReadingThemeLine(t: string): boolean {
  const s = t.replace(/\s+/g, " ").trim();
  if (!s || s.length > 200) return false;
  if (isReadingSourceLine(s) || isEditionCiteTitle(s)) return false;
  if (/^\(/.test(s)) return false;
  return s.length >= 8;
}

/** Tema patristico a fine lettura (CEI) → readHead theme dopo la fonte, prima del corpo. */
function repositionPatristicThemeSub(blocks: OreBlock[]): OreBlock[] {
  const out = blocks.slice();
  for (let i = 0; i < out.length; i++) {
    if (out[i].k !== "title" || !/SECONDA LETTURA/i.test(out[i].text)) continue;
    let j = i + 1;
    let insertAfter = i;
    while (j < out.length && (out[j].k === "readHead" || out[j].k === "sub")) {
      insertAfter = j;
      j += 1;
    }
    if (
      out.slice(i + 1, j).some(
        (b) =>
          (b.k === "readHead" && b.role === "theme") ||
          (b.k === "sub" && isReadingThemeLine(b.text)),
      )
    ) {
      continue;
    }

    for (let k = j; k < out.length; k++) {
      const b = out[k];
      if (b.k === "title") break;
      if ((b.k === "sub" && isReadingThemeLine(b.text)) || (b.k === "readHead" && b.role === "theme")) {
        const themeText = b.text;
        out.splice(k, 1);
        if (insertAfter === i) {
          const proseIdx = out.findIndex(
            (x, idx) => idx > i && x.k === "prose" && isReadingSourceLine(x.text),
          );
          if (proseIdx >= 0) {
            const src = out[proseIdx] as Extract<OreBlock, { k: "prose" }>;
            out.splice(proseIdx, 1);
            out.splice(i + 1, 0, { k: "readHead", role: "source", text: src.text });
            insertAfter = i + 1;
          }
        }
        out.splice(insertAfter + 1, 0, { k: "readHead", role: "theme", text: themeText });
        break;
      }
    }
  }
  return out;
}

/**
 * Antifona con † oro ⇒ tiene l’eco all’inizio del salmo (come CEI) e mette
 * la seconda † all’inizio di riga dopo l’eco. Vedi joinCross.ts.
 */
function stripAntiphonEchoFromPsalmVerses(blocks: OreBlock[]): OreBlock[] {
  return normalizeJoinCrossBlocks(blocks);
}

function attachJoinCrossBeforePsalmHead(blocks: OreBlock[]): OreBlock[] {
  const out: OreBlock[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    const join = blocks[i + 1];
    const head = blocks[i + 2];
    if (
      b.k === "rubric" &&
      /ant/i.test(b.lab) &&
      b.text &&
      !hasJoinCross(b.text) &&
      join &&
      isLoneJoinCrossBlock(join) &&
      head &&
      head.k === "psalmHead"
    ) {
      const text = `${b.text.replace(/\s+$/, "")} ${JOIN_CROSS_MARK}`.replace(/\s+/g, " ").trim();
      out.push({ ...b, text });
      i += 1; // salta il † orfano; psalmHead al giro successivo
      continue;
    }
    out.push(b);
  }
  return out;
}

function dropOrphanStarLines(blocks: OreBlock[]): OreBlock[] {
  return blocks
    .map((b) => {
      if (b.k !== "stanza") return b;
      const keep: number[] = [];
      b.lines.forEach((l, i) => {
        // Non scartare la croce di congiunzione (marker interno).
        if (hasJoinCross(l) || !/^[*†]\s*$/.test(l)) keep.push(i);
      });
      if (!keep.length) return null;
      return {
        k: "stanza" as const,
        lines: keep.map((i) => b.lines[i]),
        hang: b.hang ? keep.map((i) => b.hang?.[i] ?? 0) : undefined,
      };
    })
    .filter((b): b is OreBlock => !!b);
}

function coalesceResponsory(blocks: OreBlock[]): OreBlock[] {
  const out: OreBlock[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    out.push(b);
    if (b.k !== "title" || !/RESPONSORIO/i.test(b.text)) continue;
    const lines: string[] = [];
    const hang: number[] = [];
    let j = i + 1;
    while (j < blocks.length) {
      const n = blocks[j];
      if (n.k === "stanza") {
        n.lines.forEach((line, k) => {
          lines.push(line);
          hang.push(n.hang?.[k] ?? 0);
        });
        j += 1;
        continue;
      }
      if (n.k === "prose" && n.text && !/^Padre nostro/i.test(n.text)) {
        lines.push(n.text);
        hang.push(0);
        j += 1;
        continue;
      }
      break;
    }
    if (lines.length) {
      out.push({ k: "stanza", lines, hang });
      i = j - 1;
    }
  }
  return out;
}

function blocksFromVersetto(inner: string): OreBlock[] {
  inner = stripDecorativeRosso(inner);
  inner = inner.replace(
    /<div[^>]*class="[^"]*lo_antifona[^"]*"[^>]*>([\s\S]*?)<\/div>/gi,
    (full, body) => {
      const t = stripTags(body).replace(/\s+/g, " ").trim();
      if (/^(R\.?|V\.?)$/i.test(t)) return `<div class="lo_rosso">${t}</div>`;
      return full;
    },
  );
  const nodes = topLevelNodes(inner);
  const nested = nodes.filter((n) => n.kind === "el" && hasClass(n.cls, "lo_versetto"));
  if (nested.length) {
    const out: OreBlock[] = [];
    for (let ni = 0; ni < nodes.length; ni++) {
      const n = nodes[ni];
      if (n.kind === "el" && hasClass(n.cls, "lo_versetto")) out.push(...blocksFromVersetto(n.inner));
      else if (n.kind === "el" && hasClass(n.cls, "lo_titolo")) {
        const { title, rif } = extractRif(n.inner);
        const t = title.replace(/\s+/g, " ").trim();
        if (t) {
          if (isEditionCiteTitle(t)) pushReadHead(out, "edition", t);
          else out.push({ k: "title", text: t });
        }
        if (rif) pushReadHead(out, "ref", rif);
        if (/^(PRIMA|SECONDA)\s+LETTURA\b/i.test(t)) {
          const after = takeReadingSourcePrefix(nodes, ni + 1, out);
          if (after != null) ni = after - 1;
        }
      } else if (n.kind === "el" && hasClass(n.cls, "lo_antifona")) {
        out.push({ k: "rubric", lab: normalizeLab(stripTags(n.inner)), text: "" });
      } else if (n.kind === "el" && hasClassPrefix(n.cls, "lo_sottotitolo")) {
        pushReadingSubtitoloFromNode(out, n);
      } else if (n.kind === "el" && /^(i|em)$/i.test(n.tag)) {
        const t = stripTags(n.inner).replace(/\s+/g, " ").trim();
        if (t) out.push({ k: "sub", text: t });
      } else if (n.kind === "text" && n.text.trim()) {
        const t = stripTags(n.text);
        if (t) out.push({ k: "prose", text: t });
      } else if (n.kind === "el" && !isLo(n.cls)) {
        // Wrapper neutri (center): scendi nei figli liturgici.
        out.push(...blocksFromVersetto(n.inner));
      }
    }
    return out;
  }
  const subCount = nodes.filter((n) => n.kind === "el" && hasClassPrefix(n.cls, "lo_sottotitolo")).length;
  if (subCount >= 1) {
    const out: OreBlock[] = [];
    let acc = "";
    const flushAcc = () => {
      if (!acc.replace(/<[^>]+>/g, "").replace(/\s+/g, "").trim()) {
        acc = "";
        return;
      }
      out.push(...blocksFromCoalescedVersetto(serializeRosso(acc)));
      acc = "";
    };
    for (let ni = 0; ni < nodes.length; ni++) {
      const n = nodes[ni];
      if (n.kind === "el" && hasClass(n.cls, "lo_titolo")) {
        flushAcc();
        const { title, rif } = extractRif(n.inner);
        const t = title.replace(/\s+/g, " ").trim();
        if (t) {
          if (isEditionCiteTitle(t)) pushReadHead(out, "edition", t);
          else out.push({ k: "title", text: t });
        }
        if (rif) pushReadHead(out, "ref", rif);
        if (/^(PRIMA|SECONDA)\s+LETTURA\b/i.test(t)) {
          const after = takeReadingSourcePrefix(nodes, ni + 1, out);
          if (after != null) ni = after - 1;
        }
        continue;
      }
      if (n.kind === "el" && hasClassPrefix(n.cls, "lo_sottotitolo")) {
        flushAcc();
        pushReadingSubtitoloFromNode(out, n);
        continue;
      }
      if (n.kind === "el" && hasClassPrefix(n.cls, "lo_rif")) {
        flushAcc();
        const rifText = tidyLitText(stripTags(n.inner));
        if (rifText && isInUfficioReadingHead(out)) pushReadHead(out, "ref", rifText);
        else if (rifText) out.push({ k: "sub", text: rifText });
        continue;
      }
      if (n.kind === "el" && /^(i|em)$/i.test(n.tag)) {
        const t = stripTags(n.inner).replace(/\s+/g, " ").trim();
        if (t) {
          flushAcc();
          out.push({ k: "sub", text: t });
        }
        continue;
      }
      if (n.kind === "el" && !isLo(n.cls) && /lo_/i.test(n.inner)) {
        flushAcc();
        out.push(...blocksFromVersetto(n.inner));
        continue;
      }
      if (n.kind === "br") {
        acc += "<br/>";
        continue;
      }
      if (n.kind === "text") {
        acc += n.text;
        continue;
      }
      if (n.kind === "el") acc += `<${n.tag} class="${n.cls}">${n.inner}</${n.tag}>`;
    }
    flushAcc();
    return out;
  }
  // Anche con lo_rosso residuo (es. † spuri): se c’è lo_antifona è un’antifona.
  if (/lo_antifona/.test(inner) || /lo_rosso[^>]*>\s*\d+\s*ant\./i.test(inner)) {
    const antBlocks = blocksFromAntiphonal(inner);
    if (antBlocks.some((b) => b.k === "rubric" && /ant/i.test(b.lab))) return antBlocks;
  }
  const subMatch = inner.match(/<div[^>]*class="[^"]*lo_sottotitolo[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
  const italics: string[] = [];
  let withoutSub = subMatch
    ? inner.replace(/<div[^>]*class="[^"]*lo_sottotitolo[^"]*"[^>]*>[\s\S]*?<\/div>/i, "")
    : inner;
  withoutSub = withoutSub.replace(/<(i|em)[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _tag, body) => {
    const t = stripTags(body).replace(/\s+/g, " ").trim();
    if (t) italics.push(t);
    return " ";
  });
  const out = blocksFromCoalescedVersetto(serializeRosso(withoutSub));
  const refrain = (subMatch ? stripTags(subMatch[1]).replace(/\s+/g, " ").trim() : "") || italics.join(" ");
  if (refrain) out.push({ k: "sub", text: refrain });
  return out;
}

function normCaption(s: string): string {
  return s
    .toLowerCase()
    .replace(/[«»“”"'’().,;:!?…\-–—]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function captionsMatch(a: string, b: string): boolean {
  const x = normCaption(a);
  const y = normCaption(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const shorter = x.length < y.length ? x : y;
  const longer = x.length < y.length ? y : x;
  return shorter.length >= 28 && longer.includes(shorter);
}

/** Il CEI ripete, sotto il titolo, la frase-tono già mostrata. Si tiene il testo CEI. */
function dropRepeatedPsalmCaption(blocks: OreBlock[]): OreBlock[] {
  const out: OreBlock[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    const nxt = blocks[i + 1];
    if (
      b.k === "psalmHead" &&
      nxt?.k === "sub" &&
      b.sub &&
      !/[*†]/.test(nxt.text) &&
      captionsMatch(nxt.text, `${b.sub} ${b.cite}`)
    ) {
      const parsed = extractCite(nxt.text);
      out.push({
        ...b,
        sub: parsed.sub || nxt.text,
        cite: parsed.cite || b.cite,
      });
      i += 1;
      continue;
    }
    out.push(b);
  }
  return out;
}

/** «CANTICO DI SIMEONE Lc 2, 29-32» / «CANTICO Cfr. Col 1, 3. 12-20» → titolo, citazione, nome tematico (CEI lo_rosso). */
export function peelGluedCanticleCites(blocks: OreBlock[]): OreBlock[] {
  return blocks.map((b) => {
    if (b.k !== "psalmHead") return b;
    const cfr = b.num.match(/^CANTICO\s+Cfr\.?\s+(.+)$/i);
    if (cfr) {
      const citeFromNum = cfr[1].replace(/\s+/g, " ").trim();
      const thematic = b.name.trim() || b.sub.trim();
      return {
        ...b,
        num: `CANTICO Cfr. ${citeFromNum}`,
        cite: "",
        name: thematic,
        sub: "",
      };
    }
    if (!b.cite.trim()) {
      const m = b.num.match(
        /^(CANTICO\s+(?:DI|DELLA|DEL|DEI|DEGLI|DELLE)\s+[A-ZÀ-Ù][A-Za-zÀ-ÿ'’]+)\s+((?:Lc|Mt|Mc|Gv|Is)\s+\d[\d.,\s\-–]*)$/i,
      );
      if (m) return { ...b, num: m[1].trim(), cite: m[2].replace(/\s+/g, " ").trim() };
    }
    return b;
  });
}

/** Intro «V. O Dio… / R. Signore…» a volte arriva come stanza: diventa rubric. */
function normalizeIntroVrStanzas(blocks: OreBlock[]): OreBlock[] {
  if (blocks.length < 1) return blocks;
  const out: OreBlock[] = [];
  let i = 0;
  // Salta eventuali omit iniziali
  while (i < blocks.length && blocks[i].k === "omit") {
    out.push(blocks[i]);
    i += 1;
  }
  const b = blocks[i];
  if (b?.k === "stanza" && b.lines.length >= 1 && /^V\./i.test(b.lines[0].trim())) {
    const lines = b.lines.map((l) => l.trim());
    const vLine = lines[0].replace(/^V\.\s*/i, "").trim();
    const rIdx = lines.findIndex((l, idx) => idx > 0 && /^R\./i.test(l));
    if (rIdx >= 0) {
      out.push({ k: "rubric", lab: "V.", text: vLine });
      out.push({
        k: "rubric",
        lab: "R.",
        text: lines[rIdx].replace(/^R\.\s*/i, "").trim(),
      });
      const rest = lines.filter((_, idx) => idx !== 0 && idx !== rIdx);
      if (rest.length) out.push({ k: "stanza", lines: rest, hang: b.hang });
      i += 1;
    } else if (lines.length === 1 || (lines.length === 2 && !/^R\./i.test(lines[1]))) {
      // «V. O Dio…» e «R. Signore…» spesso su due strofe consecutive
      out.push({ k: "rubric", lab: "V.", text: vLine });
      i += 1;
      const nxt = blocks[i];
      if (nxt?.k === "stanza" && nxt.lines[0] && /^R\./i.test(nxt.lines[0].trim())) {
        out.push({
          k: "rubric",
          lab: "R.",
          text: nxt.lines[0].replace(/^R\.\s*/i, "").trim(),
        });
        const rest = nxt.lines.slice(1);
        if (rest.length) out.push({ k: "stanza", lines: rest, hang: nxt.hang });
        i += 1;
      } else if (nxt?.k === "stanza" && nxt.lines[0] && !/^Gloria/i.test(nxt.lines[0])) {
        // Seconda riga senza R. esplicita ma tipica risposta
        const rt = nxt.lines.join(" ").trim();
        if (/^Signore,/i.test(rt) && rt.length < 80) {
          out.push({ k: "rubric", lab: "R.", text: rt });
          i += 1;
        }
      }
    }
  }
  while (i < blocks.length) {
    out.push(blocks[i]);
    i += 1;
  }
  return out;
}

/** Fonte/tema/edizione letture: tipi readHead; togli punti orfani. */
function normalizeReadingHeads(blocks: OreBlock[]): OreBlock[] {
  const out: OreBlock[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.k === "prose" && /^[.\s·•…]+$/.test(b.text)) continue;
    const prev = lastMeaningful(out);
    if (
      b.k === "prose" &&
      isReadingSourceLine(b.text) &&
      (isReadingSectionTitle(prev) || isInUfficioReadingHead(out))
    ) {
      const { source, ref } = splitReadingSourceAndRef(b.text);
      pushReadHead(out, "source", source);
      if (ref) pushReadHead(out, "ref", ref);
      continue;
    }
    if (b.k === "title" && isEditionCiteTitle(b.text)) {
      pushReadHead(out, "edition", b.text);
      continue;
    }
    if (b.k === "readHead" && b.role === "theme" && isEditionCiteTitle(b.text)) {
      pushReadHead(out, "edition", b.text);
      continue;
    }
    if (b.k === "sub") {
      const peeledLettura = peelLetturaTitleFromSub(b.text);
      if (peeledLettura) {
        out.push({ k: "title", text: peeledLettura.sectionTitle });
        const tail = peeledLettura.tail;
        if (isReadingSourceLine(tail)) {
          const { source, ref } = splitReadingSourceAndRef(tail);
          pushReadHead(out, "source", source);
          if (ref) pushReadHead(out, "ref", ref);
          else {
            const nxt = blocks[i + 1];
            if (nxt?.k === "sub" && isReadingRefOnlyLine(nxt.text)) {
              pushReadHead(out, "ref", nxt.text.replace(/\s+/g, " ").trim());
              i += 1;
            }
          }
        } else if (tail) pushReadHead(out, "source", tail);
        continue;
      }
      if (isEditionCiteTitle(b.text)) {
        pushReadHead(out, "edition", b.text);
        continue;
      }
      if (isInUfficioReadingHead(out) && /^\(/.test(b.text.trim()) && !isReadingSourceLine(b.text)) {
        pushReadHead(out, "edition", b.text);
        continue;
      }
      if (isReadingSectionTitle(prev) && isReadingSourceLine(b.text)) {
        const { source, ref } = splitReadingSourceAndRef(b.text);
        pushReadHead(out, "source", source);
        if (ref) pushReadHead(out, "ref", ref);
        continue;
      }
      if (
        isInUfficioReadingHead(out) &&
        isReadingThemeLine(b.text) &&
        !isReadingSourceLine(b.text) &&
        !/^\(/.test(b.text.trim())
      ) {
        pushReadHead(out, "theme", b.text);
        continue;
      }
    }
    out.push(b);
  }
  return out;
}

/** Ripara cache vecchia: «In te confido, Signore e in pace…» → due righe CEI. */
function expandMergedOrElseAltLines(lines: string[]): string[] {
  if (lines.length !== 1) return lines;
  const t = lines[0].replace(/\s+/g, " ").replace(/\.+$/g, "").trim();
  const m = t.match(/^(.+?,\s*Signore)\s+e\s+(.+)$/i);
  if (!m) return lines;
  const tail = m[2].trim().replace(/\.+$/g, "");
  return [`${m[1].trim()},`, `e ${tail}.`];
}

function repairOrElseAltLayout(blocks: OreBlock[]): OreBlock[] {
  const out: OreBlock[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    const prev = out[out.length - 1];
    const afterOrElse = prev?.k === "omit" && isOrElseRubric(prev.text);
    if (afterOrElse && b.k === "stanza") {
      const lines = expandMergedOrElseAltLines(b.lines);
      out.push({
        ...b,
        lines,
        hang: lines.map((_, k) => b.hang?.[k] ?? 2),
      });
      continue;
    }
    if (afterOrElse && b.k === "prose") {
      const expanded = expandMergedOrElseAltLines([b.text]);
      if (expanded.length >= 2) {
        for (const l of expanded) out.push({ k: "prose", text: l });
        continue;
      }
    }
    out.push(b);
  }
  return out;
}

/** Compieta: «Oppure:» + antifona alternativa su più righe CEI → strofa (come bundled), non un’unica prosa. */
function orElseAntiphonToStanza(blocks: OreBlock[]): OreBlock[] {
  const out: OreBlock[] = [];
  let i = 0;
  while (i < blocks.length) {
    const b = blocks[i];
    if (b.k === "omit" && isOrElseRubric(b.text)) {
      out.push({ ...b, text: normalizeOrElseText(b.text) });
      i += 1;
      const lines: string[] = [];
      while (i < blocks.length && blocks[i].k === "prose") {
        const t = blocks[i].text.trim();
        if (
          t.length > 200 ||
          /^Padre nostro\b/i.test(t) ||
          /^Si conclude con/i.test(t) ||
          /^Ave María,?\s*gr[aá]tia plena/i.test(t) ||
          /^[1-3]\s*ant\./i.test(t)
        )
          break;
        if (lines.length && /[*†]/.test(t)) break;
        lines.push(t);
        i += 1;
      }
      const expanded = expandMergedOrElseAltLines(lines);
      if (expanded.length > 0 && expanded.length <= 4 && expanded.every((l) => !/[*†]/.test(l))) {
        out.push({
          k: "stanza",
          lines: expanded,
          hang: expanded.map(() => 2),
        });
      } else {
        for (const l of lines) out.push({ k: "prose", text: l });
      }
      continue;
    }
    out.push(b);
    i += 1;
  }
  return out;
}

function applyHourSalmodiaNormalize(
  blocks: OreBlock[],
  hour: OreHourId | MediaId | undefined,
): OreBlock[] {
  if (hour !== "compieta") return blocks;
  const salmodia = orElseAntiphonToStanza(repairOrElseAltLayout(blocks));
  return repairComplineMarianSection(salmodia);
}

export type MigrateOreBlocksOptions = { hour?: OreHourId | MediaId };

/** Riesegue normalizzazioni su cache / bundle (letture Ufficio, responsorio, Compieta, …). */
export function migrateOreBlocks(blocks: OreBlock[], opts?: MigrateOreBlocksOptions): OreBlock[] {
  const base = mergeResponsoryColumnWraps(repositionPatristicThemeSub(blocks.slice()));
  const salmodia = applyHourSalmodiaNormalize(base, opts?.hour);
  return normalizeSectionTitles(
    ensureBenediciteNoGloriaRubric(
      reorderReadingHeads(
        splitEmbeddedReadingRefs(
          splitEmbeddedReadingEditions(
            normalizeReadingHeads(applyTonePhrases(salmodia)),
          ),
        ),
      ),
    ),
  );
}

export function parseHourHtml(html: string, hour: OreHourId | MediaId, dateISO?: string): ParsedHour {
  const missing = {
    hour,
    blocks: [] as OreBlock[],
    error: "Testo non disponibile. Riprova con la connessione, oppure scarica 10 giorni dalla Home.",
  };
  if (!html || (/nessun contenuto trovato/i.test(html) && !hasHoursMarkup(html))) {
    return missing;
  }
  const frag = liturgicalFragment(html);
  if (!frag || !hasHoursMarkup(frag)) return missing;
  const nodes = flattenLiturgyNodes(frag);
  const blocks: OreBlock[] = [];
  let i = 0;
  let sawMarian = false;

  while (i < nodes.length) {
    const node = nodes[i];
    if (node.kind === "text" && !node.text.trim()) {
      i += 1;
      continue;
    }
    if (node.kind === "br") {
      i += 1;
      continue;
    }
    if (node.kind === "text") {
      // CEI a volte lascia l'ultima strofa fuori da lo_versetto (testo orfano + <br>).
      const rawRows: string[] = [];
      let j = i;
      while (j < nodes.length) {
        const n = nodes[j];
        if (n.kind === "br") {
          rawRows.push("");
          j += 1;
          continue;
        }
        // Responsorio «Oppure» lasciato fuori dal versetto: R. / * / V. sono fratelli, non un nuovo blocco.
        if (n.kind === "el" && hasClass(n.cls, "lo_rosso")) {
          const marker = stripTags(n.inner).replace(/\s+/g, " ").trim();
          if (isOrElseRubric(marker)) break;
          if (/^(R\.?|V\.?|\*|†|—|–|-)$/.test(marker)) {
            const lab = normalizeLab(marker);
            rawRows.push(lab === "–" || lab === "-" ? "—" : lab);
            j += 1;
            continue;
          }
          break;
        }
        if (n.kind !== "text") break;
        const decoded = decodeHtmlEntities(n.text).replace(/\u00a0/g, " ");
        if (decoded.replace(/\s+/g, " ").trim() && !isChromeText(decoded)) {
          rawRows.push(decoded);
        }
        j += 1;
      }
      if (rawRows.length) {
        const lines = verseLinesFromRawRows(rawRows)
          .map((l) => tidyLitText(l.text))
          .filter(Boolean);
        // Fonte della lettura (Dalla lettera… / Dai «Discorsi»…) dopo PRIMA/SECONDA LETTURA.
        const prev = lastMeaningful(blocks);
        const joinedSource = lines.join(" ").replace(/\s+/g, " ").trim();
        if (prev?.k === "title" && /LETTURA/i.test(prev.text) && isReadingSourceLine(joinedSource)) {
          const { source, ref } = splitReadingSourceAndRef(joinedSource);
          pushReadHead(blocks, "source", source);
          if (ref) pushReadHead(blocks, "ref", ref);
          i = j;
          continue;
        }
        for (const group of splitOrphanRows(rawRows)) pushOrphanVerseGroup(blocks, group);
      }
      i = j;
      continue;
    }

    const expanded = expandIfNestedLiturgy(node);
    if (expanded) {
      nodes.splice(i, 1, ...expanded);
      continue;
    }

    if (hasClass(node.cls, "lo_nota")) {
      let t = stripTags(node.inner).replace(/\s+/g, " ").trim();
      let j = i + 1;
      while (j < nodes.length) {
        const gap = nodes[j];
        if (gap.kind === "text" && !gap.text.trim()) {
          j += 1;
          continue;
        }
        break;
      }
      const mid = nodes[j];
      if (mid && mid.kind === "text" && t && !/[.!?…]$/.test(t)) {
        const midText = tidyLitText(decodeHtmlEntities(mid.text));
        let k = j + 1;
        while (
          k < nodes.length &&
          (nodes[k].kind === "br" || (nodes[k].kind === "text" && !nodes[k].text.trim()))
        ) {
          k += 1;
        }
        const nxt = nodes[k];
        if (
          midText &&
          midText.length < 40 &&
          !/[*†]/.test(midText) &&
          nxt &&
          nxt.kind === "el" &&
          hasClass(nxt.cls, "lo_nota")
        ) {
          const tail = stripTags(nxt.inner).replace(/\s+/g, " ").trim();
          t = [t, midText, tail].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
          i = k + 1;
          if (t) blocks.push({ k: "omit", text: t });
          continue;
        }
      }
      if (isOrElseRubric(t) || /si può omettere/i.test(t) || isIntroOmitNote(t)) {
        if (t) blocks.push({ k: "omit", text: isOrElseRubric(t) ? normalizeOrElseText(t) : t });
      } else if (t) {
        for (const p of blocksFromVersetto(node.inner)) {
          if (p.k === "prose" && isChromeText(p.text)) continue;
          blocks.push(p);
        }
      }
      i += 1;
      continue;
    }

    if (hasClass(node.cls, "lo_titolo")) {
      const { title, rif } = extractRif(node.inner);
      const t = title.replace(/\s+/g, " ");
      if (isMarianTitle(t)) {
        sawMarian = true;
        break;
      }
      if (isExactInnoTitle(t) || isInnoMarkerNode(node)) {
        const consumed = takeHymn(nodes, i, blocks);
        if (consumed != null) i += consumed;
        else {
          blocks.push({ k: "title", text: "INNO" });
          i += 1;
        }
        continue;
      }
      if (looksLikePsalmTitle(t)) {
        // «lo_sottotitolorosso» / «lo_sottotitolonoi» = nome tematico (oro), non la frase-tono.
        let nameFromRed = "";
        let from = gapUntilContent(nodes, i + 1);
        const red = nodes[from];
        if (
          red &&
          red.kind === "el" &&
          (hasClass(red.cls, "lo_sottotitolorosso") || hasClass(red.cls, "lo_sottotitolonoi"))
        ) {
          nameFromRed = tidyLitText(stripTags(red.inner));
          from = gapUntilContent(nodes, from + 1);
        }
        const consumed = consumeSubAfterPsalm(nodes, from);
        const { sub, cite, skip } = consumed;
        const brLines = node.inner
          .split(/<br\s*\/?>/i)
          .map((p) => stripTags(p).replace(/\s+/g, " ").trim())
          .filter((p) => p && !/^Cfr\.?\s*$/i.test(p));
        if (brLines.length >= 2 && looksLikePsalmTitle(brLines[0])) {
          const head = psalmHeadFromTitle(brLines.join("\u2003"), sub, cite || rif);
          if (head.k === "psalmHead" && nameFromRed && !head.name) head.name = nameFromRed;
          blocks.push(head);
        } else {
          const head = psalmHeadFromTitle(t, sub, cite || rif);
          if (head.k === "psalmHead" && nameFromRed && !head.name) head.name = nameFromRed;
          blocks.push(head);
        }
        if (consumed.part) blocks.push({ k: "title", text: consumed.part });
        if (consumed.verse) blocks.push(consumed.verse);
        i = from + skip;
        continue;
      }
      if (isOrElseRubric(t)) {
        blocks.push({ k: "omit", text: normalizeOrElseText(t) });
        i += 1;
        continue;
      }
      // Citazione di edizione in lo_titolo (es. Seconda lettura patristica).
      if (isEditionCiteTitle(t)) {
        pushReadHead(blocks, "edition", t);
        if (rif) pushReadHead(blocks, "ref", rif);
        i += 1;
        continue;
      }
      const sectionTitle = peelEmbeddedResponsoryR(nodes, i, t);
      blocks.push({ k: "title", text: sectionTitle });
      if (rif) pushReadHead(blocks, "ref", rif);
      i += 1;
      if (/^(PRIMA|SECONDA)\s+LETTURA\b/i.test(sectionTitle)) {
        const afterSource = takeReadingSourcePrefix(nodes, i, blocks);
        if (afterSource != null) i = afterSource;
      }
      continue;
    }

    if (hasClass(node.cls, "lo_sottotitolonoi")) {
      // Nome tematico del salmo, oppure fonte lettura (Dalla lettera… / Dai «Discorsi»…).
      const editionEarly = editionCiteFromHtmlInner(node.inner);
      const { title, rif } = extractRif(node.inner);
      const text = tidyLitText(title || stripTags(node.inner));
      const prev = blocks[blocks.length - 1];
      if (
        prev?.k === "psalmHead" &&
        text &&
        !prev.name &&
        !isReadingSourceLine(text) &&
        !isEditionCiteTitle(text)
      ) {
        prev.name = text;
      } else if (isInUfficioReadingHead(blocks) && editionCiteOnly(text, editionEarly)) {
        pushReadHead(blocks, "edition", editionEarly || text);
      } else if (text && (isReadingSourceLine(text) || isInUfficioReadingHead(blocks))) {
        const sourceText = withoutEditionCite(text, editionEarly);
        if (sourceText && !isEditionCiteTitle(sourceText)) {
          pushReadHead(blocks, "source", sourceText);
          if (rif.trim()) pushReadHead(blocks, "ref", rif.trim());
        }
        if (editionEarly && editionEarly !== sourceText) pushReadHead(blocks, "edition", editionEarly);
      } else if (!text && editionEarly && isInUfficioReadingHead(blocks)) {
        pushReadHead(blocks, "edition", editionEarly);
      } else if (text) {
        blocks.push({ k: "sub", text });
      }
      i += 1;
      continue;
    }

    if (hasClassPrefix(node.cls, "lo_sottotitolo")) {
      if (hasClass(node.cls, "lo_sottotitolorosso")) {
        const text = tidyLitText(stripTags(node.inner));
        if (text) {
          if (isInUfficioReadingHead(blocks)) pushReadHead(blocks, "theme", text);
          else {
            const prev = blocks[blocks.length - 1];
            if (prev?.k === "psalmHead" && !prev.name) prev.name = text;
            else blocks.push({ k: "sub", text });
          }
        }
        i += 1;
        continue;
      }
      const raw = stripTags(node.inner).replace(/\s+/g, " ").trim();
      if (looksLikePsalmTitle(raw)) {
        const consumed = consumeSubAfterPsalm(nodes, i + 1);
        blocks.push(psalmHeadFromTitle(raw, consumed.sub, consumed.cite));
        if (consumed.part) blocks.push({ k: "title", text: consumed.part });
        if (consumed.verse) blocks.push(consumed.verse);
        i += 1 + consumed.skip;
        continue;
      }
      const splitVerse = splitCaptionVerse(node.inner);
      if (splitVerse.verse) {
        const parsed = splitCaptionParts(splitVerse.caption);
        const prev = blocks[blocks.length - 1];
        if (prev?.k === "psalmHead" && !prev.sub) {
          prev.sub = parsed.sub;
          prev.cite = parsed.cite || prev.cite;
        } else if (parsed.sub || parsed.cite) {
          blocks.push({ k: "sub", text: [parsed.sub, parsed.cite].filter(Boolean).join(" ") });
        }
        if (parsed.part) blocks.push({ k: "title", text: parsed.part });
        blocks.push(splitVerse.verse);
        i += 1;
        continue;
      }
      const parsed = splitCaptionParts(raw);
      const prev = blocks[blocks.length - 1];
      if (prev?.k === "psalmHead" && !prev.sub && (parsed.sub || parsed.cite)) {
        prev.sub = parsed.sub;
        prev.cite = parsed.cite || prev.cite;
      } else if (parsed.part && isPsalmPartMarker(parsed.part) && !parsed.sub && !parsed.cite) {
        blocks.push({ k: "title", text: parsed.part });
        i += 1;
        continue;
      } else {
        const text = [parsed.sub, parsed.cite].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
        if (text) blocks.push({ k: "sub", text });
      }
      if (parsed.part) blocks.push({ k: "title", text: parsed.part });
      i += 1;
      continue;
    }

    if (hasClass(node.cls, "lo_antifona")) {
      const lab = normalizeLab(stripTags(node.inner));
      let text = "";
      let j = i + 1;
      // CEI a volte lascia solo «3 ant.» nel div e il testo subito dopo come nodi testo.
      while (j < nodes.length && !text) {
        const n = nodes[j];
        if (n.kind === "br") {
          j += 1;
          continue;
        }
        if (n.kind === "text") {
          const piece = stripTags(n.text).replace(/\s+/g, " ").trim();
          if (piece && !isChromeText(piece)) text = piece;
          j += 1;
          continue;
        }
        break;
      }
      if (text) {
        const more: string[] = [text];
        while (j < nodes.length) {
          const n = nodes[j];
          if (n.kind === "br") {
            j += 1;
            continue;
          }
          if (n.kind !== "text") break;
          const piece = stripTags(n.text).replace(/\s+/g, " ").trim();
          if (piece && !isChromeText(piece)) more.push(piece);
          j += 1;
        }
        text = more.join(" ").replace(/\s+/g, " ").trim();
        // CEI: † di congiunzione in lo_rosso subito dopo il testo, prima del titolo salmo.
        while (j < nodes.length) {
          const n = nodes[j];
          if (n.kind === "br") {
            j += 1;
            continue;
          }
          if (n.kind === "el" && hasClass(n.cls, "lo_rosso")) {
            const marker = stripTags(n.inner).replace(/\s+/g, " ").trim();
            if (marker === "†" || marker === JOIN_CROSS_MARK) {
              if (!hasJoinCross(text)) {
                text = `${text} ${JOIN_CROSS_MARK}`.replace(/\s+/g, " ").trim();
              }
              j += 1;
              continue;
            }
          }
          break;
        }
        blocks.push({ k: "rubric", lab, text });
        i = j;
      } else {
        blocks.push({ k: "rubric", lab, text: "" });
        i += 1;
      }
      continue;
    }

    if (isInnoMarkerNode(node)) {
      const consumed = takeHymn(nodes, i, blocks);
      if (consumed != null) {
        i += consumed;
        continue;
      }
    }

    if (node.kind === "el" && /^(i|em)$/i.test(node.tag)) {
      const t = stripTags(node.inner).replace(/\s+/g, " ").trim();
      if (t) blocks.push({ k: "sub", text: t });
      i += 1;
      continue;
    }

    if (hasClass(node.cls, "lo_rosso")) {
      const t = stripTags(node.inner).replace(/\s+/g, " ").trim();
      if (isOrElseRubric(t)) {
        blocks.push({ k: "omit", text: normalizeOrElseText(t) });
      } else if (
        /^(ORAZIONE|INVOCAZIONI|INTERCESSION(?:E|I)?|LETTURA(?:\s+BREVE)?|RESPONSORIO(?:\s+BREVE)?|TE DEUM|PREGHIERA)\b/i.test(
          t,
        )
      ) {
        blocks.push({ k: "title", text: peelEmbeddedResponsoryR(nodes, i, t.replace(/\s+/g, " ").trim()) });
      } else if (/^(R\.?|V\.?)$/i.test(t)) {
        nodes.splice(i, 1, { kind: "text", text: normalizeLab(t) });
        continue;
      } else if (t === "—" || t === "–" || t === "-") {
        nodes.splice(i, 1, { kind: "text", text: "—" });
        continue;
      } else if (t === "†" || t === JOIN_CROSS_MARK) {
        nodes.splice(i, 1, { kind: "text", text: JOIN_CROSS_MARK });
        continue;
      } else if (t === "*") {
        nodes.splice(i, 1, { kind: "text", text: t });
        continue;
      } else if (isEditionCiteTitle(t)) {
        const dup =
          blocks.length &&
          blocks[blocks.length - 1].k === "readHead" &&
          blocks[blocks.length - 1].role === "edition" &&
          blocks[blocks.length - 1].text === t;
        if (!dup) pushReadHead(blocks, "edition", t);
      } else if (isPsalmPartMarker(t)) {
        blocks.push({ k: "title", text: normalizePsalmPart(t) });
      } else if (/si può omettere/i.test(t)) {
        blocks.push({ k: "omit", text: t });
      }
      i += 1;
      continue;
    }

    if (hasClass(node.cls, "lo_versetto") || hasClass(node.cls, "lo_strofa")) {
      const parts = blocksFromVersetto(node.inner);
      for (const p of parts) {
        if (p.k === "prose" && isChromeText(p.text)) continue;
        blocks.push(p);
      }
      i += 1;
      continue;
    }

    if (hasClass(node.cls, "lo_line") || node.tag === "p") {
      const rub = parseRubricLine(node.inner);
      if (rub) blocks.push(rub);
      else {
        const t = stripTags(node.inner);
        if (t && !isChromeText(t)) {
          if (/^Oppure:?$/i.test(t)) blocks.push({ k: "omit", text: "Oppure:" });
          else blocks.push({ k: "prose", text: t });
        }
      }
      i += 1;
      continue;
    }

    i += 1;
  }

  if (hour === "compieta" || sawMarian) {
    const marianDate = dateISO ? parseLocalDate(dateISO) : new Date();
    const trimmed = scrubLoneParenLines(stripCeiMarianTail(blocks));
    blocks.length = 0;
    blocks.push(...trimmed);
    if (!blocks.some((b) => b.k === "marian")) {
      blocks.push({ k: "title", text: "ANTIFONE DELLA BEATA VERGINE MARIA" });
      blocks.push({ k: "marian", antiphons: marianAntiphonsForDate(marianDate) });
    }
  }

  const clean = applyTonePhrases(
    coalesceResponsory(
      dropOrphanStarLines(
        mergeResponsoryColumnWraps(
        mergeRubricPrefixLines(
          attachJoinCrossBeforePsalmHead(
            dropRepeatAntiphonRubrics(
            attachOrphanAntiphonText(
              mergeSplitHemistichStanzas(
              scrubLoneParenLines(
                blocks.filter((b) => {
                  if (b.k === "prose") {
                    if (b.text.trim() === JOIN_CROSS_MARK) return true;
                    if (/^[.\s·•…]+$/.test(b.text)) return false;
                    return !isChromeText(b.text) && b.text.length > 1;
                  }
                  if (b.k === "tone") return b.intro.length > 1 && !isChromeText(b.intro);
                  if (b.k === "rubric") return !!(b.lab || b.text);
                  if (b.k === "stanza") return b.lines.length > 0;
                  return true;
                }),
              ),
              ),
            ),
            ),
          ),
        ),
        ),
      ),
    ),
  );

  if (clean.length === 0) {
    return {
      hour,
      blocks: [],
      error: "Testo non disponibile. Riprova con la connessione, oppure scarica 10 giorni dalla Home.",
    };
  }
  return {
    hour,
    blocks: renumberSalmodiaAntiphons(
      normalizeGospelCanticleAntLabels(
      peelGluedCanticleCites(
        capitalizePsalmOpenings(
          repairCeiPsalm94FlexAnomaly(
            repairCeiPsalm8JoinAnomaly(
            stripAntiphonEchoFromPsalmVerses(
              mergeLoneJoinCrossBlocks(
                applyBundledGospelCanticles(
                  dropRepeatedPsalmCaption(
                    enrichPsalmHeads(
                      normalizeIntroVrStanzas(
                        migrateOreBlocks(repositionPatristicThemeSub(clean), { hour }),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    ),
    ),
    ),
  };
}

function isChromeText(t: string): boolean {
  const s = t.trim();
  if (/^<\/?[a-zA-Z][\w:-]*[^>]*>?$/.test(s) || /^\/?[a-z][\w-]*>$/.test(s)) return true;
  if (/^!doctype\b/i.test(s) || /^doctype html>?$/i.test(s)) return true;
  if (/^(div|span|section|p)\s+class=/i.test(s) || /^class\s*=/i.test(s) || /^br$/i.test(s)) return true;
  return /facebook|twitter|whatsapp|condividi|grandezza testo|\bstampa\b|\binvia\b|javascript:|sharer\.php|cookie|privacy policy|sito ufficiale|chiesacattolica\.it|lettura a schermo intero|nessun contenuto trovato|conferenza episcopale/i.test(
    t,
  );
}

const MEDIA_HEAD: Record<MediaId, { it: string; la: string }> = {
  terza: { it: "terza", la: "Tertiam" },
  sesta: { it: "sesta", la: "Sextam" },
  nona: { it: "nona", la: "Nonam" },
};

/** Indice del titolo d'ora, non di inni («L'ora terza risuona») o orazioni («all'ora terza»). */
function mediaHeadingIndex(frag: string, id: MediaId): number {
  const { it, la } = MEDIA_HEAD[id];
  const patterns = [
    new RegExp(`<h[1-3]\\b[^>]*>\\s*Ora\\s+${it}\\s*</h[1-3]>`, "i"),
    new RegExp(`<h[1-3]\\b[^>]*>\\s*Ad\\s+${la}\\s*</h[1-3]>`, "i"),
    new RegExp(`<(?:div|span)[^>]*class="[^"]*lo_titolo[^"]*"[^>]*>\\s*ORA\\s+${it}\\s*<`, "i"),
  ];
  let best = -1;
  for (const re of patterns) {
    const idx = frag.search(re);
    if (idx >= 0 && (best < 0 || idx < best)) best = idx;
  }
  return best;
}

export function splitOraMediaHtml(html: string): Record<MediaId, string> {
  const frag = liturgicalFragment(html);
  const terzaAt = mediaHeadingIndex(frag, "terza");
  const sestaAt = mediaHeadingIndex(frag, "sesta");
  const nonaAt = mediaHeadingIndex(frag, "nona");
  const out: Record<MediaId, string> = { terza: frag, sesta: frag, nona: frag };
  if (sestaAt < 0 && nonaAt < 0) return out;

  const terzaStart = terzaAt >= 0 && (sestaAt < 0 || terzaAt < sestaAt) ? terzaAt : 0;
  if (sestaAt >= 0) {
    out.terza = frag.slice(terzaStart, sestaAt);
    if (nonaAt > sestaAt) {
      out.sesta = frag.slice(sestaAt, nonaAt);
      out.nona = frag.slice(nonaAt);
    } else {
      out.sesta = frag.slice(sestaAt);
      if (nonaAt >= 0) out.nona = frag.slice(nonaAt);
    }
  } else if (nonaAt >= 0) {
    out.terza = frag.slice(terzaStart, nonaAt);
    out.nona = frag.slice(nonaAt);
  }
  return out;
}

export function extractInvitatoryAntiphon(html: string): string {
  const frag = liturgicalFragment(html);
  const ant = frag.match(/<div[^>]*class="[^"]*lo_antifona[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
  if (ant) {
    const lab = stripTags(ant[1]);
    if (!/^V\.?$|^R\.?$/i.test(lab) && lab.length > 8) return lab;
  }
  const m = frag.match(/Ant\.\s*<\/(?:span|div)>\s*([\s\S]{10,400}?)(?:<div class="lo_|SALMO)/i);
  if (m) {
    const t = stripTags(m[1]);
    if (t.length > 8 && !/^V\.|^R\./.test(t)) return t;
  }
  return "";
}
