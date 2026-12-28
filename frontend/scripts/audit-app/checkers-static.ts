import { spawn } from "child_process";
import fs from "fs";
import path from "path";
import ts from "typescript";
import type { AuditIssue } from "./types";

const FRONTEND_DIR = path.resolve(__dirname, "..", "..");
const SETTINGS_CONTEXT_PATH = path.join(FRONTEND_DIR, "src", "SettingsContext.tsx");
const RELEASE_HIGHLIGHTS_PATH = path.join(
  FRONTEND_DIR,
  "src",
  "data",
  "release-highlights.json",
);

export interface ThemeChoiceInfo {
  id: string;
  label: string;
  hint?: string;
  icon?: string;
}

const REQUIRED_THEME_COLOR_FIELDS = [
  "background",
  "surface",
  "bgSecondary",
  "border",
  "textPrimary",
  "textSecondary",
  "rubrics",
  "primary",
  "focus",
  "liturgicalGreen",
  "liturgicalRed",
  "liturgicalPurple",
  "liturgicalWhite",
  "liturgicalRose",
  "accentSection",
  "accentRito",
  "accentAntifona",
  "accentReading",
  "accentOrazione",
  "accentTropario",
  "accentPe",
  "accentPeConsecration",
  "accentPeSelectorBorder",
  "accentPeSelectorLabel",
  "accentPeSelectorValue",
  "accentPeModalBorder",
  "accentPeModalActiveBg",
  "accentPeModalActiveText",
  "markerCelebrant",
  "markerAssembly",
  "onPrimary",
] as const;

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
  spawnError?: string;
}

function runYarnOreParsers(cwd: string, timeoutMs = 60_000): Promise<CommandResult> {
  return new Promise((resolve) => {
    const isWin = process.platform === "win32";
    const child = isWin
      ? spawn("cmd.exe", ["/d", "/s", "/c", "yarn test:ore-parsers"], {
          cwd,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        })
      : spawn("yarn", ["test:ore-parsers"], {
          cwd,
          stdio: ["ignore", "pipe", "pipe"],
        });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      resolve({
        code: null,
        stdout,
        stderr,
        spawnError: `Timed out after ${timeoutMs}ms`,
      });
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout += String(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr += String(chunk);
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        code: null,
        stdout,
        stderr,
        spawnError: err.message,
      });
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

function getPropertyNameText(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return null;
}

function collectStringLiteralsFromExpr(expr: ts.Expression): string[] {
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return [expr.text];
  }
  if (ts.isConditionalExpression(expr)) {
    return [
      ...collectStringLiteralsFromExpr(expr.whenTrue),
      ...collectStringLiteralsFromExpr(expr.whenFalse),
    ];
  }
  if (ts.isParenthesizedExpression(expr)) {
    return collectStringLiteralsFromExpr(expr.expression);
  }
  return [];
}

function collectObjectFields(
  obj: ts.ObjectLiteralExpression,
  namedObjects: Map<string, Map<string, string[]>>,
): Map<string, string[]> {
  const fields = new Map<string, string[]>();

  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const key = getPropertyNameText(prop.name);
      if (key) {
        fields.set(key, collectStringLiteralsFromExpr(prop.initializer));
      }
    } else if (ts.isShorthandPropertyAssignment(prop)) {
      fields.set(prop.name.text, []);
    } else if (ts.isSpreadAssignment(prop)) {
      const spreadExpr = prop.expression;
      if (ts.isIdentifier(spreadExpr)) {
        const ref = namedObjects.get(spreadExpr.text);
        if (ref) {
          for (const [k, v] of ref.entries()) {
            fields.set(k, v);
          }
        }
      } else if (ts.isParenthesizedExpression(spreadExpr)) {
        const inner = spreadExpr.expression;
        if (ts.isConditionalExpression(inner)) {
          for (const branch of [inner.whenTrue, inner.whenFalse]) {
            if (ts.isObjectLiteralExpression(branch)) {
              const branchFields = collectObjectFields(branch, namedObjects);
              for (const [k, v] of branchFields.entries()) {
                const prev = fields.get(k) ?? [];
                fields.set(k, [...prev, ...v]);
              }
            }
          }
        }
      }
    }
  }

  return fields;
}

function findVariableInitializer(
  sourceFile: ts.SourceFile,
  varName: string,
): ts.Expression | null {
  for (const stmt of sourceFile.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.name.text === varName && decl.initializer) {
        return decl.initializer;
      }
    }
  }
  return null;
}

