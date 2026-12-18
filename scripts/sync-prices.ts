import { spawn } from "child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname, isAbsolute, join, resolve } from "path";
import { createInterface } from "readline";
import { alumetalToParsed, type AlumetalMaterial } from "../lib/alumetal-importer";
import {
  dedupeUnmatchedCreates,
  type CategorizedCreate,
  type DedupeCreatesResult,
} from "../lib/dedupe-creates-llm";
import { sourceLinkKey } from "../lib/import-guard";
import { buildMultiSourcePlan, type MultiSourcePlan, type StoreSlice } from "../lib/multi-source-plan";
import {
  mergeSourceLinks,
  readSourceLinks,
  sourceLinksPrimaryPath,
  type SourceLinkEntry,
} from "../lib/source-links";
import { isValidUnit } from "../lib/units";
import type { Category } from "../types/category";

type MaterialsModule = typeof import("../services/materials");

type StoreName = (typeof SOURCE_ORDER)[number];

type CliOptions = {
  scrape: boolean;
  source: StoreName | null;
  withCreates: boolean;
  freshDays: number;
  apply: boolean;
};

type SourceUpdate = {
  source: string;
  updatedAt: string;
  productCount: number;
  materialsFile: string;
};

type ScrapedRow = ReturnType<typeof alumetalToParsed>[number] & {
  scrapedAt?: string | null;
};

type HistoryEntry = {
  executedAt: string;
  source: string;
  updated: number;
  created: number;
  skipped: number;
  held: number;
  failed: number;
  error?: string;
};

type AnomalyItem = {
  source: string;
  sourceProductId: string;
  materialId: string | null;
  reason: "price" | "identity" | "possible_duplicate";
  currentName: string;
  incomingName: string;
  currentPrice: number;
  incomingPrice: number | null;
};

type BlockStats = {
  updates: number;
  averaged: number;
  skips: number;
  holds: number;
  unmatched: number;
  matches: number;
  creates: number;
};

const SOURCE_ORDER = [
  "alumetal",
  "todoproyectable",
  "edify",
  "moreno",
  "merlino",
  "ropelato",
] as const;

const SCRAPE_SCRIPTS: Record<StoreName, string> = {
  alumetal: "scrape-alumetal.ts",
  todoproyectable: "scrape-todoproyectable.ts",
  edify: "scrape-edify.ts",
  moreno: "scrape-materiales-moreno.ts",
  merlino: "scrape-merlino.ts",
  ropelato: "scrape-ropelato.ts",
};

const CATEGORY_BATCH = 15;
const OPENAI_URL = "https://api.openai.com/v1/chat/completions";
const APPLY_PROMPT = "¿Aplicar estos cambios en Edify? [s/N] ";

const USAGE = [
  "Uso: npm run sync:prices [-- opciones]",
  "",
  "Arma el plan de actualización de precios desde los JSON de las tiendas.",
  "Sin --apply no escribe: no hay PATCH ni POST, ni enlaces, ni anomalías, ni historial.",
  "",
  "  --help, -h              Muestra esta ayuda.",
  "  --scrape                Corre el scrape antes del plan.",
  "                          Sin --source: scripts/scrape-all.ts, sin --refresh-categories.",
  "                          Con --source: solo esa tienda, con argumento all.",
  "  --source=<tienda>       alumetal, todoproyectable, edify, moreno, merlino o ropelato.",
  "                          También acepta --source <tienda>.",
  "  --with-creates          Deduplica altas sin enlace y permite crearlas con --apply.",
  "  --fresh-days=<N>        Días de frescura. Entero >= 1. Default: 45.",
  "                          También acepta --fresh-days <N>.",
  "  --apply                 Pide confirmación [s/N] y escribe en Edify.",
  "",
  "Ejemplos:",
  "  npm run sync:prices",
  "  npm run sync:prices -- --scrape --apply",
  "  npm run sync:prices -- --source=<tienda> --with-creates",
].join("\n");

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStoreName(value: string): value is StoreName {
  return (SOURCE_ORDER as readonly string[]).includes(value);
}

function parseFreshDays(value: string | undefined): number | null {
  if (!value || !/^[1-9]\d*$/.test(value)) return null;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return null;
  return parsed;
}

