import type { Hymn } from "./types";

function hymnBlob(h: Hymn): string {
  return h.stanzas.flat().join(" ");
}

const IT_WORDS =
  /\b(che|della|delle|del|dell|ed|il|lo|gli|nella|nello|degli|alla|alle|allo|sono|perché|perche|nel|dal|sul|sulla|una|questo|questa|tuo|tua|nostro|cuore|cuori|presso|madre|figlio|signore|pace|cielo|stelle|sapienza|mistero|unico|trino|eterno|amore|lode|benigno|discendi|accordino|unisca)\b/gi;

/** Incipit tipici degli inni italiani CEI (spesso con accenti che somigliano al latino). */
const IT_HYMN_MARKERS =
  /\b(riv[eéè]laci|paraclito|nell['’]intimo|o\s+spirito|o\s+luce|voce\s+e\s+mente)\b/i;

const LATIN_ORTHO = /[æœǽáéíóúý]/gi;
const LATIN_WORDS =
  /\b(Stabat|Eia|mater|amóris|amoris|lúgeam|lugeam|vírginum|virginum|términum|terminum|hóram|horam|cæli|coeli|cœli|Christe|Domin[eu]s|nobis|tibi)\b/i;

export function looksLatinText(text: string): boolean {
  const t = String(text || "").normalize("NFC");
  if (!t.trim()) return false;
  if (IT_HYMN_MARKERS.test(t)) return false;
  const latinOrtho = (t.match(LATIN_ORTHO) || []).length;
  const italian = (t.match(IT_WORDS) || []).length;
  if (italian >= 2 && latinOrtho < 4) return false;
  if (LATIN_WORDS.test(t) && italian <= 2) return true;
  if (latinOrtho >= 3 && italian <= 2) return true;
  if (latinOrtho >= 1 && italian === 0) return true;
  return false;
}

export function looksItalianText(text: string): boolean {
  const t = String(text || "").normalize("NFC");
  const italian = (t.match(IT_WORDS) || []).length;
  return italian >= 3 && !looksLatinText(t);
}

/** Parole (≥2 lettere): frazione che termina in consonante — tipico del latino liturgico vs italiano. */
export function hymnWordConsonantEndRatio(text: string): number {
  const words = String(text || "")
    .normalize("NFC")
    .match(/\p{L}{2,}/gu);
  if (!words || words.length < 6) return 0;
  let ends = 0;
  for (const w of words) {
    const last = w[w.length - 1]!;
    if (/[bcdfghjklmnpqrstvwxyz]/i.test(last)) ends += 1;
  }
  return ends / words.length;
}

/** Inno da nascondere quando l’utente disattiva il latino (non usa solo la rubrica «Oppure»). */
export function isLatinOreHymn(h: Hymn): boolean {
  const blob = hymnBlob(h);
  if (looksItalianText(blob)) return false;
  if (looksLatinText(blob)) return true;
  const italianHits = (blob.match(IT_WORDS) || []).length;
  const consRatio = hymnWordConsonantEndRatio(blob);
  if (consRatio >= 0.34 && italianHits < 6) return true;
  if (consRatio >= 0.26 && italianHits < 3) return true;
  return false;
}

/** Tenere almeno un inno se tutto il blocco risultasse latino (giorno raro). */
export function filterOreHymnsForDisplay(hymns: Hymn[], showLatin: boolean): Hymn[] {
  if (showLatin || !hymns.length) return hymns;
  const kept = hymns.filter((h) => !isLatinOreHymn(h));
  return kept.length ? kept : hymns;
}

export function hymnNeedsItalianAlternate(hymns: Hymn[]): boolean {
  if (!hymns.length) return false;
  if (hymns.some((h) => looksItalianText(hymnBlob(h)))) return false;
  return hymns.every((h) => looksLatinText(hymnBlob(h)));
}

function incipit(h: Hymn): string {
  const line = h.stanzas[0]?.[0] || "";
  return line
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^a-zàèéìòùäöüæœ]+/g, "")
    .slice(0, 28);
}

export function prependItalianHymn(hymns: Hymn[], italian: Hymn): Hymn[] {
  if (!italian.stanzas.length) return hymns;
  const itKey = incipit(italian);
  if (itKey && hymns.some((h) => incipit(h) === itKey)) return hymns;
  // liturgiadelleore.it dà l'inno del giorno in italiano, non la traduzione
  // del latino CEI: lo accettiamo salvo che sia a sua volta latino.
  if (looksLatinText(hymnBlob(italian))) return hymns;
  const rest = hymns.map((h, i) => {
    if (i === 0 && !h.label) return { ...h, label: "Oppure:" };
    return h;
  });
  return [{ label: null, stanzas: italian.stanzas }, ...rest];
}