function findFunctionBody(
  sourceFile: ts.SourceFile,
  fnName: string,
): ts.Block | null {
  for (const stmt of sourceFile.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === fnName && stmt.body) {
      return stmt.body;
    }
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === fnName && decl.initializer) {
          if (
            (ts.isArrowFunction(decl.initializer) ||
              ts.isFunctionExpression(decl.initializer)) &&
            ts.isBlock(decl.initializer.body)
          ) {
            return decl.initializer.body;
          }
        }
      }
    }
  }
  return null;
}

function extractThemeIdCondition(cond: ts.Expression): string | null {
  if (!ts.isBinaryExpression(cond)) return null;
  if (
    cond.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken &&
    cond.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsToken
  ) {
    return null;
  }
  if (ts.isIdentifier(cond.left) && cond.left.text === "theme" && ts.isStringLiteral(cond.right)) {
    return cond.right.text;
  }
  if (ts.isIdentifier(cond.right) && cond.right.text === "theme" && ts.isStringLiteral(cond.left)) {
    return cond.left.text;
  }
  return null;
}

function findReturnExpression(stmt: ts.Statement): ts.Expression | null {
  if (ts.isReturnStatement(stmt) && stmt.expression) {
    return stmt.expression;
  }
  if (ts.isBlock(stmt)) {
    for (const inner of stmt.statements) {
      if (ts.isReturnStatement(inner) && inner.expression) {
        return inner.expression;
      }
    }
  }
  return null;
}