function parseArgs(argv: string[]): CliOptions | string {
  let scrape = false;
  let source: StoreName | null = null;
  let withCreates = false;
  let freshDays = 45;
  let apply = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    if (arg === "--scrape") {
      scrape = true;
      continue;
    }
    if (arg === "--with-creates") {
      withCreates = true;
      continue;
    }
    if (arg === "--apply") {
      apply = true;
      continue;
    }
    if (arg === "--source" || arg.startsWith("--source=")) {
      const inline = arg.startsWith("--source=");
      const value = inline ? arg.slice("--source=".length) : argv[index + 1];
      if (!inline) index += 1;
      if (!value || value.startsWith("-") || !isStoreName(value)) {
        return value ? `Tienda desconocida: ${value}` : "Falta el valor de --source.";
      }
      source = value;
      continue;
    }
    if (arg === "--fresh-days" || arg.startsWith("--fresh-days=")) {
      const inline = arg.startsWith("--fresh-days=");
      const value = inline ? arg.slice("--fresh-days=".length) : argv[index + 1];
      if (!inline) index += 1;
      const parsed = parseFreshDays(value);
      if (parsed === null) {
        return "Valor inválido de --fresh-days. Tiene que ser un entero >= 1.";
      }
      freshDays = parsed;
      continue;
    }
    return `Flag desconocido: ${arg}`;
  }

  return { scrape, source, withCreates, freshDays, apply };
}

function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((done) => {
    rl.question(question, (answer) => {
      rl.close();
      done(answer);
    });
  });
}

function runTsx(scriptName: string, args: string[]): Promise<number> {
  const tsxCli = join(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs");
  const scriptPath = join(process.cwd(), "scripts", scriptName);
  return new Promise((done) => {
    const child = spawn(process.execPath, [tsxCli, scriptPath, ...args], {
      stdio: "inherit",
      cwd: process.cwd(),
      env: process.env,
    });
    child.on("error", (error) => {
      console.error(error);
      done(1);
    });
    child.on("close", (code) => {
      done(code ?? 1);
    });
  });
}

function readJson(filePath: string): unknown {
  try {
    return JSON.parse(readFileSync(filePath, "utf-8")) as unknown;
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`${filePath}: ${message}`);
    process.exit(1);
  }
}

function asSourceUpdate(value: unknown): SourceUpdate | null {
  if (!isRecord(value)) return null;
  if (typeof value.materialsFile !== "string" || !value.materialsFile.trim()) return null;
  return {
    source: typeof value.source === "string" ? value.source : "",
    updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : "",
    productCount: typeof value.productCount === "number" ? value.productCount : 0,
    materialsFile: value.materialsFile,
  };
}

function outputDir(): string {
  return join(process.cwd(), "scripts", "output");
}

function selectedUpdates(source: StoreName | null): { source: string; update: SourceUpdate }[] {
  const dir = outputDir();
  if (source) {
    const singlePath = join(dir, `${source}-last-update.json`);
    if (existsSync(singlePath)) {
      const update = asSourceUpdate(readJson(singlePath));
      if (!update) {
        console.error(singlePath);
        process.exit(1);
      }
      return [{ source, update }];
    }
    const combinedPath = join(dir, "last-update.json");
    if (!existsSync(combinedPath)) {
      console.error(singlePath);
      process.exit(1);
    }
    const combined = readJson(combinedPath);
    const sources = isRecord(combined) && isRecord(combined.sources) ? combined.sources : null;
    const update = sources ? asSourceUpdate(sources[source]) : null;
    if (!update) {
      console.error(combinedPath);
      process.exit(1);
    }
    return [{ source, update }];
  }

  const combinedPath = join(dir, "last-update.json");
  if (!existsSync(combinedPath)) {
    console.error(combinedPath);
    process.exit(1);
  }
  const combined = readJson(combinedPath);
  const sources = isRecord(combined) && isRecord(combined.sources) ? combined.sources : {};
  const selected: { source: string; update: SourceUpdate }[] = [];
  for (const name of SOURCE_ORDER) {
    if (!(name in sources)) continue;
    const update = asSourceUpdate(sources[name]);
    if (!update) {
      console.error(combinedPath);
      process.exit(1);
    }
    selected.push({ source: name, update });
  }
  return selected;
}

