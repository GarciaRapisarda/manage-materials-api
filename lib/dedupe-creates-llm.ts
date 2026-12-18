import type { ParsedMaterial } from "./chunk-parser";
import type { Material } from "@/types/material";
import { canonicalDuplicateKey } from "./duplicate-review";
import { sourceLinkKey } from "./import-guard";
import { enrichFromMappedContext } from "./import-categorization";
import {
  buildMultiSourcePlan,
  type MultiSourcePlan,
  type PlannedCreate,
} from "./multi-source-plan";
import { cleanDisplayName, hygieneMatchKey } from "./name-hygiene";
import {
  mergeSourceLinks,
  normalizeSourceLinks,
  type SourceLinkEntry,
  type SourceLinkValue,
} from "./source-links";

export type DedupeDecision = {
  id: string;
  decision: "match" | "new" | "unsure";
  matchedMaterialId?: string;
  reason: string;
};

export type DedupePromptItem = {
  id: string;
  name: string;
  candidates: { id: string; name: string }[];
};

export type CategorizedCreate = PlannedCreate & {
  categoryId: string | null;
  unit: string | null;
  categorySource: "local" | "llm" | "none";
};

export type PossibleDuplicateHold = {
  source: string;
  sourceProductId: string;
  name: string;
  reason: "possible_duplicate";
  candidateIds: string[];
  detail: string;
};

export type DedupeCreatesResult = {
  plan: MultiSourcePlan;
  matched: { source: string; sourceProductId: string; materialId: string; reason: string }[];
  creates: CategorizedCreate[];
  holds: PossibleDuplicateHold[];
  nextLinks: Record<string, SourceLinkEntry>;
};

type CreateWork = {
  id: string;
  create: PlannedCreate;
  candidates: Material[];
};

const BATCH_SIZE = 15;
const OPENAI_URL = "https://api.openai.com/v1/chat/completions";
const TRANSIENT_STATUS = new Set([408, 429, 500, 502, 503, 504]);

function pairKey(create: PlannedCreate): string {
  return `${create.source}\0${create.sourceProductId}`;
}

function createItemId(create: PlannedCreate, index: number): string {
  if (create.source && create.sourceProductId) return sourceLinkKey(create.source, create.sourceProductId);
  return `create:${index}`;
}

function uniqueTokens(name: string): { tokens: string[]; measure: string } {
  const parsed = canonicalDuplicateKey(cleanDisplayName(name));
  return {
    tokens: [...new Set(parsed.tokens.filter((token) => token.length >= 2))],
    measure: parsed.measure.trim(),
  };
}

function tokenOverlap(left: string[], right: string[]): { shared: number; diff: number; jaccard: number } {
  const rightSet = new Set(right);
  const leftSet = new Set(left);
  let shared = 0;
  for (const token of leftSet) if (rightSet.has(token)) shared++;
  let onlyLeft = 0;
  for (const token of leftSet) if (!rightSet.has(token)) onlyLeft++;
  let onlyRight = 0;
  for (const token of rightSet) if (!leftSet.has(token)) onlyRight++;
  const diff = onlyLeft + onlyRight;
  const union = shared + diff;
  return { shared, diff, jaccard: union === 0 ? 0 : shared / union };
}

function compareIdDesc(left: string, right: string): number {
  const leftId = Number(left);
  const rightId = Number(right);
  if (Number.isFinite(leftId) && Number.isFinite(rightId)) return rightId - leftId;
  return right.localeCompare(left, undefined, { numeric: true });
}

function copyEntry(entry: SourceLinkEntry): SourceLinkEntry {
  const copy: SourceLinkEntry = { materialId: entry.materialId };
  if (entry.price !== undefined) copy.price = entry.price;
  if (entry.updatedAt !== undefined) copy.updatedAt = entry.updatedAt;
  return copy;
}

