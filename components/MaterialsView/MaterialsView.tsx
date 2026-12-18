"use client";

import {
  useEffect,
  useState,
  useMemo,
  useCallback,
  useRef,
  useDeferredValue,
  useTransition,
} from "react";
import { useRouter } from "next/navigation";
import { getStoredToken, clearStoredToken } from "@/lib/auth";
import {
  fetchMaterialsByCategory,
  deleteMaterial,
  patchMaterial,
  createMaterial,
} from "@/services/materials";
import { CATEGORY_MATERIALS_DEFAULT_PAGE_SIZE } from "@/config/api";
import { fetchCategories } from "@/services/categories";
import {
  getDuplicateGroupsByNormalizedName,
  getDuplicateCleanupSelection,
  countDuplicateGroups,
  mergeDuplicateGroupsForSelection,
} from "@/lib/duplicates";
import { MaterialsTable } from "@/components/MaterialsTable/MaterialsTable";
import { EditMaterialModal } from "@/components/EditMaterialModal/EditMaterialModal";
import { AddMaterialModal } from "@/components/AddMaterialModal/AddMaterialModal";
import { ChunkImportSection } from "@/components/ChunkImportSection/ChunkImportSection";
import { Loading } from "@/components/Loading/Loading";
import { ErrorDisplay } from "@/components/ErrorDisplay/ErrorDisplay";
import type { Material } from "@/types/material";
import type { Category } from "@/types/category";
import {
  downloadCSV,
  downloadExcel,
  getExportFilename,
} from "@/lib/export";
import styles from "./MaterialsView.module.css";

interface QuickFilters {
  onlyDuplicates: boolean;
  noBrand: boolean;
  noDescription: boolean;
  noPrice: boolean;
  onlyUnquoted: boolean;
}