function resolveMaterialsFile(materialsFile: string): string {
  if (isAbsolute(materialsFile)) return materialsFile;
  return join(outputDir(), materialsFile);
}

function loadMaterialRows(filePath: string): AlumetalMaterial[] {
  if (!existsSync(filePath)) {
    console.error(filePath);
    process.exit(1);
  }
  const parsed = readJson(filePath);
  if (Array.isArray(parsed)) return parsed as AlumetalMaterial[];
  if (isRecord(parsed) && Array.isArray(parsed.data)) return parsed.data as AlumetalMaterial[];
  return [];
}

function toScraped(rows: AlumetalMaterial[], source: string): ScrapedRow[] {
  return alumetalToParsed(rows, source).map((item, index) => {
    const stamp = rows[index]?.scrapedAt;
    return {
      ...item,
      scrapedAt: typeof stamp === "string" ? stamp : null,
    };
  });
}

function loadItems(source: StoreName | null): ScrapedRow[] {
  const items: ScrapedRow[] = [];
  for (const selected of selectedUpdates(source)) {
    const filePath = resolveMaterialsFile(selected.update.materialsFile);
    const rows = loadMaterialRows(filePath);
    if (rows.length === 0) {
      console.log(`Aviso: ${filePath} no tiene materiales.`);
      continue;
    }
    items.push(...toScraped(rows, selected.source));
  }
  if (items.length === 0) {
    console.error("No quedó ningún material para sincronizar.");
    process.exit(1);
  }
  return items;
}

function normalizeCategoryName(value: string): string {
  return value
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/,/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function makeResolveCategoryId(categories: Category[]): (name: string) => string {
  return (name: string) => {
    const trimmed = name.trim();
    if (!trimmed) return "";
    const normalized = normalizeCategoryName(trimmed);
    const found = categories.find(
      (category) =>
        category.name === trimmed ||
        category.name.toLowerCase() === trimmed.toLowerCase() ||
        normalizeCategoryName(category.name) === normalized
    );
    return found?.id ?? "";
  };
}

async function fetchJson<T>(url: string, token: string): Promise<T> {
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) {
    throw new Error(`${url} → ${response.status} ${response.statusText}`);
  }
  return (await response.json()) as T;
}

async function fetchCategories(
  baseUrl: string,
  categoriesPath: string,
  token: string,
  normalize: (raw: unknown) => Category
): Promise<Category[]> {
  const pathName = categoriesPath.startsWith("/") ? categoriesPath.slice(1) : categoriesPath;
  const payload = await fetchJson<{ data?: unknown }>(`${baseUrl}/${pathName}`, token);
  if (!Array.isArray(payload.data)) return [];
  return payload.data.map((row) => normalize(row));
}

function stripFences(raw: string): string {
  let text = raw.trim();
  if (text.startsWith("```")) {
    text = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  }
  return text.trim();
}

function readOpenAiContent(payload: unknown): string {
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

function categoryRow(value: unknown): { categoryId: string; unit: string } {
  if (!isRecord(value)) return { categoryId: "", unit: "" };
  let categoryId = "";
  if (typeof value.categoryId === "string") categoryId = value.categoryId.trim();
  else if (typeof value.categoryId === "number" && Number.isFinite(value.categoryId)) {
    categoryId = String(value.categoryId);
  }
  const unit = typeof value.unit === "string" ? value.unit.trim() : "";
  return { categoryId, unit };
}

function blankCategories(count: number): { categoryId: string; unit: string }[] {
  return Array.from({ length: count }, () => ({ categoryId: "", unit: "" }));
}

async function requestCategories(
  batch: { name: string; sectionContext?: string | null }[],
  system: string,
  apiKey: string
): Promise<{ categoryId: string; unit: string }[]> {
  const response = await fetch(OPENAI_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: "gpt-4.1",
      temperature: 0,
      messages: [
        { role: "system", content: system },
        {
          role: "user",
          content: [
            `Devolvé un JSON array de ${batch.length} objetos [{ "categoryId", "unit" }] en el mismo orden de los materiales.`,
            "categoryId tiene que ser un id de la guía. Si no podés clasificar uno, dejá categoryId vacío.",
            JSON.stringify(
              batch.map((item) => ({
                name: item.name,
                sectionContext: item.sectionContext ?? "",
              }))
            ),
          ].join("\n"),
        },
      ],
    }),
  });
  if (!response.ok) throw new Error(`OpenAI respondió ${response.status}`);
  const payload: unknown = await response.json();
  const parsed: unknown = JSON.parse(stripFences(readOpenAiContent(payload)));
  if (!Array.isArray(parsed)) throw new Error("OpenAI no devolvió un array");
  return batch.map((_, index) => categoryRow(parsed[index]));
}

