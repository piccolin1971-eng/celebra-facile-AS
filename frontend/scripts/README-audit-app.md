# Audit qualità app (V1)

Comando unico per controlli su **Ore**, **Messa**, **temi/static** e **web** (Playwright).

## Prerequisiti

- Dipendenze frontend: `yarn` nella cartella `frontend`.
- **Web (opzionale):** `yarn web` → app su `http://localhost:8081`.
- **Playwright (opzionale, per scope `web`):** nella cartella `frontend/scripts`:
  ```bash
  npm init -y
  npm install playwright
  npx playwright install chromium
  ```
  Senza Playwright il report segnala `WEB_PLAYWRIGHT_MISSING` (non blocca gli altri scope).

## Uso

```bash
cd frontend
yarn audit:app                    # da oggi, 7 giorni, tutti gli scope
yarn audit:app 2026-12-22 7       # data inizio + numero giorni
yarn audit:app:ore-messa 2026-12-28 3
yarn audit:app:static-web
```

**Windows (PowerShell):** la virgola in `--scope=ore,messa` può essere spezzata dal terminale e l’audit risulta «OK» senza aver controllato nulla. Preferire gli script sopra oppure virgolette: `--scope='ore,messa'`.

```bash
yarn audit:app --scope=static
yarn audit:app --json=scripts/_audit-app-last.json --verbose
yarn audit:app --web=http://127.0.0.1:8081
```

## Report

- In console: **solo problemi** (codice + messaggio), raggruppati per ambito/data/ora.
- Exit code `1` se c’è almeno un errore (non conta `CEI_SKIP` né assenza Playwright).
- Con `--json` salva l’intero `AuditReport` (anche info/skip).

## Moduli

| File | Ruolo |
|------|--------|
| `scripts/audit-app-quality.ts` | CLI orchestratore |
| `scripts/audit-app/checkers-ore.ts` | Ore CEI/bundled, antifone, Compieta, responsorio |
| `scripts/audit-app/checkers-messa.ts` | Segmenti Celebra / impaginazione |
| `scripts/audit-app/checkers-static.ts` | `test:ore-parsers`, temi, release highlights |
| `scripts/audit-app/checkers-web.ts` | Smoke route + temi in pagina |

## Agenti Cursor

Alla richiesta di «audit» l’agente deve chiedere se usare **altre IA** in parallelo; regola in `.cursor/rules/audit-app-quality.mdc`.