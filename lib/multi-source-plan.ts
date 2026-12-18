import type { ParsedMaterial } from "./chunk-parser";
import type { Material } from "@/types/material";
import { identityChanged, priceJumps, sourceLinkKey } from "./import-guard";
import { cleanDisplayName, hygieneMatchKey } from "./name-hygiene";
import { normalizeSourceLinks, type SourceLinkEntry, type SourceLinkValue } from "./source-links";

export interface SourcePriceRef {
  source: string;
  sourceProductId: string;
  price: number;
  updatedAt: string;
}

export interface PlannedUpdate {
  materialId: string;
  currentPrice: number;
  nextPrice: number;
  sources: SourcePriceRef[];
  averaged: boolean;
}

export interface PlannedSkip {
  source: string;
  sourceProductId: string;
  materialId: string | null;
  reason: "invalid_price" | "stale" | "same_price";
}

export interface PlannedHold {
  source: string;
  sourceProductId: string;
  materialId: string;
  reason: "identity" | "price";
  incomingName: string;
  incomingPrice: number | null;
  currentPrice: number;
}

export interface PlannedCreate {
  source: string;
  sourceProductId: string;
  name: string;
  price: number | null;
  unit: string | null;
  sectionContext: string | null;
}

export interface StoreSlice {
  source: string;
  updates: PlannedUpdate[];
  skips: PlannedSkip[];
  holds: PlannedHold[];
  unmatchedCreates: PlannedCreate[];
}

export interface MultiSourcePlan {
  stores: StoreSlice[];
  updates: PlannedUpdate[];
  skips: PlannedSkip[];
  holds: PlannedHold[];
  unmatchedCreates: PlannedCreate[];
  nextLinks: Record<string, SourceLinkEntry>;
}

type PlanItem = ParsedMaterial & { scrapedAt?: string | null };

type ResolvedRow = {
  cleanName: string;
  source: string;
  sourceProductId: string;
  linkKey: string | null;
  material: Material | null;
  price: number | null;
  unit: string | null;
  sectionContext: string | null;
  scrapedAt: string | null | undefined;
};

type WorkingSource = {
  source: string;
  sourceProductId: string;
  price: number;
  updatedAt: string;
  linkKey: string | null;
  incomingName: string;
};

const DAY_MS = 86400000;

function isNumericId(value: string): boolean {
  return value !== "" && Number.isFinite(Number(value));
}

function compareMaterialId(a: string, b: string): number {
  if (isNumericId(a) && isNumericId(b)) return Number(a) - Number(b);
  return a.localeCompare(b, undefined, { numeric: true });
}

function compareSourcePair(
  a: { source: string; sourceProductId: string },
  b: { source: string; sourceProductId: string }
): number {
  const bySource = a.source.localeCompare(b.source, undefined, { numeric: true });
  if (bySource !== 0) return bySource;
  return a.sourceProductId.localeCompare(b.sourceProductId, undefined, { numeric: true });
}

function timestamp(value: string): number {
  const time = Date.parse(value);
  return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time;
}

function pickLatest(matches: Material[]): Material | null {
  if (matches.length === 0) return null;
  return [...matches].sort((a, b) => {
    const byDate = timestamp(b.updated_at) - timestamp(a.updated_at);
    if (byDate !== 0) return byDate;
    return compareMaterialId(b.id, a.id);
  })[0];
}

function itemLinkKey(
  source: string | null | undefined,
  sourceProductId: string | null | undefined
): string | null {
  if (!source || !sourceProductId) return null;
  return sourceLinkKey(source, sourceProductId);
}

function splitSourceLinkKey(key: string): { source: string; sourceProductId: string } | null {
  const index = key.indexOf(":");
  if (index <= 0 || index >= key.length - 1) return null;
  return { source: key.slice(0, index), sourceProductId: key.slice(index + 1) };
}

function isFreshTimestamp(value: string, nowMs: number, freshMs: number): boolean {
  const time = Date.parse(value);
  if (Number.isNaN(time)) return false;
  return nowMs - time <= freshMs;
}

function usablePrice(price: number | null): price is number {
  return typeof price === "number" && Number.isFinite(price) && price > 0;
}

function observationStamp(
  scrapedAt: string | null | undefined,
  now: Date,
  nowMs: number,
  freshMs: number
): { fresh: true; updatedAt: string } | { fresh: false } {
  const stamp = scrapedAt?.trim() ?? "";
  if (!stamp) return { fresh: true, updatedAt: now.toISOString() };
  if (!isFreshTimestamp(stamp, nowMs, freshMs)) return { fresh: false };
  return { fresh: true, updatedAt: stamp };
}

