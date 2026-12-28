import fs from "fs";
import { createRequire } from "module";
import path from "path";
import { extractThemeChoicesFromSettings } from "./checkers-static";
import type { AuditIssue } from "./types";

export const DEFAULT_WEB_BASE_URL = "http://localhost:8081";

const FRONTEND_DIR = path.resolve(__dirname, "..", "..");
const FAIL_SCREENSHOT_PATH = path.join(FRONTEND_DIR, "scripts", "_audit-web-fail.png");
const FALLBACK_THEME_LABELS = ["Scuro", "Ardesia", "Blu notte", "Notte morbida"];

interface PlaywrightResponseLike {
  status(): number;
}

interface PlaywrightPageLike {
  on(event: "pageerror", listener: (err: Error) => void): void;
  on(event: "console", listener: (msg: { type(): string; text(): string }) => void): void;
  goto(
    url: string,
    options?: { waitUntil?: "load" | "domcontentloaded" | "networkidle"; timeout?: number },
  ): Promise<PlaywrightResponseLike | null>;
  waitForFunction(
    fn: (...args: unknown[]) => unknown,
    arg?: unknown,
    options?: { timeout?: number },
  ): Promise<unknown>;
  evaluate<T>(fn: () => T): Promise<T>;
  evaluate<T, A>(fn: (arg: A) => T, arg: A): Promise<T>;
  screenshot(options: { path: string; fullPage?: boolean }): Promise<unknown>;
}

interface PlaywrightContextLike {
  newPage(): Promise<PlaywrightPageLike>;
  close(): Promise<void>;
}

interface PlaywrightBrowserLike {
  newContext(options?: { viewport?: { width: number; height: number } }): Promise<PlaywrightContextLike>;
  close(): Promise<void>;
}

interface PlaywrightModuleLike {
  chromium: {
    launch(options?: { headless?: boolean }): Promise<PlaywrightBrowserLike>;
  };
}

function isPlaywrightModule(mod: unknown): mod is PlaywrightModuleLike {
  if (!mod || typeof mod !== "object") return false;
  const candidate = mod as { chromium?: { launch?: unknown }; default?: { chromium?: { launch?: unknown } } };
  if (typeof candidate.chromium?.launch === "function") return true;
  if (typeof candidate.default?.chromium?.launch === "function") return true;
  return false;
}

function unwrapPlaywright(mod: unknown): PlaywrightModuleLike | null {
  if (!isPlaywrightModule(mod)) return null;
  const candidate = mod as { chromium?: PlaywrightModuleLike["chromium"]; default?: PlaywrightModuleLike };
  if (candidate.chromium && typeof candidate.chromium.launch === "function") {
    return candidate as PlaywrightModuleLike;
  }
  return candidate.default ?? null;
}

async function loadPlaywright(): Promise<PlaywrightModuleLike | null> {
  const localRequire = createRequire(__filename);
  const candidatePaths = [
    path.join(FRONTEND_DIR, "scripts", "node_modules", "playwright"),
    path.join(FRONTEND_DIR, "..", "scripts", "node_modules", "playwright"),
    "playwright",
  ];

  for (const target of candidatePaths) {
    try {
      const loaded = localRequire(target);
      const pw = unwrapPlaywright(loaded);
      if (pw) return pw;
    } catch {
      // Try next resolution candidate
    }
  }

  try {
    const pkgName = "playwright";
    const loaded: unknown = await import(pkgName);
    return unwrapPlaywright(loaded);
  } catch {
    return null;
  }
}

