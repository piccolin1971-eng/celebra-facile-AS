/**
 * Audit qualità Celebra V1 — report solo errori.
 * Uso: yarn audit:app [YYYY-MM-DD] [giorni]
 *      yarn audit:app --scope=ore,messa,static,web --json=out.json --verbose
 */
import { writeFileSync } from "node:fs";
import { addDays, localDateStr, parseLocalDate, todayStr } from "../src/dateUtils";
import { auditMessaDays, type AuditIssue as MessaOreIssue } from "./audit-app/checkers-messa";
import { auditOreDays } from "./audit-app/checkers-ore";
import { auditStatic } from "./audit-app/checkers-static";
import { auditWeb, DEFAULT_WEB_BASE_URL } from "./audit-app/checkers-web";
import type { AuditIssue, AuditReport } from "./audit-app/types";

(globalThis as { __DEV__?: boolean }).__DEV__ = false;

const SKIP_CODES = new Set(["CEI_SKIP", "WEB_PLAYWRIGHT_MISSING"]);

function parseArgs(argv: string[]) {
  let start = todayStr();
  let days = 7;
  let scopes = new Set(["ore", "messa", "static", "web"]);
  let jsonPath: string | null = null;
  let verbose = false;
  let webUrl = DEFAULT_WEB_BASE_URL;

  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--scope=")) {
      scopes = new Set(
        a
          .slice("--scope=".length)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
      continue;
    }
    if (a.startsWith("--json=")) {
      jsonPath = a.slice("--json=".length);
      continue;
    }
    if (a === "--verbose") {
      verbose = true;
      continue;
    }
    if (a.startsWith("--web=")) {
      webUrl = a.slice("--web=".length);
      continue;
    }
    positional.push(a);
  }
  if (positional[0]) start = positional[0];
  if (positional[1]) {
    const n = parseInt(positional[1], 10);
    if (Number.isFinite(n) && n >= 1) days = n;
  }
  return { start, days, scopes, jsonPath, verbose, webUrl };
}

function dateRange(start: string, days: number): string[] {
  const d0 = parseLocalDate(start);
  const out: string[] = [];
  for (let i = 0; i < days; i++) out.push(localDateStr(addDays(d0, i)));
  return out;
}

function fromOreMessa(i: MessaOreIssue): AuditIssue {
  const skip = SKIP_CODES.has(i.code);
  return {
    scope: i.scope,
    severity: skip ? "info" : "error",
    code: i.code,
    message: i.detail,
    date: i.date,
    hour: i.hour,
  };
}

function isFail(i: AuditIssue): boolean {
  return i.severity === "error" || (i.severity === "warn" && !SKIP_CODES.has(i.code));
}

function printReport(
  issues: AuditIssue[],
  meta: { start: string; days: number; durationMs: number },
  verbose: boolean,
) {
  const fails = issues.filter(isFail);
  const skips = issues.filter((i) => SKIP_CODES.has(i.code));

  if (!fails.length) {
    console.log(`Audit OK — ${meta.start} +${meta.days - 1} giorni (${Math.round(meta.durationMs / 1000)}s)`);
    if (skips.length) {
      console.log(`Skip: ${skips.length} (CEI / Playwright non disponibile)`);
    }
    return;
  }

  console.log(`Audit — ${meta.start} → ${meta.days} giorni — ${fails.length} problemi\n`);

  const groups = new Map<string, AuditIssue[]>();
  for (const i of fails) {
    const key = `${i.scope}\t${i.date ?? ""}\t${i.hour ?? ""}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(i);
  }

  const sortedKeys = [...groups.keys()].sort();
  for (const key of sortedKeys) {
    const [scope, date, hour] = key.split("\t");
    const head = [scope, date, hour].filter(Boolean).join(" · ");
    console.log(head);
    for (const i of groups.get(key)!) {
      const tail = [i.message, i.details].filter(Boolean).join(" — ");
      console.log(`  ${i.code}  ${tail}`);
      if (i.hint) console.log(`           ${i.hint}`);
      if (i.screenshotPath) console.log(`           screenshot: ${i.screenshotPath}`);
    }
    console.log("");
  }

  if (skips.length) {
    console.log(`Skip (non contati come fail): ${skips.length}`);
  }

  if (verbose) {
    console.log(`---\nTotale righe report: ${fails.length} errori, ${issues.length} righe grezze`);
  }
}

function buildReport(issues: AuditIssue[], started: number): AuditReport {
  const errors = issues.filter((i) => i.severity === "error").length;
  const warnings = issues.filter((i) => i.severity === "warn").length;
  const infos = issues.filter((i) => i.severity === "info").length;
  const finished = Date.now();
  return {
    startedAt: new Date(started).toISOString(),
    finishedAt: new Date(finished).toISOString(),
    durationMs: finished - started,
    ok: errors === 0,
    summary: { total: issues.length, errors, warnings, infos },
    issues,
  };
}

async function main() {
  const { start, days, scopes, jsonPath, verbose, webUrl } = parseArgs(process.argv.slice(2));
  const isos = dateRange(start, days);
  const started = Date.now();

  const merged = await Promise.all(
    [
      scopes.has("static") ? auditStatic() : Promise.resolve([]),
      scopes.has("ore") ? auditOreDays(isos).then((l) => l.map(fromOreMessa)) : Promise.resolve([]),
      scopes.has("messa") ? auditMessaDays(isos).then((l) => l.map(fromOreMessa)) : Promise.resolve([]),
      scopes.has("web") ? auditWeb(webUrl) : Promise.resolve([]),
    ].map((p) => p),
  );
  const flat = merged.flat();

  const report = buildReport(flat, started);
  printReport(flat, { start, days, durationMs: report.durationMs }, verbose);

  if (jsonPath) {
    writeFileSync(jsonPath, JSON.stringify(report, null, 2), "utf8");
    if (verbose) console.log(`JSON: ${jsonPath}`);
  }

  if (!report.ok) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});