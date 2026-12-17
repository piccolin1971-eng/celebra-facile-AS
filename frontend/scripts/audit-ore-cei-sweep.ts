/**
 * Verifica Ore vs CEI: inni (duplicati, latino/italiano, filtro) + controlli strutturali.
 * Uso: npx tsx scripts/audit-ore-cei-sweep.ts [YYYY-MM-DD] [giorni]
 */
import { writeFileSync } from "node:fs";
import { fetchCeiUrl } from "../src/liturgyScraper";
import { localDateStr, parseLocalDate } from "../src/dateUtils";
import { extractHoursBanner, liturgicalFragment } from "../src/ore/html";
import { hourHeadMeta } from "../src/ore/dayHead";
import { parseHourHtml, splitOraMediaHtml } from "../src/ore/parseHour";
import { hoursUrlForHour } from "../src/ore/scraper";
import { getBundledCompline } from "../src/ore/complineBundled";
import {
  filterOreHymnsForDisplay,
  isLatinOreHymn,
} from "../src/ore/hymnLang";
import { hourParsedHymnLooksCollapsed } from "../src/ore/hourCacheHealth";
import type { MediaId, OreBlock, OreHourId, ParsedHour } from "../src/ore/types";

const START = process.argv[2] || "2026-10-01";
const DAYS = Number(process.argv[3] || 78);
const OUT = "scripts/_ore-cei-sweep.json";

const HOURS: OreHourId[] = ["invitatorio", "ufficio", "lodi", "ora-media", "vespri", "compieta"];

