export type AuditSeverity = "error" | "warn" | "info";

export type AuditScope =
  | "static"
  | "web"
  | "ore"
  | "messa"
  | "calendar"
  | (string & {});

export interface AuditIssue {
  scope: AuditScope;
  severity: AuditSeverity;
  code: string;
  message: string;
  details?: string;
  hint?: string;
  file?: string;
  route?: string;
  date?: string;
  hour?: string;
  screenshotPath?: string;
}

export interface AuditScopeSummary {
  scope: AuditScope;
  ok: boolean;
  errors: number;
  warnings: number;
  infos: number;
  durationMs?: number;
}

export interface AuditReport {
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  ok: boolean;
  summary: {
    total: number;
    errors: number;
    warnings: number;
    infos: number;
    byScope?: Record<string, AuditScopeSummary>;
  };
  issues: AuditIssue[];
}
