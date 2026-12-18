import { NextResponse } from "next/server";
import { mkdirSync, writeFileSync } from "fs";
import { dirname } from "path";
import {
  mergeSourceLinks,
  readSourceLinks,
  sourceLinksPrimaryPath,
  type SourceLinkValue,
} from "@/lib/source-links";

export async function GET() {
  const { links, entries } = readSourceLinks();
  return NextResponse.json({ links, entries });
}

export async function POST(request: Request) {
  const body = (await request.json()) as { links?: Record<string, SourceLinkValue> };
  const { entries } = readSourceLinks();
  const merged = mergeSourceLinks(entries, body.links ?? {});
  const target = sourceLinksPrimaryPath();
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify({ links: merged }, null, 2), "utf-8");
  return NextResponse.json({ count: Object.keys(merged).length });
}