async function categorizeUnmapped(
  items: { name: string; sectionContext?: string | null }[]
): Promise<{ categoryId: string; unit: string }[]> {
  if (items.length === 0) return [];
  const guidePath = join(process.cwd(), "docs", "categorias-llm-contexto.md");
  let system = "";
  try {
    system = readFileSync(guidePath, "utf-8");
  } catch {
    return blankCategories(items.length);
  }
  if (!system.trim()) return blankCategories(items.length);
  const apiKey = process.env.OPENAI_API_KEY?.trim() ?? "";
  if (!apiKey) return blankCategories(items.length);
  const results: { categoryId: string; unit: string }[] = [];
  for (let offset = 0; offset < items.length; offset += CATEGORY_BATCH) {
    const batch = items.slice(offset, offset + CATEGORY_BATCH);
    try {
      results.push(...(await requestCategories(batch, system, apiKey)));
    } catch {
      results.push(...blankCategories(batch.length));
    }
  }
  return results;
}

function countSource(rows: { source: string }[], source: string): number {
  return rows.filter((row) => row.source === source).length;
}

function storeStats(store: StoreSlice, dedupe: DedupeCreatesResult | null, withCreates: boolean): BlockStats {
  const duplicateHolds = withCreates && dedupe ? countSource(dedupe.holds, store.source) : 0;
  const unmatched =
    withCreates && dedupe
      ? countSource(dedupe.matched, store.source) +
        countSource(dedupe.creates, store.source) +
        countSource(dedupe.holds, store.source)
      : store.unmatchedCreates.length;
  return {
    updates: store.updates.length,
    averaged: store.updates.filter((update) => update.averaged).length,
    skips: store.skips.length,
    holds: store.holds.length + duplicateHolds,
    unmatched,
    matches: withCreates && dedupe ? countSource(dedupe.matched, store.source) : 0,
    creates: withCreates && dedupe ? countSource(dedupe.creates, store.source) : 0,
  };
}

function totalStats(plan: MultiSourcePlan, dedupe: DedupeCreatesResult | null, withCreates: boolean): BlockStats {
  return {
    updates: plan.updates.length,
    averaged: plan.updates.filter((update) => update.averaged).length,
    skips: plan.skips.length,
    holds: plan.holds.length + (withCreates && dedupe ? dedupe.holds.length : 0),
    unmatched:
      withCreates && dedupe
        ? dedupe.matched.length + dedupe.creates.length + dedupe.holds.length
        : plan.unmatchedCreates.length,
    matches: withCreates && dedupe ? dedupe.matched.length : 0,
    creates: withCreates && dedupe ? dedupe.creates.length : 0,
  };
}

function printBlock(title: string, stats: BlockStats, withCreates: boolean): void {
  console.log(title);
  console.log(`Actualizar: ${stats.updates}`);
  console.log(`Promediados: ${stats.averaged}`);
  console.log(`Sin cambios: ${stats.skips}`);
  console.log(`Hold: ${stats.holds}`);
  console.log(`Nuevos sin enlazar: ${stats.unmatched}`);
  if (withCreates) {
    console.log(`Matches LLM: ${stats.matches}`);
    console.log(`Altas: ${stats.creates}`);
  }
  console.log("");
}

function emptyStore(source: string): StoreSlice {
  return { source, updates: [], skips: [], holds: [], unmatchedCreates: [] };
}

function summaryStores(plan: MultiSourcePlan, dedupe: DedupeCreatesResult | null): StoreSlice[] {
  const byName = new Map<string, StoreSlice>();
  for (const store of plan.stores) byName.set(store.source, store);
  if (dedupe) {
    const extra = [...dedupe.matched, ...dedupe.creates, ...dedupe.holds];
    for (const row of extra) {
      if (!byName.has(row.source)) byName.set(row.source, emptyStore(row.source));
    }
  }
  return [...byName.values()].sort((left, right) =>
    left.source.localeCompare(right.source, undefined, { numeric: true })
  );
}