function isoAdd(iso: string, n: number): string {
  const d = parseLocalDate(iso);
  d.setDate(d.getDate() + n);
  return localDateStr(d);
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchHtml(dateISO: string, hour: OreHourId): Promise<string> {
  const direct = hoursUrlForHour(dateISO, hour);
  const html = await fetchCeiUrl(direct);
  if (!html || html.length < 800) throw new Error(`HTML corto ${hour}`);
  return html;
}

function blobOf(blocks: OreBlock[]): string {
  return blocks
    .map((b) => {
      if (b.k === "stanza") return b.lines.join("\n");
      if (b.k === "hymn") return b.hymns.map((h) => h.stanzas.flat().join("\n")).join("\n");
      if (b.k === "rubric") return `${b.lab} ${b.text}`;
      if (b.k === "psalmHead") return `${b.num} ${b.name}`;
      if (b.k === "title" || b.k === "prose" || b.k === "omit") return b.text;
      if (b.k === "marian") return b.antiphons.flat().join("\n");
      return "";
    })
    .join("\n");
}

function hymnDisplayIssues(hour: OreHourId | MediaId, blocks: OreBlock[]): string[] {
  const out: string[] = [];
  const hi = blocks.findIndex((b) => b.k === "hymn");
  if (hi < 0) return out;
  const hb = blocks[hi];
  if (hb.k !== "hymn") return out;

  const hymns = hb.hymns;
  const filtered = filterOreHymnsForDisplay(hymns, false);
  if (!filtered.length) out.push("INNO_FILTRO_TUTTO_VUOTO");
  const latin = hymns.filter((h) => isLatinOreHymn(h));
  if (latin.length && filtered.length === hymns.length && hymns.length >= 2) {
    out.push("INNO_LATINO_NON_NASCOSTO_DAL_FILTRO");
  }
  for (const h of hymns) {
    if (h.label && /^Oppure/i.test(h.label) && !isLatinOreHymn(h)) {
      const t = h.stanzas.flat().join(" ");
      if (/Gesù|termine del giorno|sole senza tramonto|Uniamoci/i.test(t)) continue;
    }
  }

  const snippet = (h: (typeof hymns)[0], st = 1) =>
    h.stanzas[st]?.[0]?.slice(0, 24) || h.stanzas[0]?.[1]?.slice(0, 24) || "";
  const dupNeedle = snippet(hymns[0], 1) || snippet(hymns[0], 0);
  if (dupNeedle.length >= 12) {
    for (let j = hi + 1; j < Math.min(blocks.length, hi + 16); j++) {
      const b = blocks[j];
      if (b.k === "rubric" && /\d+\s*ant\./i.test(b.lab || "")) break;
      if (b.k === "psalmHead") break;
      if (b.k === "prose" && b.text.includes(dupNeedle.slice(0, 14))) {
        out.push("INNO_RIPETUTO_IN_PROSA");
        break;
      }
    }
  }

  if ((hour === "lodi" || hour === "ufficio") && hourParsedHymnLooksCollapsed(hour, { hour, blocks })) {
    out.push("INNO_PRIMA_STROFA_COLLASSATA");
  }
  return out;
}

function liturgyIssues(hour: OreHourId | MediaId, html: string, blocks: OreBlock[]): string[] {
  const out: string[] = [];
  const frag = liturgicalFragment(html);
  const blob = blobOf(blocks);
  if (!blocks.length) out.push("VUOTO");

  const junk = /facebook|condividi|javascript:/i;
  if (junk.test(blob)) out.push("RUMORE_PAGINA");

  if (hour !== "invitatorio" && hour !== "compieta" && !blocks.some((b) => b.k === "hymn" || /INNO/i.test(blob))) {
    if (/INNO\b/i.test(frag)) out.push("INNO_MANCANTE");
  }

  if ((hour === "lodi" || hour === "vespri") && !blocks.some((b) => b.k === "psalmHead")) {
    if (/SALMO|CANTICO/i.test(frag)) out.push("SALMODIA_MANCANTE");
  }

  if (hour === "lodi" && /ZACCARIA|Benedictus/i.test(frag) && !/Benedetto il Signore/i.test(blob)) {
    out.push("BENEDICTUS_MANCANTE");
  }
  if (hour === "vespri" && /MARIA|Magnificat/i.test(frag) && !/magnifica/i.test(blob)) {
    out.push("MAGNIFICAT_MANCANTE");
  }

  if ((hour === "lodi" || hour === "vespri") && />\s*ORAZIONE\s*</i.test(frag)) {
    if (!blocks.some((b) => b.k === "title" && /ORAZIONE/i.test(b.text))) out.push("ORAZIONE_MANCANTE");
  }

  if (hour === "ufficio" && /TE DEUM/i.test(frag) && !/Te Deum/i.test(blob)) out.push("TE_DEUM_MANCANTE");

  if (hour === "compieta") {
    if (!blocks.some((b) => b.k === "marian")) out.push("MARIANE_MANCANTI");
  }

  if ((hour === "terza" || hour === "sesta" || hour === "nona") && blocks.length < 6) {
    out.push("ORA_BREVE");
  }

  out.push(...hymnDisplayIssues(hour, blocks));
  return out;
}

type Row = { iso: string; hour: string; issues: string[]; hymns?: number; latin?: number };

async function runHour(iso: string, hour: OreHourId | MediaId, html: string, dateISO: string): Promise<Row> {
  const parsed: ParsedHour = parseHourHtml(html, hour, dateISO);
  const issues = liturgyIssues(hour, html, parsed.blocks);
  const hymns = parsed.blocks.filter((b) => b.k === "hymn").flatMap((b) => (b.k === "hymn" ? b.hymns : []));
  return {
    iso,
    hour,
    issues,
    hymns: hymns.length,
    latin: hymns.filter((h) => isLatinOreHymn(h)).length,
  };
}

async function main() {
  const rows: Row[] = [];
  const tally: Record<string, number> = {};
  const hymnStats = { withHymn: 0, withLatin: 0, latinHiddenOk: 0, hoursOk: 0 };
  const bump = (k: string) => {
    tally[k] = (tally[k] || 0) + 1;
  };

  console.log(`Sweep CEI ${START} + ${DAYS} giorni\n`);

  for (let i = 0; i < DAYS; i++) {
    const iso = isoAdd(START, i);
    const date = parseLocalDate(iso);
    let dayFails = 0;

    for (const hour of HOURS) {
      try {
        if (hour === "compieta") {
          const bundled = getBundledCompline(iso);
          if (bundled?.blocks?.length) {
            const issues = liturgyIssues("compieta", "", bundled.blocks);
            const hymns = bundled.blocks.filter((b) => b.k === "hymn").flatMap((b) => (b.k === "hymn" ? b.hymns : []));
            const row: Row = {
              iso,
              hour: "compieta",
              issues,
              hymns: hymns.length,
              latin: hymns.filter((h) => isLatinOreHymn(h)).length,
            };
            rows.push(row);
            if (hymns.length) hymnStats.withHymn += 1;
            if (row.latin) hymnStats.withLatin += 1;
            else if (hymns.length >= 2) hymnStats.latinHiddenOk += 1;
            if (!issues.length) hymnStats.hoursOk += 1;
            else {
              dayFails += 1;
              issues.forEach((iss) => bump(iss));
            }
            continue;
          }
        }

        const html = await fetchHtml(iso, hour);
        extractHoursBanner(html);
        hourHeadMeta(iso, "", extractHoursBanner(html));

        if (hour === "ora-media") {
          const parts = splitOraMediaHtml(html);
          for (const id of ["terza", "sesta", "nona"] as MediaId[]) {
            const row = await runHour(iso, id, parts[id], iso);
            rows.push(row);
            if (row.hymns) hymnStats.withHymn += 1;
            if (row.latin) hymnStats.withLatin += 1;
            else if ((row.hymns || 0) >= 2) hymnStats.latinHiddenOk += 1;
            if (!row.issues.length) hymnStats.hoursOk += 1;
            else {
              dayFails += 1;
              row.issues.forEach(bump);
            }
          }
        } else {
          const row = await runHour(iso, hour, html, iso);
          rows.push(row);
          if (row.hymns) hymnStats.withHymn += 1;
          if (row.latin) hymnStats.withLatin += 1;
          else if ((row.hymns || 0) >= 2) hymnStats.latinHiddenOk += 1;
          if (!row.issues.length) hymnStats.hoursOk += 1;
          else {
            dayFails += 1;
            row.issues.forEach(bump);
          }
        }
        await sleep(120);
      } catch (e) {
        const msg = String((e as Error).message || e);
        rows.push({ iso, hour, issues: [`RETE:${msg.slice(0, 60)}`] });
        bump("RETE");
        dayFails += 1;
      }
    }
    if (i % 7 === 0 || dayFails) {
      console.log(`${iso}  problemi=${dayFails}`);
    }
  }

  const fails = rows.filter((r) => r.issues.length);
  const summary = {
    start: START,
    days: DAYS,
    hoursChecked: rows.length,
    hoursClean: hymnStats.hoursOk,
    hymnStats,
    tally,
    sampleFails: fails.slice(0, 60),
  };
  writeFileSync(OUT, JSON.stringify({ summary, rows }, null, 2), "utf8");

  console.log("\n======== RIEPILOGO =========");
  console.log(`Ore controllate: ${rows.length} | senza problemi: ${hymnStats.hoursOk}`);
  console.log(`Con inno: ${hymnStats.withHymn} | con variante latina riconosciuta: ${hymnStats.withLatin}`);
  console.log("Conteggio problemi:", tally);
  console.log(`Dettaglio: ${OUT}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});