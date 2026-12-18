import { NextResponse } from "next/server";
import * as fs from "fs";
import * as path from "path";

type ImportHistoryEntry = {
  executedAt: string;
  source: string;
  updated: number;
  created: number;
  skipped: number;
  held: number;
  failed: number;
  error?: string;
};

function filePath() {
  return path.join(process.cwd(), "data", "import-history.json");
}

function readHistory(): ImportHistoryEntry[] {
  const target = filePath();
  if (!fs.existsSync(target)) return [];
  const parsed = JSON.parse(fs.readFileSync(target, "utf-8")) as unknown;
  return Array.isArray(parsed) ? (parsed as ImportHistoryEntry[]) : [];
}

function asCount(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.trunc(n);
}

export async function GET() {
  return NextResponse.json(readHistory());
}

export async function POST(request: Request) {
  const body = (await request.json()) as Partial<ImportHistoryEntry>;
  const error = typeof body.error === "string" && body.error.trim() ? body.error : undefined;
  const entry: ImportHistoryEntry = {
    executedAt:
      typeof body.executedAt === "string" && body.executedAt.trim()
        ? body.executedAt
        : new Date().toISOString(),
    source: typeof body.source === "string" ? body.source : "",
    updated: asCount(body.updated),
    created: asCount(body.created),
    skipped: asCount(body.skipped),
    held: asCount(body.held),
    failed: asCount(body.failed),
    ...(error ? { error } : {}),
  };
  const history = [...readHistory(), entry];
  const target = filePath();
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(history, null, 2), "utf-8");
  return NextResponse.json(entry);
}