function printSummary(plan: MultiSourcePlan, dedupe: DedupeCreatesResult | null, withCreates: boolean): void {
  for (const store of summaryStores(plan, dedupe)) {
    printBlock(store.source || "(sin tienda)", storeStats(store, dedupe, withCreates), withCreates);
  }
  printBlock("Totales", totalStats(plan, dedupe, withCreates), withCreates);
}

async function runPool<T>(
  items: readonly T[],
  stopped: { current: boolean },
  worker: (item: T) => Promise<void>
): Promise<void> {
  let cursor = 0;
  const workers = Math.min(8, items.length);
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (!stopped.current && cursor < items.length) {
        const item = items[cursor];
        cursor += 1;
        if (item === undefined) return;
        await worker(item);
      }
    })
  );
}

function copyEntry(entry: SourceLinkEntry): SourceLinkEntry {
  const copy: SourceLinkEntry = { materialId: entry.materialId };
  if (entry.price !== undefined) copy.price = entry.price;
  if (entry.updatedAt !== undefined) copy.updatedAt = entry.updatedAt;
  return copy;
}

function priceMap(items: ScrapedRow[]): Map<string, number | null> {
  const prices = new Map<string, number | null>();
  for (const item of items) {
    if (!item.source || !item.sourceProductId) continue;
    const price = typeof item.price === "number" && Number.isFinite(item.price) ? item.price : null;
    prices.set(sourceLinkKey(item.source, item.sourceProductId), price);
  }
  return prices;
}

function lookupPrice(prices: Map<string, number | null>, source: string, sourceProductId: string): number | null {
  if (!source || !sourceProductId) return null;
  const key = sourceLinkKey(source, sourceProductId);
  if (!prices.has(key)) return null;
  return prices.get(key) ?? null;
}

function clipError(message: string): string {
  const trimmed = message.trim();
  if (!trimmed) return "";
  return trimmed.length <= 500 ? trimmed : trimmed.slice(0, 500);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function writeLinks(incoming: Record<string, SourceLinkEntry>): void {
  const merged = mergeSourceLinks(readSourceLinks().entries, incoming);
  const target = sourceLinksPrimaryPath();
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify({ links: merged }, null, 2), "utf-8");
}

function writeAnomalies(generatedAt: string, items: AnomalyItem[]): void {
  const dir = outputDir();
  mkdirSync(dir, { recursive: true });
  const body = JSON.stringify({ generatedAt, items }, null, 2);
  const dated = `import-anomalies-${generatedAt.replace(/[:.]/g, "-")}.json`;
  writeFileSync(join(dir, dated), body, "utf-8");
  writeFileSync(join(dir, "import-anomalies.json"), body, "utf-8");
}

function appendHistory(entries: HistoryEntry[]): void {
  const filePath = join(process.cwd(), "data", "import-history.json");
  let current: unknown[] = [];
  if (existsSync(filePath)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(filePath, "utf-8")) as unknown;
    } catch {
      console.error(`${filePath} no es un JSON válido.`);
      process.exit(1);
    }
    if (!Array.isArray(parsed)) {
      console.error(`${filePath} no es un array.`);
      process.exit(1);
    }
    current = parsed;
  }
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify([...current, ...entries], null, 2), "utf-8");
}

function historyEntry(
  executedAt: string,
  source: string,
  counts: Pick<HistoryEntry, "updated" | "created" | "skipped" | "held" | "failed">,
  error: string
): HistoryEntry {
  const entry: HistoryEntry = { executedAt, source, ...counts };
  if (error) entry.error = error;
  return entry;
}