function detailText(reason: string): string {
  const text = reason.trim();
  return text || "sin candidatos confiables";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function findCreateCandidates(
  create: PlannedCreate,
  materials: Material[],
  resolveCategoryId?: (categoryName: string) => string
): Material[] {
  const incoming = uniqueTokens(create.name);
  const exactKey = hygieneMatchKey(create.name);
  const section = create.sectionContext?.trim() ?? "";
  const mappedCategory =
    section && resolveCategoryId ? resolveCategoryId(section).trim() : "";
  const ranked: { material: Material; score: number }[] = [];

  for (const material of materials) {
    const materialCategory = material.categoryId?.trim() ?? "";
    if (mappedCategory && materialCategory && mappedCategory !== materialCategory) continue;

    const parsed = uniqueTokens(material.name);
    if (incoming.measure && parsed.measure && incoming.measure !== parsed.measure) continue;

    const overlap = tokenOverlap(incoming.tokens, parsed.tokens);
    const exact = exactKey === hygieneMatchKey(material.name);
    const sameMeasure = incoming.measure !== "" && incoming.measure === parsed.measure;
    const plausible =
      exact ||
      (sameMeasure && overlap.shared >= 1) ||
      (overlap.shared >= 3 && overlap.diff <= 2) ||
      overlap.jaccard >= 0.6;
    if (!plausible) continue;

    const score =
      (exact ? 100 : 0) +
      overlap.jaccard * 10 +
      (sameMeasure ? 3 : 0) +
      overlap.shared * 0.01;
    ranked.push({ material, score });
  }

  ranked.sort((left, right) => {
    if (left.score !== right.score) return right.score - left.score;
    return compareIdDesc(left.material.id, right.material.id);
  });
  return ranked.slice(0, 5).map((entry) => entry.material);
}

function normalizeDecision(value: unknown): DedupeDecision | null {
  if (!isRecord(value) || typeof value.id !== "string" || !value.id) return null;
  const decision =
    value.decision === "match" || value.decision === "new" || value.decision === "unsure"
      ? value.decision
      : "unsure";
  const normalized: DedupeDecision = {
    id: value.id,
    decision,
    reason: typeof value.reason === "string" ? value.reason : "",
  };
  if (typeof value.matchedMaterialId === "string" && value.matchedMaterialId) {
    normalized.matchedMaterialId = value.matchedMaterialId;
  }
  return normalized;
}

function stripFences(raw: string): string {
  let text = raw.trim();
  if (text.startsWith("```")) {
    text = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  }
  return text.trim();
}

function readContent(payload: unknown): string {
  if (!isRecord(payload) || !Array.isArray(payload.choices)) {
    throw new Error("OpenAI no devolvió contenido");
  }
  const first = payload.choices[0];
  if (!isRecord(first) || !isRecord(first.message)) {
    throw new Error("OpenAI no devolvió contenido");
  }
  const content = first.message.content;
  if (typeof content !== "string" || !content.trim()) {
    throw new Error("OpenAI no devolvió contenido");
  }
  return content;
}

function parseDecisionContent(content: string): DedupeDecision[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripFences(content)) as unknown;
  } catch {
    throw new Error("OpenAI devolvió JSON inválido");
  }
  if (!Array.isArray(parsed)) throw new Error("OpenAI devolvió JSON inválido");
  const decisions: DedupeDecision[] = [];
  for (const row of parsed) {
    const decision = normalizeDecision(row);
    if (decision) decisions.push(decision);
  }
  return decisions;
}

function userPrompt(batch: DedupePromptItem[]): string {
  return [
    "Para cada ítem devolvé un JSON array [{ \"id\", \"decision\": \"match\"|\"new\"|\"unsure\", \"matchedMaterialId\", \"reason\" }] con el mismo id.",
    "match solo si uno de los candidatos es el mismo producto (misma medida, mismo modelo; cambia el formato del nombre).",
    "new si es otro producto.",
    "unsure si dudás.",
    "matchedMaterialId es obligatorio solo en match y tiene que ser uno de los candidatos.",
    JSON.stringify(batch),
  ].join("\n");
}