export function extractThemeChoicesFromSettings(
  settingsPath: string = SETTINGS_CONTEXT_PATH,
): ThemeChoiceInfo[] {
  if (!fs.existsSync(settingsPath)) return [];
  const raw = fs.readFileSync(settingsPath, "utf8");
  const sourceFile = ts.createSourceFile(
    settingsPath,
    raw,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const init = findVariableInitializer(sourceFile, "THEME_CHOICES");
  if (!init || !ts.isArrayLiteralExpression(init)) return [];

  const choices: ThemeChoiceInfo[] = [];
  for (const el of init.elements) {
    if (!ts.isObjectLiteralExpression(el)) continue;
    const entry: Partial<ThemeChoiceInfo> = {};
    for (const prop of el.properties) {
      if (!ts.isPropertyAssignment(prop)) continue;
      const key = getPropertyNameText(prop.name);
      const lits = collectStringLiteralsFromExpr(prop.initializer);
      if (!key || !lits.length) continue;
      if (key === "id") entry.id = lits[0];
      else if (key === "label") entry.label = lits[0];
      else if (key === "hint") entry.hint = lits[0];
      else if (key === "icon") entry.icon = lits[0];
    }
    if (entry.id !== undefined || entry.label !== undefined) {
      choices.push({
        id: entry.id ?? "",
        label: entry.label ?? "",
        hint: entry.hint,
        icon: entry.icon,
      });
    }
  }
  return choices;
}

function validateThemes(): AuditIssue[] {
  const issues: AuditIssue[] = [];
  const relFile = "frontend/src/SettingsContext.tsx";

  if (!fs.existsSync(SETTINGS_CONTEXT_PATH)) {
    issues.push({
      scope: "static",
      severity: "error",
      code: "SETTINGS_CONTEXT_MISSING",
      message: "src/SettingsContext.tsx was not found.",
      file: relFile,
    });
    return issues;
  }

  const raw = fs.readFileSync(SETTINGS_CONTEXT_PATH, "utf8");
  const sourceFile = ts.createSourceFile(
    SETTINGS_CONTEXT_PATH,
    raw,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );

  const choices = extractThemeChoicesFromSettings(SETTINGS_CONTEXT_PATH);
  if (choices.length === 0) {
    issues.push({
      scope: "static",
      severity: "error",
      code: "THEME_CHOICES_EMPTY",
      message: "THEME_CHOICES could not be found or is empty in SettingsContext.tsx.",
      file: relFile,
    });
    return issues;
  }

  const seenIds = new Set<string>();
  for (const choice of choices) {
    if (!choice.id.trim() || !choice.label.trim()) {
      issues.push({
        scope: "static",
        severity: "error",
        code: "THEME_CHOICE_INVALID",
        message: `Invalid THEME_CHOICES entry: id="${choice.id}", label="${choice.label}".`,
        file: relFile,
      });
      continue;
    }
    if (seenIds.has(choice.id)) {
      issues.push({
        scope: "static",
        severity: "error",
        code: "THEME_DUPLICATE_ID",
        message: `Duplicate theme id "${choice.id}" in THEME_CHOICES.`,
        file: relFile,
      });
    }
    seenIds.add(choice.id);
  }

  // Collect top-level object constants (ACCENT_*, etc.) and aliases (ACCENT_LIGHT = ACCENT_PARCHMENT)
  const namedObjects = new Map<string, Map<string, string[]>>();
  for (const stmt of sourceFile.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
      const name = decl.name.text;
      if (ts.isObjectLiteralExpression(decl.initializer)) {
        namedObjects.set(name, collectObjectFields(decl.initializer, namedObjects));
      } else if (ts.isIdentifier(decl.initializer)) {
        const aliased = namedObjects.get(decl.initializer.text);
        if (aliased) {
          namedObjects.set(name, new Map(aliased));
        }
      }
    }
  }

  // Collect SLATE_PALETTES variants so getSlateColors can be validated per variant
  const slatePalettes = new Map<string, Map<string, string[]>>();
  const slatePalettesInit = findVariableInitializer(sourceFile, "SLATE_PALETTES");
  if (slatePalettesInit && ts.isObjectLiteralExpression(slatePalettesInit)) {
    for (const prop of slatePalettesInit.properties) {
      if (!ts.isPropertyAssignment(prop)) continue;
      const variantName = getPropertyNameText(prop.name);
      if (variantName && ts.isObjectLiteralExpression(prop.initializer)) {
        slatePalettes.set(
          variantName,
          collectObjectFields(prop.initializer, namedObjects),
        );
      }
    }
  }

  const getSlateBody = findFunctionBody(sourceFile, "getSlateColors");
  const slateReturnObj = getSlateBody
    ? getSlateBody.statements
        .map((s) => findReturnExpression(s))
        .find((e): e is ts.ObjectLiteralExpression => !!e && ts.isObjectLiteralExpression(e)) ??
      null
    : null;

  const getColorsBody = findFunctionBody(sourceFile, "getColors");
  if (!getColorsBody) {
    issues.push({
      scope: "static",
      severity: "error",
      code: "THEME_GET_COLORS_MISSING",
      message: "getColors function not found in SettingsContext.tsx.",
      file: relFile,
    });
    return issues;
  }

  const themeBranches = new Map<string, ts.Expression>();
  let fallbackReturn: ts.Expression | null = null;

  for (const stmt of getColorsBody.statements) {
    if (ts.isIfStatement(stmt)) {
      const themeId = extractThemeIdCondition(stmt.expression);
      const retExpr = findReturnExpression(stmt.thenStatement);
      if (themeId && retExpr) {
        themeBranches.set(themeId, retExpr);
      }
    } else if (ts.isReturnStatement(stmt) && stmt.expression) {
      fallbackReturn = stmt.expression;
    }
  }

  const validateFieldMap = (themeLabel: string, fieldMap: Map<string, string[]>) => {
    const missing = REQUIRED_THEME_COLOR_FIELDS.filter((field) => !fieldMap.has(field));
    if (missing.length > 0) {
      issues.push({
        scope: "static",
        severity: "error",
        code: "THEME_COLOR_FIELD_MISSING",
        message: `Theme "${themeLabel}" is missing required color field(s): ${missing.join(", ")}.`,
        file: relFile,
      });
    }

    for (const [field, values] of fieldMap.entries()) {
      for (const val of values) {
        if (!HEX_COLOR_RE.test(val)) {
          issues.push({
            scope: "static",
            severity: "error",
            code: "THEME_COLOR_INVALID_HEX",
            message: `Theme "${themeLabel}" field "${field}" has invalid hex color "${val}".`,
            file: relFile,
          });
        }
      }
    }
  };

  for (const choice of choices) {
    if (!choice.id.trim()) continue;
    const branchExpr = themeBranches.get(choice.id) ?? (choice.id === "light" ? fallbackReturn : null);

    if (!branchExpr) {
      issues.push({
        scope: "static",
        severity: "error",
        code: "THEME_COLORS_MISSING_BRANCH",
        message: `Theme "${choice.id}" (${choice.label}) is listed in THEME_CHOICES but has no branch in getColors().`,
        file: relFile,
      });
      continue;
    }

    if (ts.isObjectLiteralExpression(branchExpr)) {
      const fields = collectObjectFields(branchExpr, namedObjects);
      validateFieldMap(choice.id, fields);
      continue;
    }

    if (
      ts.isCallExpression(branchExpr) &&
      ts.isIdentifier(branchExpr.expression) &&
      branchExpr.expression.text === "getSlateColors"
    ) {
      if (!slateReturnObj || slatePalettes.size === 0) {
        issues.push({
          scope: "static",
          severity: "error",
          code: "THEME_SLATE_PALETTES_MISSING",
          message: `Theme "${choice.id}" delegates to getSlateColors(), but SLATE_PALETTES or getSlateColors return object could not be resolved.`,
          file: relFile,
        });
        continue;
      }

      for (const [variant, paletteFields] of slatePalettes.entries()) {
        const scopedObjects = new Map(namedObjects);
        scopedObjects.set("base", paletteFields);
        const fields = collectObjectFields(slateReturnObj, scopedObjects);
        validateFieldMap(`${choice.id}:${variant}`, fields);
      }
      continue;
    }

    issues.push({
      scope: "static",
      severity: "error",
      code: "THEME_COLORS_UNRESOLVABLE",
      message: `Could not statically resolve returned color object for theme "${choice.id}".`,
      file: relFile,
    });
  }

  return issues;
}