export function MaterialsView() {
  const router = useRouter();
  const [materials, setMaterials] = useState<Material[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [quickFilters, setQuickFilters] = useState<QuickFilters>({
    onlyDuplicates: false,
    noBrand: false,
    noDescription: false,
    noPrice: false,
    onlyUnquoted: false,
  });
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [deleteState, setDeleteState] = useState<{
    inProgress: boolean;
    current: number;
    total: number;
    currentName: string;
  } | null>(null);
  const [deleteResult, setDeleteResult] = useState<{
    success: number;
    failedAt: { id: string; name: string } | null;
  } | null>(null);
  const [editingMaterial, setEditingMaterial] = useState<Material | null>(null);
  const [addingMaterial, setAddingMaterial] = useState(false);
  const [categories, setCategories] = useState<Category[]>([]);
  const [selectedCategoryId, setSelectedCategoryId] = useState("");
  const [materialsLoading, setMaterialsLoading] = useState(false);
  const [page, setPage] = useState(1);
  const [pageMeta, setPageMeta] = useState<{
    total?: number;
    totalPages?: number;
    hasMore: boolean;
  }>({ hasMore: false });
  const [isFilterPending, startFilterTransition] = useTransition();
  const deferredSearch = useDeferredValue(search);
  const deferredQuickFilters = useDeferredValue(quickFilters);
  const filteredMaterialsRef = useRef<Material[]>([]);
  const prevCategoryRef = useRef(selectedCategoryId);
  const prevSearchRef = useRef(deferredSearch);

  const loadCategoryPage = useCallback(
    async (categoryId: string, pageNum: number, searchQ: string) => {
      const token = getStoredToken();
      if (!token) return;
      setMaterialsLoading(true);
      try {
        const res = await fetchMaterialsByCategory(categoryId, token, {
          page: pageNum,
          pageSize: CATEGORY_MATERIALS_DEFAULT_PAGE_SIZE,
          q: searchQ.trim() || undefined,
        });
        setMaterials(res.data);
        setPage(res.page);
        setPageMeta({
          total: res.total,
          totalPages: res.totalPages,
          hasMore: res.hasMore,
        });
        setError(null);
      } catch (err) {
        if (err instanceof Error && err.message.includes("401")) {
          clearStoredToken();
          router.replace("/login");
          return;
        }
        setError(
          err instanceof Error ? err.message : "Error al cargar materiales"
        );
      } finally {
        setMaterialsLoading(false);
      }
    },
    [router]
  );

  const reloadCurrentCategory = useCallback(async () => {
    if (!selectedCategoryId) return;
    await loadCategoryPage(selectedCategoryId, page, deferredSearch);
  }, [loadCategoryPage, selectedCategoryId, page, deferredSearch]);

  useEffect(() => {
    const token = getStoredToken();
    if (!token) {
      router.replace("/login");
      return;
    }
    fetchCategories(token)
      .then((res) => {
        const cats = res.data ?? [];
        setCategories(cats);
        setError(null);
        if (cats.length > 0) {
          setSelectedCategoryId(cats[0].id);
        } else {
          setMaterials([]);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (err instanceof Error && err.message.includes("401")) {
          clearStoredToken();
          router.replace("/login");
          return;
        }
        setError(err instanceof Error ? err.message : "Error al cargar categorías");
        setLoading(false);
      });
  }, [router]);

  useEffect(() => {
    if (!selectedCategoryId) return;

    let cancelled = false;
    let pageToLoad = page;
    if (
      prevCategoryRef.current !== selectedCategoryId ||
      prevSearchRef.current !== deferredSearch
    ) {
      pageToLoad = 1;
      setPage(1);
      prevCategoryRef.current = selectedCategoryId;
      prevSearchRef.current = deferredSearch;
    }

    setMaterials(null);
    setSelectedIds(new Set());
    setDeleteResult(null);

    void loadCategoryPage(
      selectedCategoryId,
      pageToLoad,
      deferredSearch
    ).finally(() => {
      if (!cancelled) setLoading(false);
    });

    return () => {
      cancelled = true;
    };
  }, [selectedCategoryId, page, deferredSearch, loadCategoryPage]);

  const handleCategoryChange = useCallback((categoryId: string) => {
    startFilterTransition(() => {
      setSearch("");
      setQuickFilters({
        onlyDuplicates: false,
        noBrand: false,
        noDescription: false,
        noPrice: false,
        onlyUnquoted: false,
      });
      setSelectedCategoryId(categoryId);
    });
  }, []);

  const goToPage = useCallback((nextPage: number) => {
    if (nextPage < 1) return;
    if (pageMeta.totalPages != null && nextPage > pageMeta.totalPages) return;
    setPage(nextPage);
  }, [pageMeta.totalPages]);

  const duplicateGroups = useMemo(
    () =>
      materials
        ? getDuplicateGroupsByNormalizedName(materials)
        : new Map<string, { count: number; ids: string[] }>(),
    [materials]
  );

  const displayDuplicateGroups = useMemo(
    () =>
      mergeDuplicateGroupsForSelection(
        duplicateGroups,
        materials ?? [],
        selectedIds
      ),
    [duplicateGroups, materials, selectedIds]
  );

  const duplicateGroupCount = useMemo(
    () => countDuplicateGroups(displayDuplicateGroups),
    [displayDuplicateGroups]
  );

  const { toSelect: duplicateToSelect, toKeep: duplicateToKeep } = useMemo(
    () =>
      getDuplicateCleanupSelection(duplicateGroups, materials ?? []),
    [duplicateGroups, materials]
  );

  const filteredMaterials = useMemo(() => {
    if (!materials) return [];
    let result = materials;
    if (deferredQuickFilters.onlyDuplicates) {
      result = result.filter((m) => displayDuplicateGroups.has(m.id));
    }
    if (deferredQuickFilters.noBrand) {
      result = result.filter((m) => !m.brand || m.brand.trim() === "");
    }
    if (deferredQuickFilters.noDescription) {
      result = result.filter((m) => !m.description || m.description.trim() === "");
    }
    if (deferredQuickFilters.noPrice) {
      result = result.filter((m) => m.price == null || m.price === 0);
    }
    if (deferredQuickFilters.onlyUnquoted) {
      result = result.filter((m) => m.unquoted);
    }
    return result;
  }, [materials, deferredQuickFilters, displayDuplicateGroups]);

  filteredMaterialsRef.current = filteredMaterials;

  const toggleSelection = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    setDeleteResult(null);
  }, []);

  const selectAll = useCallback((checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      const visibleIds = filteredMaterialsRef.current.map((m) => m.id);
      if (checked) {
        visibleIds.forEach((id) => next.add(id));
      } else {
        visibleIds.forEach((id) => next.delete(id));
      }
      return next;
    });
    setDeleteResult(null);
  }, []);

  const handleEditMaterial = useCallback((m: Material) => {
    setEditingMaterial(m);
  }, []);

  const handleChunkImportSuccess = useCallback(() => {
    void reloadCurrentCategory();
  }, [reloadCurrentCategory]);

  function selectDuplicatesForCleanup() {
    startFilterTransition(() => {
      setQuickFilters((prev) => ({ ...prev, onlyDuplicates: true }));
    });
    setSelectedIds(new Set(duplicateToSelect));
    setDeleteResult(null);
  }

  const setQuickFilter = useCallback(
    (key: keyof QuickFilters, value: boolean) => {
      startFilterTransition(() => {
        setQuickFilters((prev) => ({ ...prev, [key]: value }));
      });
    },
    []
  );

  function exportCategory(format: "csv" | "xlsx") {
    if (!materials) return;
    const slug = selectedCategory?.name ?? selectedCategoryId;
    const fn = getExportFilename(`materiales-${slug}`, format);
    if (format === "xlsx") downloadExcel(materials, fn);
    else downloadCSV(materials, fn);
  }

  function exportVisible(format: "csv" | "xlsx") {
    const fn = getExportFilename("materiales-visibles", format);
    if (format === "xlsx") downloadExcel(filteredMaterials, fn);
    else downloadCSV(filteredMaterials, fn);
  }

  async function handleDeleteSelected() {
    const token = getStoredToken();
    if (!token || !materials) return;

    const toDelete = Array.from(selectedIds);
    const total = toDelete.length;

    const confirmed = window.confirm(
      `¿Eliminar ${total} material${total !== 1 ? "es" : ""} seleccionado${total !== 1 ? "s" : ""}? Esta acción no se puede deshacer.`
    );
    if (!confirmed) return;

    setDeleteState({ inProgress: true, current: 0, total, currentName: "" });
    setDeleteResult(null);

    const materialById = new Map(materials.map((m) => [m.id, m]));
    let successCount = 0;
    let failedAt: { id: string; name: string } | null = null;

    for (let i = 0; i < toDelete.length; i++) {
      const id = toDelete[i];
      const material = materialById.get(id);
      const name = material?.name ?? id;

      setDeleteState({ inProgress: true, current: i + 1, total, currentName: name });

      try {
        await deleteMaterial(id, token);
        successCount++;
      } catch {
        failedAt = { id, name };
        break;
      }
    }

    setDeleteState(null);
    setDeleteResult({ success: successCount, failedAt });
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (let i = 0; i < successCount; i++) {
        next.delete(toDelete[i]);
      }
      return next;
    });

    await reloadCurrentCategory();
  }

  async function handleCreateMaterial(body: {
    categoryId: string;
    name: string;
    description: string;
    price: number;
    unit: string;
    brand: string;
  }) {
    const token = getStoredToken();
    if (!token) return;
    const created = await createMaterial(body, token);
    if (body.categoryId === selectedCategoryId) {
      setMaterials((prev) => (prev ? [created, ...prev] : [created]));
    }
  }

  async function handleSaveMaterial(
    id: string,
    payload: Record<string, unknown>
  ) {
    const token = getStoredToken();
    if (!token) return;

    await patchMaterial(id, payload, token);

    setMaterials((prev) => {
      if (!prev) return prev;
      return prev.map((m) => {
        if (m.id !== id) return m;
        const merged: Material = {
          ...m,
          ...payload,
          updated_at:
            (payload.updated_at as string) ?? new Date().toISOString(),
        };
        return merged;
      });
    });
  }

  function handleLogout() {
    clearStoredToken();
    router.replace("/login");
    router.refresh();
  }

  if (loading) {
    return (
      <main className={styles.main}>
        <header className={styles.header}>
          <h1 className={styles.title}>Administración de Materiales</h1>
        </header>
        <Loading />
      </main>
    );
  }

  if (error) {
    return (
      <main className={styles.main}>
        <header className={styles.header}>
          <h1 className={styles.title}>Administración de Materiales</h1>
        </header>
        <ErrorDisplay message={error} />
        <button onClick={handleLogout} className={styles.logout}>
          Cerrar sesión
        </button>
      </main>
    );
  }

  if (!materials && !materialsLoading) return null;

  const selectedCategory = categories.find((c) => c.id === selectedCategoryId);
  const duplicateMaterialCount = displayDuplicateGroups.size;
  const selectedCount = selectedIds.size;
  const isProcessingFilters =
    isFilterPending ||
    search !== deferredSearch ||
    quickFilters !== deferredQuickFilters;
  const hasActiveFilters = Object.values(quickFilters).some(Boolean);
  const visibleCount = filteredMaterials.length;
  const pageItemCount = materials?.length ?? 0;
  const canGoPrev = page > 1 && !materialsLoading;
  const canGoNext =
    !materialsLoading &&
    (pageMeta.hasMore ||
      (pageMeta.totalPages != null && page < pageMeta.totalPages));

  return (
    <main className={styles.main}>
      <header className={styles.header}>
        <div>
          <h1 className={styles.title}>Administración de Materiales</h1>
          <p className={styles.subtitle}>
            {selectedCategory ? `${selectedCategory.name} · ` : ""}
            Página {page}
            {pageMeta.totalPages != null ? ` de ${pageMeta.totalPages}` : ""}
            {pageMeta.total != null
              ? ` · ${pageMeta.total.toLocaleString("es-AR")} en rubro`
              : ` · ${pageItemCount.toLocaleString("es-AR")} en esta página`}
            {hasActiveFilters
              ? ` · ${visibleCount.toLocaleString("es-AR")} visibles (filtros)`
              : ""}
            {duplicateMaterialCount > 0 &&
              ` · ${duplicateGroupCount} grupo${duplicateGroupCount !== 1 ? "s" : ""} en página`}
            {selectedCount > 0 && ` · ${selectedCount} seleccionado${selectedCount > 1 ? "s" : ""}`}
            {materialsLoading ? " · cargando..." : ""}
          </p>
        </div>
        <button
          onClick={() => setAddingMaterial(true)}
          className={styles.addBtn}
        >
          Nuevo material
        </button>
        <button onClick={handleLogout} className={styles.logout}>
          Cerrar sesión
        </button>
      </header>
      <ChunkImportSection
        categories={categories}
        onSuccess={handleChunkImportSuccess}
      />
      <div className={styles.toolbar}>
        <label className={styles.categoryField}>
          <select
            className={styles.categorySelect}
            value={selectedCategoryId}
            onChange={(e) => handleCategoryChange(e.target.value)}
            disabled={materialsLoading || categories.length === 0}
            aria-label="Categoría de materiales"
          >
            {categories.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
        <input
          type="search"
          placeholder="Buscar por nombre o marca..."
          value={search}
          onChange={(e) =>
            startFilterTransition(() => setSearch(e.target.value))
          }
          className={styles.search}
          aria-label="Buscar por nombre"
        />
        <div className={styles.quickFilters}>
          <label className={styles.filterChip}>
            <input
              type="checkbox"
              checked={quickFilters.onlyDuplicates}
              onChange={(e) =>
                setQuickFilter("onlyDuplicates", e.target.checked)
              }
              aria-label="Solo duplicados"
            />
            Solo duplicados
          </label>
          <label className={styles.filterChip}>
            <input
              type="checkbox"
              checked={quickFilters.noBrand}
              onChange={(e) => setQuickFilter("noBrand", e.target.checked)}
              aria-label="Sin marca"
            />
            Sin marca
          </label>
          <label className={styles.filterChip}>
            <input
              type="checkbox"
              checked={quickFilters.noDescription}
              onChange={(e) =>
                setQuickFilter("noDescription", e.target.checked)
              }
              aria-label="Sin descripción"
            />
            Sin descripción
          </label>
          <label className={styles.filterChip}>
            <input
              type="checkbox"
              checked={quickFilters.noPrice}
              onChange={(e) => setQuickFilter("noPrice", e.target.checked)}
              aria-label="Sin precio"
            />
            Sin precio
          </label>
          <label className={styles.filterChip}>
            <input
              type="checkbox"
              checked={quickFilters.onlyUnquoted}
              onChange={(e) =>
                setQuickFilter("onlyUnquoted", e.target.checked)
              }
              aria-label="Solo sin cotizar"
            />
            Sin cotizar
          </label>
        </div>
        {hasActiveFilters && (
          <p className={styles.resultsCount} role="status" aria-live="polite">
            Mostrando{" "}
            <strong>{visibleCount.toLocaleString("es-AR")}</strong> de{" "}
            {pageItemCount.toLocaleString("es-AR")} en esta página
          </p>
        )}
        <button
          onClick={selectDuplicatesForCleanup}
          disabled={duplicateGroupCount === 0}
          className={styles.selectDuplicatesBtn}
          title="En cada grupo duplicado se conserva el updated_at más reciente y, ante empate, el mayor ID; el resto queda seleccionado para eliminar"
        >
          Seleccionar duplicados para eliminar
        </button>
        <a href="/duplicados" className={styles.selectDuplicatesBtn}>
          Revisión de duplicados
        </a>
        <a href="/nombres" className={styles.selectDuplicatesBtn}>
          Revisión de nombres
        </a>
        <button
          onClick={handleDeleteSelected}
          disabled={selectedCount === 0 || deleteState !== null}
          className={styles.deleteBtn}
        >
          Eliminar seleccionados
        </button>
        <div className={styles.exportGroup}>
          <div className={styles.exportDropdown}>
            <span className={styles.exportLabel}>Exportar página:</span>
            <button
              onClick={() => exportCategory("csv")}
              className={styles.exportBtn}
              title="CSV compatible con Excel"
            >
              CSV
            </button>
            <button
              onClick={() => exportCategory("xlsx")}
              className={styles.exportBtn}
              title="Formato Excel nativo"
            >
              Excel
            </button>
          </div>
          <div className={styles.exportDropdown}>
            <span className={styles.exportLabel}>Exportar visibles:</span>
            <button
              onClick={() => exportVisible("csv")}
              className={styles.exportBtn}
              title="Solo materiales visibles según filtros actuales"
            >
              CSV
            </button>
            <button
              onClick={() => exportVisible("xlsx")}
              className={styles.exportBtn}
              title="Solo materiales visibles según filtros actuales"
            >
              Excel
            </button>
          </div>
        </div>
      </div>
      {selectedCount > 0 && (
        <p className={styles.deleteHint}>
          Se eliminará solo el ID de cada fila seleccionada, no el grupo completo.
        </p>
      )}
      {deleteState && (
        <div className={styles.progress}>
          Eliminando {deleteState.current}/{deleteState.total}
          {deleteState.currentName && `: ${deleteState.currentName}`}
        </div>
      )}
      {deleteResult && !deleteState && (
        <div
          className={
            deleteResult.failedAt ? styles.resultError : styles.resultSuccess
          }
        >
          {deleteResult.failedAt ? (
            <>
              Se eliminaron {deleteResult.success} material
              {deleteResult.success !== 1 ? "es" : ""} correctamente. Error en:{" "}
              {deleteResult.failedAt.name} (ID: {deleteResult.failedAt.id})
            </>
          ) : (
            <>
              Se eliminaron {deleteResult.success} material
              {deleteResult.success !== 1 ? "es" : ""} correctamente.
            </>
          )}
        </div>
      )}
      <MaterialsTable
        materials={filteredMaterials}
        duplicateGroups={displayDuplicateGroups}
        duplicateToKeep={duplicateToKeep}
        selectedIds={selectedIds}
        onToggleSelection={toggleSelection}
        onSelectAll={selectAll}
        onEdit={handleEditMaterial}
        isProcessing={isProcessingFilters || materialsLoading}
      />
      <div className={styles.pagination}>
        <button
          type="button"
          className={styles.pageBtn}
          onClick={() => goToPage(page - 1)}
          disabled={!canGoPrev}
        >
          Anterior
        </button>
        <span className={styles.pageInfo}>
          Página {page}
          {pageMeta.totalPages != null ? ` de ${pageMeta.totalPages}` : ""}
        </span>
        <button
          type="button"
          className={styles.pageBtn}
          onClick={() => goToPage(page + 1)}
          disabled={!canGoNext}
        >
          Siguiente
        </button>
      </div>
      <EditMaterialModal
        material={editingMaterial}
        categories={categories}
        onClose={() => setEditingMaterial(null)}
        onSave={handleSaveMaterial}
      />
      {addingMaterial && (
        <AddMaterialModal
          categories={categories}
          onClose={() => setAddingMaterial(false)}
          onCreate={handleCreateMaterial}
        />
      )}
    </main>
  );
}