async function requestCompletion(apiKey: string, body: string): Promise<unknown> {
  let response: Response | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      response = await fetch(OPENAI_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body,
      });
    } catch (error) {
      if (attempt === 1) throw error;
      response = null;
      continue;
    }
    if (response.ok) break;
    if (attempt === 0 && TRANSIENT_STATUS.has(response.status)) {
      await response.text();
      response = null;
      continue;
    }
    const detail = (await response.text()).trim().slice(0, 500);
    throw new Error(detail ? `OpenAI respondió ${response.status}: ${detail}` : `OpenAI respondió ${response.status}`);
  }
  if (!response || !response.ok) throw new Error("OpenAI no respondió");
  return (await response.json()) as unknown;
}

async function askOpenAI(batch: DedupePromptItem[], apiKey: string): Promise<DedupeDecision[]> {
  const payload: unknown = await requestCompletion(
    apiKey,
    JSON.stringify({
      model: "gpt-4.1-mini",
      temperature: 0,
      messages: [
        {
          role: "system",
          content:
            "Clasificás si un producto nuevo de una tienda es el mismo material del catálogo. No inventes ids.",
        },
        { role: "user", content: userPrompt(batch) },
      ],
    })
  );
  return parseDecisionContent(readContent(payload));
}

function resolveAsk(
  inputAsk: ((batch: DedupePromptItem[]) => Promise<DedupeDecision[]>) | undefined,
  apiKey: string | undefined
): (batch: DedupePromptItem[]) => Promise<DedupeDecision[]> {
  if (inputAsk) return inputAsk;
  return (batch) => {
    const key = (apiKey ?? process.env.OPENAI_API_KEY ?? "").trim();
    if (!key) throw new Error("Falta OPENAI_API_KEY para deduplicar altas con candidatos.");
    return askOpenAI(batch, key);
  };
}

function acceptMatch(work: CreateWork, decision: DedupeDecision | undefined): string | null {
  if (!decision || decision.decision !== "match") return null;
  if (!work.create.source || !work.create.sourceProductId) return null;
  const materialId = decision.matchedMaterialId;
  if (!materialId) return null;
  if (!work.candidates.some((candidate) => candidate.id === materialId)) return null;
  return materialId;
}

async function categorizeCreates(
  creates: PlannedCreate[],
  resolveCategoryId: ((categoryName: string) => string) | undefined,
  categorizeUnmapped:
    | ((items: { name: string; sectionContext?: string | null }[]) => Promise<{ categoryId: string; unit: string }[]>)
    | undefined
): Promise<CategorizedCreate[]> {
  const resolve = resolveCategoryId ?? (() => "");
  const categorized: CategorizedCreate[] = [];
  const pending: number[] = [];
  for (const create of creates) {
    const local = enrichFromMappedContext(create.name, create.sectionContext, create.unit, resolve);
    if (local) {
      categorized.push({
        ...create,
        categoryId: local.categoryId,
        unit: local.unit,
        categorySource: "local",
      });
      continue;
    }
    pending.push(categorized.length);
    categorized.push({
      ...create,
      categoryId: null,
      unit: create.unit,
      categorySource: "none",
    });
  }
  if (pending.length === 0 || !categorizeUnmapped) return categorized;
  const results = await categorizeUnmapped(
    pending.map((index) => ({
      name: categorized[index].name,
      sectionContext: categorized[index].sectionContext,
    }))
  );
  pending.forEach((index, resultIndex) => {
    const result = results[resultIndex];
    if (!result || !result.categoryId.trim()) return;
    const current = categorized[index];
    categorized[index] = {
      ...current,
      categoryId: result.categoryId,
      unit: result.unit.trim() ? result.unit : current.unit,
      categorySource: "llm",
    };
  });
  return categorized;
}