function validateReleaseHighlights(): AuditIssue[] {
  const issues: AuditIssue[] = [];
  const relFile = "frontend/src/data/release-highlights.json";

  if (!fs.existsSync(RELEASE_HIGHLIGHTS_PATH)) {
    issues.push({
      scope: "static",
      severity: "error",
      code: "RELEASE_HIGHLIGHTS_MISSING",
      message: "release-highlights.json was not found.",
      file: relFile,
    });
    return issues;
  }

  let parsed: unknown;
  try {
    const raw = fs.readFileSync(RELEASE_HIGHLIGHTS_PATH, "utf8");
    parsed = JSON.parse(raw);
  } catch (err) {
    issues.push({
      scope: "static",
      severity: "error",
      code: "RELEASE_HIGHLIGHTS_INVALID_JSON",
      message: "release-highlights.json is not valid JSON.",
      details: err instanceof Error ? err.message : String(err),
      file: relFile,
    });
    return issues;
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    issues.push({
      scope: "static",
      severity: "error",
      code: "RELEASE_HIGHLIGHTS_NOT_OBJECT",
      message: "release-highlights.json root value must be a JSON object.",
      file: relFile,
    });
    return issues;
  }

  const entries = Object.entries(parsed as Record<string, unknown>);
  if (entries.length === 0) {
    issues.push({
      scope: "static",
      severity: "warn",
      code: "RELEASE_HIGHLIGHTS_EMPTY",
      message: "release-highlights.json contains no release version entries.",
      file: relFile,
    });
    return issues;
  }

  for (const [versionKey, items] of entries) {
    if (!/^\d+$/.test(versionKey)) {
      issues.push({
        scope: "static",
        severity: "warn",
        code: "RELEASE_HIGHLIGHTS_INVALID_KEY",
        message: `release-highlights.json key "${versionKey}" is not a numeric versionCode string.`,
        file: relFile,
      });
    }

    if (
      !Array.isArray(items) ||
      items.length === 0 ||
      items.some((item) => typeof item !== "string" || item.trim().length === 0)
    ) {
      issues.push({
        scope: "static",
        severity: "error",
        code: "RELEASE_HIGHLIGHTS_INVALID_ENTRY",
        message: `release-highlights.json entry "${versionKey}" must be a non-empty array of non-empty strings.`,
        file: relFile,
      });
    }
  }

  return issues;
}

export async function auditStatic(): Promise<AuditIssue[]> {
  const issues: AuditIssue[] = [];

  const parserResult = await runYarnOreParsers(FRONTEND_DIR);
  if (parserResult.spawnError || parserResult.code !== 0) {
    const combinedOutput = [parserResult.stdout, parserResult.stderr]
      .filter((s) => s.trim().length > 0)
      .join("\n")
      .trim();
    const tail = combinedOutput
      .split(/\r?\n/)
      .slice(-25)
      .join("\n");

    issues.push({
      scope: "static",
      severity: "error",
      code: "PARSER_TEST_FAIL",
      message: parserResult.spawnError
        ? `Failed to run yarn test:ore-parsers: ${parserResult.spawnError}`
        : `yarn test:ore-parsers exited with code ${parserResult.code}`,
      details: tail || undefined,
      file: "frontend/scripts/test-ore-parsers.ts",
      hint: "Run `yarn test:ore-parsers` in frontend/ to inspect failing assertions.",
    });
  }

  issues.push(...validateThemes());
  issues.push(...validateReleaseHighlights());

  return issues;
}
