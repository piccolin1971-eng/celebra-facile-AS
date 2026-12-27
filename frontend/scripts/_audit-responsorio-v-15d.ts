/**
 * Audit responsorio breve (15 giorni): Lodi, Vespri, Compieta.
 * Segnala se il V. ha inglobato una riga CEI che inizia con minuscola (es. «per rivelare…»).
 *
 * Uso: npx tsx --require ./scripts/_rn-mock.cjs scripts/_audit-responsorio-v-15d.ts [YYYY-MM-DD] [giorni]
 */
import { addDays, localDateStr, parseLocalDate } from "../src/dateUtils";
import { fetchCeiUrl } from "../src/liturgyScraper";
import { getBundledCompline, complineNeedsCeiFetch } from "../src/ore/complineBundled";
import { migrateOreBlocks, parseHourHtml } from "../src/ore/parseHour";
import { hoursUrlForHour } from "../src/ore/scraper";
import type { OreBlock, OreHourId } from "../src/ore/types";

const HOURS: OreHourId[] = ["lodi", "vespri", "compieta"];
const LOWER = /^[a-zàèéìòùáâäç]/;

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

function responsoryStanza(blocks: OreBlock[]): string[] | null {
  let inResp = false;
  for (const b of blocks) {
    if (b.k === "title") inResp = /RESPONSORIO(?:\s+BREVE)?/i.test(b.text);
    else if (inResp && b.k === "stanza") return b.lines.map((l) => l.trim());
    else if (inResp && b.k === "title") break;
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

/** CEI ha V. + riga minuscola; in app non devono essere una sola riga. */
function auditAgainstCeiRaw(raw: string[], parsed: string[]): string[] {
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
      issues.push(`V. ingloba capo CEI: «${b.slice(0, 55)}…»`);
      continue;
    }
    const next = parsed[vIdx + 1]?.trim() ?? "";
    if ((!next || !next.startsWith(b.split(/\s+/)[0])) && pv.length > a.length + 8 && /\sper\s+[a-zàèéìòù]/i.test(pv)) {
      issues.push(`V. troppo lungo vs CEI (${pv.length}c): ${pv.slice(0, 70)}…`);
    }
  }
  return issues;
}

function heuristicParsedOnly(lines: string[]): string[] {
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
      issues.push(`euristico: V. con «…uomini per…» su una riga`);
    }
  }
  return issues;
}

async function loadHour(
  iso: string,
  hour: OreHourId,
): Promise<{ html: string | null; blocks: OreBlock[]; source: string; err?: string }> {
  const date = parseLocalDate(iso);
  if (hour === "compieta" && !complineNeedsCeiFetch(date)) {
    const bundled = getBundledCompline(iso);
    if (!bundled?.blocks?.length) {
      return { html: null, blocks: [], source: "bundled-missing", err: "bundled assente" };
    }
    return {
      html: null,
      blocks: migrateOreBlocks(bundled.blocks),
      source: "bundled",
    };
  }
  const html = (await fetchCeiUrl(hoursUrlForHour(iso, hour))) || "";
  const parsed = parseHourHtml(html, hour, iso);
  if (parsed.error) return { html, blocks: [], source: "cei", err: parsed.error };
  return { html, blocks: parsed.blocks, source: "cei" };
}

async function main() {
  const start = process.argv[2] || localDateStr(new Date());
  const days = Math.min(31, Math.max(1, parseInt(process.argv[3] || "15", 10) || 15));
  const startDate = parseLocalDate(start);

  type Row = { iso: string; hour: string; source: string; issues: string[]; err?: string };
  const rows: Row[] = [];

  for (let d = 0; d < days; d++) {
    const iso = localDateStr(addDays(startDate, d));
    for (const hour of HOURS) {
      try {
        const { html, blocks, source, err } = await loadHour(iso, hour);
        if (err) {
          rows.push({ iso, hour, source, issues: [err] });
          console.log(`${iso} ${hour.padEnd(8)} ${source.padEnd(10)} ERR  ${err}`);
          await sleep(80);
          continue;
        }
        const stanza = responsoryStanza(blocks);
        if (!stanza?.length) {
          rows.push({ iso, hour, source, issues: ["nessun responsorio breve"] });
          console.log(`${iso} ${hour.padEnd(8)} ${source.padEnd(10)} —    nessun RESPONSORIO`);
          await sleep(80);
          continue;
        }
        const raw = html ? normalizeCeiRespLines(html) : [];
        const issues = html ? auditAgainstCeiRaw(raw, stanza) : heuristicParsedOnly(stanza);
        rows.push({ iso, hour, source, issues });
        const tag = issues.length ? issues.join("; ") : "OK";
        console.log(`${iso} ${hour.padEnd(8)} ${source.padEnd(10)} ${issues.length ? "FAIL" : "OK  "}  ${tag}`);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        rows.push({ iso, hour, source: "?", issues: [msg] });
        console.log(`${iso} ${hour.padEnd(8)} ERRORE  ${msg}`);
      }
      await sleep(100);
    }
  }

  const bad = rows.filter((r) => r.issues.length);
  const withResp = rows.filter(
    (r) => !r.issues.some((x) => x === "nessun responsorio breve" || x.startsWith("bundled assente")),
  );
  const badResp = withResp.filter((r) => r.issues.length);
  console.log("\n---");
  console.log(
    `Finestra: ${start} + ${days - 1} giorni · ore: ${HOURS.join(", ")} · controlli: ${rows.length}`,
  );
  console.log(`Responsori controllati: ${withResp.length} · OK: ${withResp.length - badResp.length}`);
  console.log(`Segnalazioni: ${bad.length}`);
  const layoutFail = bad.filter((r) => !r.issues.every((x) => x.includes("non disponibile") || x.startsWith("bundled assente")));
  const skipped = bad.filter((r) => r.issues.every((x) => x.includes("non disponibile") || x.startsWith("bundled assente")));
  if (bad.length) {
    console.log("\nDettaglio:");
    for (const r of bad) {
      console.log(`  ${r.iso} ${r.hour} [${r.source}]: ${r.issues.join("; ")}`);
    }
  }
  if (skipped.length) {
    console.log(`\nSaltati (CEI non disponibile): ${skipped.length} — fuori impaginazione.`);
  }
  if (layoutFail.length) {
    process.exit(1);
  }
  console.log("Nessuna regressione V./capo riga sui responsori controllati.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});