function localTodayISO(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function isConnectionRefusedError(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.message} ${String((err as { cause?: unknown }).cause ?? "")}` : String(err);
  return /ECONNREFUSED|ERR_CONNECTION_REFUSED|ERR_CONNECTION_RESET|ERR_NAME_NOT_RESOLVED|fetch failed|connect ECONNREFUSED/i.test(
    msg,
  );
}

async function probeServerReachable(baseUrl: string): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5_000);
  try {
    await fetch(baseUrl, { method: "GET", signal: controller.signal });
    return true;
  } catch (err) {
    if (isConnectionRefusedError(err)) return false;
    // Timeout (e.g., Metro cold-start bundling): server may be up; let Playwright navigate with full timeout
    return true;
  } finally {
    clearTimeout(timer);
  }
}

async function captureFailureScreenshot(
  page: PlaywrightPageLike,
  alreadyCaptured: { path?: string },
): Promise<string | undefined> {
  if (alreadyCaptured.path) return alreadyCaptured.path;
  try {
    fs.mkdirSync(path.dirname(FAIL_SCREENSHOT_PATH), { recursive: true });
    await page.screenshot({ path: FAIL_SCREENSHOT_PATH, fullPage: true });
    alreadyCaptured.path = FAIL_SCREENSHOT_PATH;
    return FAIL_SCREENSHOT_PATH;
  } catch {
    return undefined;
  }
}

const FATAL_OVERLAY_RE =
  /(Unable to resolve module|Metro has encountered an error|Bundling failed|Uncaught Error:|ReferenceError:|SyntaxError:)/i;

async function waitForRenderedText(
  page: PlaywrightPageLike,
  minChars: number,
  timeout = 15_000,
): Promise<string> {
  try {
    await page.waitForFunction(
      (min: unknown) => {
        const len = typeof min === "number" ? min : 10;
        return (document.body?.innerText || "").trim().length >= len;
      },
      minChars,
      { timeout },
    );
  } catch {
    // Return whatever text is currently rendered so caller can diagnose
  }
  return page.evaluate(() => (document.body?.innerText || "").trim());
}

async function waitForSelectorOrText(
  page: PlaywrightPageLike,
  testId: string,
  expectedSubstrings: string[],
  timeout = 15_000,
): Promise<{ hasTestId: boolean; text: string }> {
  try {
    await page.waitForFunction(
      (arg: unknown) => {
        const cfg = arg as { testId: string; expectedSubstrings: string[] };
        if (document.querySelector(`[data-testid="${cfg.testId}"]`)) return true;
        const bodyText = (document.body?.innerText || "").toLowerCase();
        return cfg.expectedSubstrings.some((s) => bodyText.includes(s.toLowerCase()));
      },
      { testId, expectedSubstrings },
      { timeout },
    );
  } catch {
    // Fall through to inspect DOM state
  }

  return page.evaluate((id: string) => {
    return {
      hasTestId: Boolean(document.querySelector(`[data-testid="${id}"]`)),
      text: (document.body?.innerText || "").trim(),
    };
  }, testId);
}

export async function auditWeb(
  baseUrl: string = DEFAULT_WEB_BASE_URL,
): Promise<AuditIssue[]> {
  const issues: AuditIssue[] = [];
  const normalizedBaseUrl = (baseUrl || DEFAULT_WEB_BASE_URL).replace(/\/+$/, "");

  const playwright = await loadPlaywright();
  if (!playwright) {
    issues.push({
      scope: "web",
      severity: "warn",
      code: "WEB_PLAYWRIGHT_MISSING",
      message: "Playwright is not installed; skipping web UI checks.",
      hint: "Install Playwright (e.g. `npm install --prefix scripts playwright`) to enable automated web checks.",
    });
    return issues;
  }

  const reachable = await probeServerReachable(normalizedBaseUrl);
  if (!reachable) {
    issues.push({
      scope: "web",
      severity: "error",
      code: "WEB_SERVER_DOWN",
      message: `Web server is not reachable at ${normalizedBaseUrl} (connection refused or timed out).`,
      route: normalizedBaseUrl,
      hint: "Start the Expo web dev server first by running `yarn web` in frontend/.",
    });
    return issues;
  }

  let browser: PlaywrightBrowserLike | null = null;
  const screenshotState: { path?: string } = {};

  try {
    browser = await playwright.chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();

    let routePageErrors: string[] = [];
    page.on("pageerror", (err) => {
      routePageErrors.push(err?.message || String(err));
    });

    const resetRouteErrors = () => {
      routePageErrors = [];
    };

    const failWithScreenshot = async (
      issue: Omit<AuditIssue, "scope" | "severity" | "screenshotPath">,
    ) => {
      const screenshotPath = await captureFailureScreenshot(page, screenshotState);
      issues.push({
        scope: "web",
        severity: "error",
        ...issue,
        screenshotPath,
      });
    };

    // 1) Home route "/"
    resetRouteErrors();
    try {
      const homeResp = await page.goto(`${normalizedBaseUrl}/`, {
        waitUntil: "domcontentloaded",
        timeout: 25_000,
      });
      const status = homeResp?.status() ?? 0;
      const homeText = await waitForRenderedText(page, 15, 15_000);

      if (status >= 500) {
        await failWithScreenshot({
          code: "WEB_HOME_HTTP_ERROR",
          message: `Home route "/" returned HTTP ${status}.`,
          route: "/",
        });
      } else if (routePageErrors.length > 0 || FATAL_OVERLAY_RE.test(homeText)) {
        await failWithScreenshot({
          code: "WEB_HOME_CRASH",
          message: `Home route "/" crashed with runtime/bundler error.`,
          route: "/",
          details: routePageErrors.join(" | ") || homeText.slice(0, 400),
        });
      } else if (homeText.length < 15) {
        await failWithScreenshot({
          code: "WEB_HOME_EMPTY",
          message: `Home route "/" rendered insufficient visible text (${homeText.length} chars).`,
          route: "/",
        });
      }
    } catch (err) {
      if (isConnectionRefusedError(err)) {
        issues.push({
          scope: "web",
          severity: "error",
          code: "WEB_SERVER_DOWN",
          message: `Connection refused while navigating to ${normalizedBaseUrl}/.`,
          route: "/",
          hint: "Start the Expo web dev server first by running `yarn web` in frontend/.",
        });
        return issues;
      }
      await failWithScreenshot({
        code: "WEB_HOME_NAV_FAIL",
        message: `Failed to navigate to Home route "/": ${err instanceof Error ? err.message : String(err)}`,
        route: "/",
      });
    }

    // 2) Ore index "/ore" and reader "/ore-leggi" with today's date
    const todayISO = localTodayISO();
    const oreRoute = `/ore?date=${todayISO}`;
    resetRouteErrors();
    try {
      const oreResp = await page.goto(`${normalizedBaseUrl}${oreRoute}`, {
        waitUntil: "domcontentloaded",
        timeout: 25_000,
      });
      const status = oreResp?.status() ?? 0;
      const oreState = await waitForSelectorOrText(
        page,
        "ore-index-screen",
        ["Liturgia delle Ore", "Lodi", "Vespri", "Compieta"],
        15_000,
      );

      if (status >= 500 || routePageErrors.length > 0 || FATAL_OVERLAY_RE.test(oreState.text)) {
        await failWithScreenshot({
          code: "WEB_ORE_CRASH",
          message: `Ore screen "${oreRoute}" crashed or returned HTTP ${status}.`,
          route: oreRoute,
          date: todayISO,
          details: routePageErrors.join(" | ") || oreState.text.slice(0, 400),
        });
      } else if (
        !oreState.hasTestId &&
        !/Liturgia delle Ore|Lodi|Vespri|Compieta/i.test(oreState.text)
      ) {
        await failWithScreenshot({
          code: "WEB_ORE_EMPTY",
          message: `Ore screen "${oreRoute}" did not display expected Liturgia delle Ore content.`,
          route: oreRoute,
          date: todayISO,
          details: oreState.text.slice(0, 300),
        });
      }
    } catch (err) {
      await failWithScreenshot({
        code: "WEB_ORE_NAV_FAIL",
        message: `Failed to open "${oreRoute}": ${err instanceof Error ? err.message : String(err)}`,
        route: oreRoute,
        date: todayISO,
      });
    }

    const oreLeggiRoute = `/ore-leggi?date=${todayISO}&hour=lodi`;
    resetRouteErrors();
    try {
      const leggiResp = await page.goto(`${normalizedBaseUrl}${oreLeggiRoute}`, {
        waitUntil: "domcontentloaded",
        timeout: 25_000,
      });
      const status = leggiResp?.status() ?? 0;
      const leggiState = await waitForSelectorOrText(
        page,
        "ore-read-scroll",
        ["Lodi", "Ant.", "Salmo", "Gloria", "Testo non disponibile"],
        15_000,
      );

      if (status >= 500 || routePageErrors.length > 0 || FATAL_OVERLAY_RE.test(leggiState.text)) {
        await failWithScreenshot({
          code: "WEB_ORE_LEGGI_CRASH",
          message: `Ore reader "${oreLeggiRoute}" crashed or returned HTTP ${status}.`,
          route: oreLeggiRoute,
          date: todayISO,
          hour: "lodi",
          details: routePageErrors.join(" | ") || leggiState.text.slice(0, 400),
        });
      } else if (/Testo non disponibile/i.test(leggiState.text) || leggiState.text.length < 40) {
        // Fallback to bundled Invitatorio so offline/CORS web environments still verify reader rendering
        const fallbackRoute = `/ore-leggi?date=${todayISO}&hour=invitatorio`;
        resetRouteErrors();
        await page.goto(`${normalizedBaseUrl}${fallbackRoute}`, {
          waitUntil: "domcontentloaded",
          timeout: 25_000,
        });
        const invitState = await waitForSelectorOrText(
          page,
          "ore-read-scroll",
          ["Invitatorio", "Signore", "Salmo", "Gloria"],
          15_000,
        );

        if (routePageErrors.length > 0 || FATAL_OVERLAY_RE.test(invitState.text)) {
          await failWithScreenshot({
            code: "WEB_ORE_LEGGI_CRASH",
            message: `Ore reader "${fallbackRoute}" crashed.`,
            route: fallbackRoute,
            date: todayISO,
            hour: "invitatorio",
            details: routePageErrors.join(" | ") || invitState.text.slice(0, 400),
          });
        } else if (
          invitState.text.length < 40 ||
          !/Signore|Salmo|Gloria|Invitatorio/i.test(invitState.text)
        ) {
          await failWithScreenshot({
            code: "WEB_ORE_LEGGI_EMPTY",
            message: `Ore reader did not show sample liturgical text on lodi or bundled invitatorio.`,
            route: fallbackRoute,
            date: todayISO,
            hour: "invitatorio",
            details: invitState.text.slice(0, 300),
          });
        }
      }
    } catch (err) {
      await failWithScreenshot({
        code: "WEB_ORE_LEGGI_NAV_FAIL",
        message: `Failed to open "${oreLeggiRoute}": ${err instanceof Error ? err.message : String(err)}`,
        route: oreLeggiRoute,
        date: todayISO,
        hour: "lodi",
      });
    }

    // 3) Settings / themes route "/impostazioni"
    const settingsRoute = "/impostazioni";
    resetRouteErrors();
    try {
      const settingsResp = await page.goto(`${normalizedBaseUrl}${settingsRoute}`, {
        waitUntil: "domcontentloaded",
        timeout: 25_000,
      });
      const status = settingsResp?.status() ?? 0;

      if (status !== 404) {
        const settingsState = await waitForSelectorOrText(
          page,
          "settings-screen",
          ["Impostazioni", "Tema"],
          15_000,
        );

        const isNotFoundPage =
          /Unmatched Route|Page could not be found|404/i.test(settingsState.text) &&
          !settingsState.hasTestId;

        if (!isNotFoundPage) {
          if (
            status >= 500 ||
            routePageErrors.length > 0 ||
            FATAL_OVERLAY_RE.test(settingsState.text)
          ) {
            await failWithScreenshot({
              code: "WEB_SETTINGS_CRASH",
              message: `Settings route "${settingsRoute}" crashed or returned HTTP ${status}.`,
              route: settingsRoute,
              details: routePageErrors.join(" | ") || settingsState.text.slice(0, 400),
            });
          } else {
            const themeChoices = extractThemeChoicesFromSettings();
            const expectedThemeLabels =
              themeChoices.length > 0
                ? themeChoices.map((t) => t.label).filter(Boolean)
                : FALLBACK_THEME_LABELS;

            const lowerBody = settingsState.text.toLowerCase();
            const missingThemes = expectedThemeLabels.filter(
              (label) => !lowerBody.includes(label.toLowerCase()),
            );

            if (missingThemes.length > 0) {
              await failWithScreenshot({
                code: "WEB_THEMES_MISSING",
                message: `Theme name(s) missing in Settings DOM: ${missingThemes.join(", ")}.`,
                route: settingsRoute,
                details: `Expected: ${expectedThemeLabels.join(", ")}`,
              });
            }
          }
        }
      }
    } catch (err) {
      await failWithScreenshot({
        code: "WEB_SETTINGS_NAV_FAIL",
        message: `Failed to open Settings route "${settingsRoute}": ${err instanceof Error ? err.message : String(err)}`,
        route: settingsRoute,
      });
    }

    await context.close().catch(() => {});
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
  }

  return issues;
}