async function applyPlan(input: {
  plan: MultiSourcePlan;
  dedupe: DedupeCreatesResult | null;
  items: ScrapedRow[];
  now: Date;
  token: string;
  patchMaterial: MaterialsModule["patchMaterial"];
  createMaterial: MaterialsModule["createMaterial"];
}): Promise<void> {
  const { plan, dedupe, items, now, token, patchMaterial, createMaterial } = input;
  const appliedIds = new Set<string>();
  const failedUpdateIds = new Set<string>();
  const appliedCreates: { create: CategorizedCreate; materialId: string }[] = [];
  const failedCreateSources: string[] = [];
  let missingCategory = 0;
  let errorMessage = "";
  const patchStopped = { current: false };

  await runPool(plan.updates, patchStopped, async (update) => {
    try {
      const body: Record<string, unknown> = { price: update.nextPrice };
      await patchMaterial(update.materialId, body, token);
      appliedIds.add(update.materialId);
    } catch (error: unknown) {
      failedUpdateIds.add(update.materialId);
      if (!errorMessage) errorMessage = errorText(error);
      patchStopped.current = true;
    }
  });

  if (dedupe && !patchStopped.current) {
    const createStopped = { current: false };
    await runPool(dedupe.creates, createStopped, async (create) => {
      const categoryId = create.categoryId?.trim() ?? "";
      if (!categoryId) {
        missingCategory += 1;
        failedCreateSources.push(create.source);
        return;
      }
      try {
        const created = await createMaterial(
          {
            categoryId,
            name: create.name,
            description: create.sectionContext ?? "",
            price: typeof create.price === "number" && Number.isFinite(create.price) ? create.price : 0,
            unit: create.unit && isValidUnit(create.unit) ? create.unit : "u",
            brand: "",
          },
          token
        );
        appliedCreates.push({ create, materialId: created.id });
      } catch (error: unknown) {
        failedCreateSources.push(create.source);
        if (!errorMessage) errorMessage = errorText(error);
        createStopped.current = true;
      }
    });
  }

  const incoming: Record<string, SourceLinkEntry> = {};
  for (const update of plan.updates) {
    if (!appliedIds.has(update.materialId)) continue;
    for (const source of update.sources) {
      if (!source.source || !source.sourceProductId) continue;
      incoming[sourceLinkKey(source.source, source.sourceProductId)] = {
        materialId: update.materialId,
        price: source.price,
        updatedAt: source.updatedAt,
      };
    }
  }
  for (const skip of plan.skips) {
    if (skip.reason !== "same_price" || !skip.source || !skip.sourceProductId) continue;
    const key = sourceLinkKey(skip.source, skip.sourceProductId);
    const entry = plan.nextLinks[key];
    if (!entry?.materialId) continue;
    incoming[key] = copyEntry(entry);
  }
  const stampedAt = now.toISOString();
  for (const applied of appliedCreates) {
    if (!applied.create.source || !applied.create.sourceProductId) continue;
    const entry: SourceLinkEntry = { materialId: applied.materialId, updatedAt: stampedAt };
    if (
      typeof applied.create.price === "number" &&
      Number.isFinite(applied.create.price) &&
      applied.create.price > 0
    ) {
      entry.price = applied.create.price;
    }
    incoming[sourceLinkKey(applied.create.source, applied.create.sourceProductId)] = entry;
  }
  writeLinks(incoming);

  const prices = priceMap(items);
  const anomalies: AnomalyItem[] = plan.holds.map((hold) => ({
    source: hold.source,
    sourceProductId: hold.sourceProductId,
    materialId: hold.materialId,
    reason: hold.reason,
    currentName: "",
    incomingName: hold.incomingName,
    currentPrice: hold.currentPrice,
    incomingPrice: hold.incomingPrice,
  }));
  if (dedupe) {
    for (const hold of dedupe.holds) {
      anomalies.push({
        source: hold.source,
        sourceProductId: hold.sourceProductId,
        materialId: null,
        reason: "possible_duplicate",
        currentName: "",
        incomingName: hold.name,
        currentPrice: 0,
        incomingPrice: lookupPrice(prices, hold.source, hold.sourceProductId),
      });
    }
  }
  const generatedAt = now.toISOString();
  if (anomalies.length > 0) writeAnomalies(generatedAt, anomalies);

  if (missingCategory > 0) {
    console.error(`Altas sin categoría: ${missingCategory}`);
    if (!errorMessage) errorMessage = `Altas sin categoría: ${missingCategory}`;
  }
  const clipped = clipError(errorMessage);
  const entries: HistoryEntry[] = summaryStores(plan, dedupe).map((store) =>
    historyEntry(
      generatedAt,
      store.source,
      {
        updated: store.updates.filter((update) => appliedIds.has(update.materialId)).length,
        created: appliedCreates.filter((item) => item.create.source === store.source).length,
        skipped: store.skips.length,
        held:
          store.holds.length +
          (dedupe ? dedupe.holds.filter((hold) => hold.source === store.source).length : 0),
        failed:
          store.updates.filter((update) => failedUpdateIds.has(update.materialId)).length +
          failedCreateSources.filter((source) => source === store.source).length,
      },
      clipped
    )
  );
  if (entries.length > 1) {
    entries.push(
      historyEntry(
        generatedAt,
        "consolidado",
        {
          updated: appliedIds.size,
          created: appliedCreates.length,
          skipped: plan.skips.length,
          held: plan.holds.length + (dedupe ? dedupe.holds.length : 0),
          failed: failedUpdateIds.size + failedCreateSources.length,
        },
        clipped
      )
    );
  }
  console.log(`PATCH correctos: ${appliedIds.size}`);
  console.log(`POST correctos: ${appliedCreates.length}`);
  if (clipped) console.error(clipped);
  if (entries.length > 0) appendHistory(entries);
}