function cloneEntry(entry: SourceLinkEntry): SourceLinkEntry {
  const copy: SourceLinkEntry = { materialId: entry.materialId };
  if (entry.price !== undefined) copy.price = entry.price;
  if (entry.updatedAt !== undefined) copy.updatedAt = entry.updatedAt;
  return copy;
}

function assignMaterialId(
  links: Record<string, SourceLinkEntry>,
  key: string,
  materialId: string
): void {
  const prev = links[key];
  if (!prev) {
    links[key] = { materialId };
    return;
  }
  if (prev.materialId === materialId) return;
  links[key] = cloneEntry({ ...prev, materialId });
}

function rememberLink(
  links: Record<string, SourceLinkEntry>,
  source: WorkingSource,
  materialId: string
): void {
  if (!source.linkKey) return;
  links[source.linkKey] = {
    materialId,
    price: source.price,
    updatedAt: source.updatedAt,
  };
}

function median(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? 0;
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

function toRef(source: WorkingSource): SourcePriceRef {
  return {
    source: source.source,
    sourceProductId: source.sourceProductId,
    price: source.price,
    updatedAt: source.updatedAt,
  };
}

function resolveMaterial(
  item: PlanItem,
  existing: Record<string, SourceLinkEntry>,
  byId: Map<string, Material>,
  byName: Map<string, Material[]>
): Material | null {
  const key = itemLinkKey(item.source, item.sourceProductId);
  if (key) {
    const linkedId = existing[key]?.materialId;
    if (linkedId) {
      const linked = byId.get(linkedId);
      if (linked) return linked;
    }
  }
  return pickLatest(byName.get(hygieneMatchKey(item.name)) ?? []);
}

function applyGroup(
  material: Material,
  sources: WorkingSource[],
  nextLinks: Record<string, SourceLinkEntry>,
  updates: PlannedUpdate[],
  skips: PlannedSkip[],
  holds: PlannedHold[]
): void {
  const ordered = [...sources].sort(compareSourcePair);
  const reference =
    ordered.length >= 3 ? median(ordered.map((source) => source.price)) : material.price;
  const kept: WorkingSource[] = [];
  for (const source of ordered) {
    if (priceJumps(reference, source.price)) {
      holds.push({
        source: source.source,
        sourceProductId: source.sourceProductId,
        materialId: material.id,
        reason: "price",
        incomingName: source.incomingName,
        incomingPrice: source.price,
        currentPrice: material.price,
      });
      continue;
    }
    kept.push(source);
  }
  if (kept.length === 0) return;
  const averaged = kept.length >= 2;
  const nextPrice = averaged
    ? Math.round((kept.reduce((total, source) => total + source.price, 0) / kept.length) * 100) / 100
    : kept[0].price;
  if (Math.abs(nextPrice - material.price) < 0.01) {
    for (const source of kept) {
      skips.push({
        source: source.source,
        sourceProductId: source.sourceProductId,
        materialId: material.id,
        reason: "same_price",
      });
      rememberLink(nextLinks, source, material.id);
    }
    return;
  }
  updates.push({
    materialId: material.id,
    currentPrice: material.price,
    nextPrice,
    sources: kept.map(toRef),
    averaged,
  });
  for (const source of kept) rememberLink(nextLinks, source, material.id);
}

function collectStores(
  updates: PlannedUpdate[],
  skips: PlannedSkip[],
  holds: PlannedHold[],
  unmatchedCreates: PlannedCreate[]
): StoreSlice[] {
  const names = new Set<string>();
  for (const skip of skips) names.add(skip.source);
  for (const hold of holds) names.add(hold.source);
  for (const created of unmatchedCreates) names.add(created.source);
  for (const update of updates) {
    for (const source of update.sources) names.add(source.source);
  }
  return [...names]
    .sort((left, right) => left.localeCompare(right, undefined, { numeric: true }))
    .map((source) => ({
      source,
      updates: updates.filter((update) => update.sources.some((item) => item.source === source)),
      skips: skips.filter((skip) => skip.source === source),
      holds: holds.filter((hold) => hold.source === source),
      unmatchedCreates: unmatchedCreates.filter((created) => created.source === source),
    }));
}

export function buildMultiSourcePlan(input: {
  items: PlanItem[];
  materials: Material[];
  links: Record<string, SourceLinkValue>;
  freshDays?: number;
  now?: Date;
}): MultiSourcePlan {
  const now = input.now ?? new Date();
  const nowMs = now.getTime();
  const freshMs = (input.freshDays ?? 45) * DAY_MS;
  const existing = normalizeSourceLinks(input.links);
  const byId = new Map<string, Material>();
  const byName = new Map<string, Material[]>();
  for (const material of input.materials) {
    byId.set(material.id, material);
    const key = hygieneMatchKey(material.name);
    const group = byName.get(key);
    if (group) group.push(material);
    else byName.set(key, [material]);
  }

  const nextLinks: Record<string, SourceLinkEntry> = {};
  for (const [key, entry] of Object.entries(existing)) {
    nextLinks[key] = cloneEntry(entry);
  }

  const touched = new Set<string>();
  const keyed = new Map<string, ResolvedRow>();
  const unkeyed: ResolvedRow[] = [];
  for (const item of input.items) {
    const linkKey = itemLinkKey(item.source, item.sourceProductId);
    if (linkKey) touched.add(linkKey);
    const row: ResolvedRow = {
      cleanName: cleanDisplayName(item.name),
      source: item.source ?? "",
      sourceProductId: item.sourceProductId ?? "",
      linkKey,
      material: resolveMaterial(item, existing, byId, byName),
      price: item.price,
      unit: item.unit,
      sectionContext: item.sectionContext,
      scrapedAt: item.scrapedAt,
    };
    if (linkKey) {
      keyed.delete(linkKey);
      keyed.set(linkKey, row);
    } else {
      unkeyed.push(row);
    }
  }

  const updates: PlannedUpdate[] = [];
  const skips: PlannedSkip[] = [];
  const holds: PlannedHold[] = [];
  const unmatchedCreates: PlannedCreate[] = [];
  const contributions = new Map<string, WorkingSource[]>();

  for (const row of [...unkeyed, ...keyed.values()]) {
    if (!row.material) {
      unmatchedCreates.push({
        source: row.source,
        sourceProductId: row.sourceProductId,
        name: row.cleanName,
        price: row.price,
        unit: row.unit,
        sectionContext: row.sectionContext,
      });
      continue;
    }
    if (identityChanged(row.material.name, row.cleanName)) {
      holds.push({
        source: row.source,
        sourceProductId: row.sourceProductId,
        materialId: row.material.id,
        reason: "identity",
        incomingName: row.cleanName,
        incomingPrice: typeof row.price === "number" ? row.price : null,
        currentPrice: row.material.price,
      });
      continue;
    }
    const stamp = observationStamp(row.scrapedAt, now, nowMs, freshMs);
    if (!stamp.fresh) {
      skips.push({
        source: row.source,
        sourceProductId: row.sourceProductId,
        materialId: row.material.id,
        reason: "stale",
      });
      if (row.linkKey) assignMaterialId(nextLinks, row.linkKey, row.material.id);
      continue;
    }
    if (!usablePrice(row.price)) {
      skips.push({
        source: row.source,
        sourceProductId: row.sourceProductId,
        materialId: row.material.id,
        reason: "invalid_price",
      });
      if (row.linkKey) assignMaterialId(nextLinks, row.linkKey, row.material.id);
      continue;
    }
    const bucket = contributions.get(row.material.id) ?? [];
    bucket.push({
      source: row.source,
      sourceProductId: row.sourceProductId,
      price: row.price,
      updatedAt: stamp.updatedAt,
      linkKey: row.linkKey,
      incomingName: row.cleanName,
    });
    contributions.set(row.material.id, bucket);
  }

  for (const [materialId, bucket] of contributions) {
    for (const [key, entry] of Object.entries(existing)) {
      if (entry.materialId !== materialId || touched.has(key)) continue;
      if (entry.price === undefined || !(entry.price > 0) || !entry.updatedAt) continue;
      if (!isFreshTimestamp(entry.updatedAt, nowMs, freshMs)) continue;
      const parts = splitSourceLinkKey(key);
      if (!parts) continue;
      bucket.push({
        source: parts.source,
        sourceProductId: parts.sourceProductId,
        price: entry.price,
        updatedAt: entry.updatedAt,
        linkKey: key,
        incomingName: "",
      });
    }
    const material = byId.get(materialId);
    if (!material) continue;
    applyGroup(material, bucket, nextLinks, updates, skips, holds);
  }

  updates.sort((a, b) => compareMaterialId(a.materialId, b.materialId));
  skips.sort(compareSourcePair);
  holds.sort(compareSourcePair);
  unmatchedCreates.sort(compareSourcePair);

  return {
    stores: collectStores(updates, skips, holds, unmatchedCreates),
    updates,
    skips,
    holds,
    unmatchedCreates,
    nextLinks,
  };
}
