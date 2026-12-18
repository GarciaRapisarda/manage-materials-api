import { existsSync, readFileSync } from "fs";
import { join } from "path";

export type SourceLinkEntry = {
  materialId: string;
  price?: number;
  updatedAt?: string;
};

export type SourceLinkValue = string | SourceLinkEntry;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function positivePrice(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || !(value > 0)) return null;
  return value;
}

function normalizeValue(value: unknown): SourceLinkEntry | null {
  if (typeof value === "string") {
    const materialId = nonEmptyString(value);
    return materialId ? { materialId } : null;
  }
  if (!isRecord(value)) return null;
  const materialId = nonEmptyString(value.materialId);
  if (!materialId) return null;
  const entry: SourceLinkEntry = { materialId };
  const price = positivePrice(value.price);
  const updatedAt = nonEmptyString(value.updatedAt);
  if (price !== null) entry.price = price;
  if (updatedAt !== null) entry.updatedAt = updatedAt;
  return entry;
}

function copyEntry(entry: SourceLinkEntry): SourceLinkEntry {
  const copy: SourceLinkEntry = { materialId: entry.materialId };
  if (entry.price !== undefined) copy.price = entry.price;
  if (entry.updatedAt !== undefined) copy.updatedAt = entry.updatedAt;
  return copy;
}

function asLinkMap(raw: unknown): Record<string, unknown> {
  if (!isRecord(raw)) return {};
  if (isRecord(raw.links) && !("materialId" in raw)) return raw.links;
  return raw;
}

export function sourceLinksPrimaryPath(): string {
  return join(process.cwd(), "data", "source-links.json");
}

export function sourceLinksFallbackPath(): string {
  return join(process.cwd(), "scripts", "output", "source-links.json");
}

export function normalizeSourceLinks(raw: unknown): Record<string, SourceLinkEntry> {
  const entries: Record<string, SourceLinkEntry> = {};
  for (const [key, value] of Object.entries(asLinkMap(raw))) {
    const entry = normalizeValue(value);
    if (entry) entries[key] = entry;
  }
  return entries;
}

export function toFlatLinks(entries: Record<string, SourceLinkEntry>): Record<string, string> {
  const links: Record<string, string> = {};
  for (const [key, entry] of Object.entries(entries)) {
    links[key] = entry.materialId;
  }
  return links;
}

export function mergeSourceLinks(
  current: Record<string, SourceLinkEntry>,
  incoming: Record<string, SourceLinkValue>
): Record<string, SourceLinkEntry> {
  const next: Record<string, SourceLinkEntry> = {};
  for (const [key, entry] of Object.entries(current)) {
    next[key] = copyEntry(entry);
  }
  for (const [key, value] of Object.entries(incoming)) {
    if (typeof value === "string") {
      const materialId = nonEmptyString(value);
      if (!materialId) continue;
      const prev = next[key];
      next[key] = prev ? { ...copyEntry(prev), materialId } : { materialId };
      continue;
    }
    const normalized = normalizeValue(value);
    if (!normalized) continue;
    const prev = next[key];
    const merged: SourceLinkEntry = { materialId: normalized.materialId };
    const price = normalized.price ?? prev?.price;
    const updatedAt = normalized.updatedAt ?? prev?.updatedAt;
    if (price !== undefined) merged.price = price;
    if (updatedAt !== undefined) merged.updatedAt = updatedAt;
    next[key] = merged;
  }
  return next;
}

export function readSourceLinks(): {
  entries: Record<string, SourceLinkEntry>;
  links: Record<string, string>;
  path: string | null;
} {
  const primary = sourceLinksPrimaryPath();
  const target = existsSync(primary) ? primary : sourceLinksFallbackPath();
  if (!existsSync(target)) return { entries: {}, links: {}, path: null };
  const entries = normalizeSourceLinks(JSON.parse(readFileSync(target, "utf-8")) as unknown);
  return { entries, links: toFlatLinks(entries), path: target };
}