async function run(options: CliOptions): Promise<void> {
  const { config } = await import("dotenv");
  config({ path: resolve(process.cwd(), ".env.local") });

  const username = process.env.EDIFY_USERNAME?.trim();
  const password = process.env.EDIFY_PASSWORD?.trim();
  if (!username || !password) {
    console.error("Faltan EDIFY_USERNAME y EDIFY_PASSWORD en .env.local.");
    process.exit(1);
  }

  if (options.scrape) {
    const code = options.source
      ? await runTsx(SCRAPE_SCRIPTS[options.source], ["all"])
      : await runTsx("scrape-all.ts", []);
    if (code !== 0) {
      console.error(`El scrape salió con código ${code}.`);
      process.exit(1);
    }
  }

  const { login } = await import("../services/auth");
  const { fetchAllMaterials, patchMaterial, createMaterial } = await import("../services/materials");
  const { normalizeCategoryFromApi } = await import("../services/categories");
  const { API_BASE_URL, CATEGORIES_PATH } = await import("../config/api");

  const token = await login({ username, password });
  if (!token) {
    console.error("El login no devolvió token.");
    process.exit(1);
  }

  const materials = await fetchAllMaterials(token);
  const categories = await fetchCategories(
    API_BASE_URL,
    CATEGORIES_PATH,
    token,
    normalizeCategoryFromApi
  );
  const resolveCategoryId = makeResolveCategoryId(categories);
  const items = loadItems(options.source);
  const now = new Date();
  const entries = readSourceLinks().entries;
  let plan = buildMultiSourcePlan({
    items,
    materials: materials.data,
    links: entries,
    freshDays: options.freshDays,
    now,
  });
  let dedupe: DedupeCreatesResult | null = null;
  if (options.withCreates) {
    const apiKey = process.env.OPENAI_API_KEY?.trim() ?? "";
    dedupe = await dedupeUnmatchedCreates({
      items,
      materials: materials.data,
      links: entries,
      freshDays: options.freshDays,
      now,
      resolveCategoryId,
      apiKey: process.env.OPENAI_API_KEY,
      ...(apiKey ? { categorizeUnmapped } : {}),
    });
    plan = dedupe.plan;
  }

  printSummary(plan, dedupe, options.withCreates);

  if (!options.apply) {
    console.log("Dry-run: no se escribió nada.");
    process.exit(0);
  }

  if (!process.stdin.isTTY) {
    console.log("No hay terminal interactiva. No se escribió nada.");
    process.exit(0);
  }

  const answer = (await ask(APPLY_PROMPT)).trim();
  if (answer !== "s" && answer !== "S") {
    console.log("No se escribió nada.");
    process.exit(0);
  }

  await applyPlan({
    plan,
    dedupe,
    items,
    now,
    token,
    patchMaterial,
    createMaterial,
  });
  process.exit(0);
}

const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) {
  console.log(USAGE);
  process.exit(0);
}

const parsed = parseArgs(argv);
if (typeof parsed === "string") {
  console.error(parsed);
  console.error(USAGE);
  process.exit(1);
}

run(parsed).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