export async function dedupeUnmatchedCreates(input: {
  items: Array<ParsedMaterial & { scrapedAt?: string | null }>;
  materials: Material[];
  links: Record<string, SourceLinkValue>;
  freshDays?: number;
  now?: Date;
  resolveCategoryId?: (categoryName: string) => string;
  categorizeUnmapped?: (
    items: { name: string; sectionContext?: string | null }[]
  ) => Promise<{ categoryId: string; unit: string }[]>;
  ask?: (batch: DedupePromptItem[]) => Promise<DedupeDecision[]>;
  apiKey?: string;
}): Promise<DedupeCreatesResult> {
  const now = input.now ?? new Date();
  const first = buildMultiSourcePlan({
    items: input.items,
    materials: input.materials,
    links: input.links,
    freshDays: input.freshDays,
    now,
  });
  const works: CreateWork[] = first.unmatchedCreates.map((create, index) => ({
    id: createItemId(create, index),
    create,
    candidates: findCreateCandidates(create, input.materials, input.resolveCategoryId),
  }));
  const prompted = works.filter((work) => work.candidates.length > 0);
  const decisions = new Map<string, DedupeDecision>();
  if (prompted.length > 0) {
    const ask = resolveAsk(input.ask, input.apiKey);
    for (let offset = 0; offset < prompted.length; offset += BATCH_SIZE) {
      const batch: DedupePromptItem[] = prompted.slice(offset, offset + BATCH_SIZE).map((work) => ({
        id: work.id,
        name: work.create.name,
        candidates: work.candidates.map((candidate) => ({ id: candidate.id, name: candidate.name })),
      }));
      const rows = await ask(batch);
      for (const row of rows) {
        const decision = normalizeDecision(row);
        if (decision) decisions.set(decision.id, decision);
      }
    }
  }

  const matched: DedupeCreatesResult["matched"] = [];
  const holds: PossibleDuplicateHold[] = [];
  const newKeys = new Set<string>();
  const incomingLinks: Record<string, SourceLinkEntry> = {};
  const stampedAt = now.toISOString();

  for (const work of works) {
    if (work.candidates.length === 0) {
      newKeys.add(pairKey(work.create));
      continue;
    }
    const decision = decisions.get(work.id);
    const materialId = acceptMatch(work, decision);
    if (materialId) {
      matched.push({
        source: work.create.source,
        sourceProductId: work.create.sourceProductId,
        materialId,
        reason: decision?.reason ?? "",
      });
      incomingLinks[sourceLinkKey(work.create.source, work.create.sourceProductId)] = { materialId };
      continue;
    }
    if (decision?.decision === "new") {
      newKeys.add(pairKey(work.create));
      continue;
    }
    holds.push({
      source: work.create.source,
      sourceProductId: work.create.sourceProductId,
      name: work.create.name,
      reason: "possible_duplicate",
      candidateIds: work.candidates.map((candidate) => candidate.id),
      detail: detailText(decision?.reason ?? ""),
    });
  }

  const merged = mergeSourceLinks(normalizeSourceLinks(input.links), incomingLinks);
  const priced = buildMultiSourcePlan({
    items: input.items,
    materials: input.materials,
    links: merged,
    freshDays: input.freshDays,
    now,
  });
  const unmatchedCreates = priced.unmatchedCreates.filter((create) => newKeys.has(pairKey(create)));
  const nextLinks: Record<string, SourceLinkEntry> = {};
  for (const [key, entry] of Object.entries(priced.nextLinks)) {
    nextLinks[key] = copyEntry(entry);
  }
  for (const match of matched) {
    const key = sourceLinkKey(match.source, match.sourceProductId);
    const entry = priced.nextLinks[key];
    if (entry && typeof entry.price === "number" && Number.isFinite(entry.price) && entry.price > 0) {
      nextLinks[key] = { materialId: entry.materialId, price: entry.price, updatedAt: stampedAt };
      continue;
    }
    nextLinks[key] = { materialId: entry?.materialId ?? match.materialId };
  }
  const plan: MultiSourcePlan = {
    ...priced,
    unmatchedCreates,
    nextLinks,
    stores: priced.stores.map((store) => ({
      ...store,
      unmatchedCreates: store.unmatchedCreates.filter((create) => newKeys.has(pairKey(create))),
    })),
  };
  const creates = await categorizeCreates(unmatchedCreates, input.resolveCategoryId, input.categorizeUnmapped);
  return { plan, matched, creates, holds, nextLinks };
}
