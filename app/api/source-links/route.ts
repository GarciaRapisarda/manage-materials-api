import { NextResponse } from "next/server";
import * as fs from "fs";
import * as path from "path";

function primaryPath() {
  return path.join(process.cwd(), "data", "source-links.json");
}

function fallbackPath() {
  return path.join(process.cwd(), "scripts", "output", "source-links.json");
}

function readLinks(target: string): Record<string, string> {
  const saved = JSON.parse(fs.readFileSync(target, "utf-8")) as {
    links?: Record<string, string>;
  };
  return saved.links ?? {};
}

function resolveReadPath(): string | null {
  const primary = primaryPath();
  if (fs.existsSync(primary)) return primary;
  const fallback = fallbackPath();
  if (fs.existsSync(fallback)) return fallback;
  return null;
}

export async function GET() {
  const target = resolveReadPath();
  if (!target) return NextResponse.json({ links: {} });
  return NextResponse.json({ links: readLinks(target) });
}

export async function POST(request: Request) {
  const body = (await request.json()) as { links?: Record<string, string> };
  const target = primaryPath();
  const existing = resolveReadPath();
  const current = existing ? readLinks(existing) : {};
  const links = { ...current, ...(body.links ?? {}) };
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify({ links }, null, 2), "utf-8");
  return NextResponse.json({ count: Object.keys(links).length });
}
