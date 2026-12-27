import {
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import {
  ChevronDown,
  ChevronRight,
  Plus,
  RotateCcw,
  Search,
  Tag as TagIcon,
  Trash2,
  X,
} from "lucide-react";
import type {
  MediaCategory,
  Tag,
  TagNamespace,
  TrackingStatus,
} from "../services/types";
import type { ExtraDataFacetSchema } from "./extraData";
import type {
  FilterCombinator,
  FilterField,
  FilterOperator,
  FilterRule,
} from "./filterEngine";
import { CATEGORY_GROUP_ORDER } from "./sortEngine";
import {
  groupByTagNamespace,
  TAG_NAMESPACE_ORDER,
  TAG_NAMESPACE_SINGULAR_LABELS,
} from "./tagGroups";

const TRACKING_STATUS_CHIPS: TrackingStatus[] = [
  "Ongoing",
  "Complete",
  "Paused",
  "Dropped",
  "Not Started",
  "Untracked",
];

interface FilterBuilderProps {
  anchorRef?: RefObject<HTMLElement | null>;
  selectedCategories: MediaCategory[];
  subcategories?: string[];
  selectedSubcategories?: string[];
  selectedTrackingStatuses: TrackingStatus[];
  selectedTagUids: string[];
  tags: Tag[];
  rules: FilterRule[];
  facetSchemas: ExtraDataFacetSchema[];
  hasActiveFilters: boolean;
  onToggleCategory: (category: MediaCategory) => void;
  onClearCategories: () => void;
  onToggleSubcategory?: (subcategory: string) => void;
  onClearSubcategories?: () => void;
  onToggleStatus: (status: TrackingStatus) => void;
  onClearStatuses: () => void;
  onToggleTag: (tagUid: string) => void;
  onClearNamespaceTags: (namespace: TagNamespace) => void;
  onCreateTag: (namespace: TagNamespace, name: string) => Promise<void>;
  onResetAll: () => void;
  onChange: (rules: FilterRule[]) => void;
  onClose: () => void;
  includeArchived?: boolean;
  onIncludeArchivedChange?: (next: boolean) => void;
}

const BUILTIN_OPTIONS: Array<{
  label: string;
  field: Extract<FilterField, { kind: "builtin" }>["field"];
}> = [
  { label: "Category", field: "category" },
  { label: "Subcategory", field: "subcategory" },
  { label: "Tracking Status", field: "trackingStatus" },
  { label: "Archive Status", field: "status" },
  { label: "Language", field: "language" },
  { label: "Series", field: "series" },
  { label: "Target Characters", field: "characterCountTarget" },
  { label: "Target Units", field: "unitCountTarget" },
];

const OPERATOR_OPTIONS: Array<{ value: FilterOperator; label: string }> = [
  { value: "contains", label: "contains" },
  { value: "equals", label: "equals" },
  { value: "startsWith", label: "starts with" },
  { value: "endsWith", label: "ends with" },
  { value: "has", label: "exists / present" },
  { value: "gt", label: ">" },
  { value: "gte", label: ">=" },
  { value: "lt", label: "<" },
  { value: "lte", label: "<=" },
];

function serializeField(field: FilterField): string {
  if (field.kind === "tag") return "tag";
  if (field.kind === "builtin") return `builtin:${field.field}`;
  return `extra:${field.key}`;
}

function parseField(raw: string): FilterField {
  if (raw === "tag") return { kind: "tag" };
  if (raw.startsWith("builtin:")) {
    return {
      kind: "builtin",
      field: raw.slice("builtin:".length) as Extract<
        FilterField,
        { kind: "builtin" }
      >["field"],
    };
  }
  return { kind: "extraData", key: raw.slice("extra:".length) };
}

export function FilterBuilder({
  anchorRef,
  selectedCategories,
  subcategories = [],
  selectedSubcategories = [],
  selectedTrackingStatuses,
  selectedTagUids,
  tags,
  rules,
  facetSchemas,
  hasActiveFilters,
  onToggleCategory,
  onClearCategories,
  onToggleSubcategory,
  onClearSubcategories,
  onToggleStatus,
  onClearStatuses,
  onToggleTag,
  onClearNamespaceTags,
  onCreateTag,
  onResetAll,
  onChange,
  onClose,
  includeArchived,
  onIncludeArchivedChange,
}: FilterBuilderProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{
    top: number;
    left: number;
    width: number;
    maxHeight: number;
  } | null>(null);
const [showTagCreator, setShowTagCreator] = useState(false);
  const [newTagName, setNewTagName] = useState("");
  const [newTagNamespace, setNewTagNamespace] = useState<TagNamespace>("tag");
  const [tagSearch, setTagSearch] = useState("");
  const [collapsedTagNamespaces, setCollapsedTagNamespaces] = useState<
    Set<TagNamespace>
  >(() => new Set());
  const [expandedTagNamespaces, setExpandedTagNamespaces] = useState<
    Set<TagNamespace>
  >(() => new Set());

  const toggleTagNamespaceCollapsed = (ns: TagNamespace) => {
    setCollapsedTagNamespaces((prev) => {
      const next = new Set(prev);
      if (next.has(ns)) next.delete(ns);
      else next.add(ns);
      return next;
    });
  };

  const toggleTagNamespaceExpanded = (ns: TagNamespace) => {
    setExpandedTagNamespaces((prev) => {
      const next = new Set(prev);
      if (next.has(ns)) next.delete(ns);
      else next.add(ns);
      return next;
    });
  };

  useLayoutEffect(() => {
    const updatePosition = () => {
      const anchor = anchorRef?.current ?? panelRef.current?.parentElement;
      if (!anchor) return;
      const rect = anchor.getBoundingClientRect();
      const margin = 12;
      const vw = window.innerWidth || 1024;
      const vh = window.innerHeight || 768;
      const width = Math.min(580, Math.max(260, vw - margin * 2));
      const left = Math.min(
        Math.max(margin, rect.right - width),
        Math.max(margin, vw - width - margin),
      );
      const top = Math.max(margin, Math.min(rect.bottom + 8, vh - 220));
      const maxHeight = Math.max(220, vh - top - margin);
      setPos({ top, left, width, maxHeight });
    };
    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [anchorRef]);

  const handleTagSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const name = newTagName.trim();
    if (!name) return;
    try {
      await onCreateTag(newTagNamespace, name);
      setNewTagName("");
      setShowTagCreator(false);
    } catch {
      // Error surfaced by parent LibraryView
    }
  };

  const addRule = (combinator: FilterCombinator = "AND") => {
    const next: FilterRule = {
      id: crypto.randomUUID(),
      combinator,
      negated: false,
      field: { kind: "builtin", field: "category" },
      operator: "equals",
      value: "Reading",
    };
    onChange([...rules, next]);
  };

  const updateRule = (id: string, patch: Partial<FilterRule>) => {
    onChange(rules.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  };

  const removeRule = (id: string) => {
    onChange(rules.filter((r) => r.id !== id));
  };

  const panel = (
    <div
      ref={panelRef}
      data-filter-popover="true"
      onClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      style={
        pos
          ? {
              top: pos.top,
              left: pos.left,
              width: pos.width,
              maxHeight: pos.maxHeight,
            }
          : {
              right: 12,
              top: 64,
              maxWidth: "calc(100vw - 24px)",
            }
      }
      className="fixed z-50 overflow-y-auto rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-4 shadow-2xl"
    >
      <div className="mb-3 flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-[var(--text-primary)]">
          Filters
        </h3>
        <div className="flex items-center gap-1.5">
          {hasActiveFilters && (
            <button
              type="button"
              onClick={onResetAll}
              className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--surface-1)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <RotateCcw className="h-3 w-3" />
              Reset Filters
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] cursor-pointer"
            aria-label="Close filter builder"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Horizontal STATUS, CATEGORY & TAG rows */}
      <div className="space-y-3.5">
        <div className="grid grid-cols-1 items-start gap-2 sm:grid-cols-[76px_minmax(0,1fr)] sm:items-center">
          <div className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
            Status
          </div>
          <div
            className="flex flex-wrap items-center gap-1.5"
            role="group"
            aria-label="Status filters"
          >
            <button
              type="button"
              onClick={onClearStatuses}
              className={`rounded-full border px-3 py-1 text-xs transition-colors cursor-pointer ${
                selectedTrackingStatuses.length === 0
                  ? "border-[var(--m3-primary)] bg-[var(--m3-primary)] font-semibold text-[var(--m3-on-primary)]"
                  : "border-[var(--border-subtle)] bg-[var(--surface-1)] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
              }`}
            >
              All
            </button>
            {TRACKING_STATUS_CHIPS.map((status) => {
              const active = selectedTrackingStatuses.includes(status);
              return (
                <button
                  key={status}
                  type="button"
                  onClick={() => onToggleStatus(status)}
                  className={`rounded-full border px-3 py-1 text-xs transition-colors cursor-pointer ${
                    active
                      ? "border-[var(--m3-primary)] bg-[var(--m3-primary)] font-semibold text-[var(--m3-on-primary)]"
                      : "border-[var(--border-subtle)] bg-[var(--surface-1)] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
                  }`}
                >
                  {status}
                </button>
              );
            })}
          </div>
        </div>

        <div className="grid grid-cols-1 items-start gap-2 sm:grid-cols-[76px_minmax(0,1fr)] sm:items-center">
          <div className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
            Type
          </div>
          <div
            className="flex flex-wrap items-center gap-1.5"
            role="group"
            aria-label="Category filters"
          >
            <button
              type="button"
              onClick={onClearCategories}
              className={`rounded-full border px-3 py-1 text-xs transition-colors cursor-pointer ${
                selectedCategories.length === 0
                  ? "border-[var(--m3-primary)] bg-[var(--m3-primary)] font-semibold text-[var(--m3-on-primary)]"
                  : "border-[var(--border-subtle)] bg-[var(--surface-1)] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
              }`}
            >
              All
            </button>
            {CATEGORY_GROUP_ORDER.map((cat) => {
              const active = selectedCategories.includes(cat);
              return (
                <button
                  key={cat}
                  type="button"
                  onClick={() => onToggleCategory(cat)}
                  className={`rounded-full border px-3 py-1 text-xs transition-colors cursor-pointer ${
                    active
                      ? "border-[var(--m3-primary)] bg-[var(--m3-primary)] font-semibold text-[var(--m3-on-primary)]"
                      : "border-[var(--border-subtle)] bg-[var(--surface-1)] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
                  }`}
                >
                  {cat}
                </button>
              );
            })}
          </div>
        </div>

        {subcategories.length > 0 && onToggleSubcategory && onClearSubcategories && (
          <div className="grid grid-cols-1 items-start gap-2 sm:grid-cols-[76px_minmax(0,1fr)] sm:items-center">
            <div className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              Medium
            </div>
            <div
              className="flex flex-wrap items-center gap-1.5"
              role="group"
              aria-label="Medium filters"
            >
              <button
                type="button"
                onClick={onClearSubcategories}
                className={`rounded-full border px-3 py-1 text-xs transition-colors cursor-pointer ${
                  selectedSubcategories.length === 0
                    ? "border-[var(--m3-primary)] bg-[var(--m3-primary)] font-semibold text-[var(--m3-on-primary)]"
                    : "border-[var(--border-subtle)] bg-[var(--surface-1)] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
                }`}
              >
                All
              </button>
              {subcategories.map((medium) => {
                const active = selectedSubcategories.some(
                  (m) => m.trim().toLowerCase() === medium.trim().toLowerCase(),
                );
                return (
                  <button
                    key={medium}
                    type="button"
                    onClick={() => onToggleSubcategory(medium)}
                    className={`rounded-full border px-3 py-1 text-xs transition-colors cursor-pointer ${
                      active
                        ? "border-[var(--m3-primary)] bg-[var(--m3-primary)] font-semibold text-[var(--m3-on-primary)]"
                        : "border-[var(--border-subtle)] bg-[var(--surface-1)] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
                    }`}
                  >
                    {medium}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {tags.length > 0 && (() => {
          const DEFAULT_VISIBLE_TAGS = 12;
          const normalizedTagQuery = tagSearch.trim().toLowerCase();
          const showSearch = tags.length > DEFAULT_VISIBLE_TAGS;
          const groups = groupByTagNamespace(tags, (t) => t.namespace);

          return (
            <div className="space-y-2.5">
              {showSearch && (
                <div className="grid grid-cols-1 items-center gap-2 sm:grid-cols-[92px_minmax(0,1fr)]">
                  <div className="inline-flex items-center gap-1 text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                    <TagIcon className="h-3 w-3 shrink-0" />
                    <span>Tags</span>
                  </div>
                  <div className="relative flex items-center">
                    <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-[var(--text-muted)]" />
                    <input
                      type="search"
                      value={tagSearch}
                      onChange={(e) => setTagSearch(e.target.value)}
                      placeholder={`Search ${tags.length} tags...`}
                      aria-label="Search tags"
                      className="h-7 w-full rounded-full border border-[var(--border-subtle)] bg-[var(--surface-1)] pl-8 pr-7 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--m3-primary)] focus:outline-none"
                    />
                    {tagSearch && (
                      <button
                        type="button"
                        onClick={() => setTagSearch("")}
                        aria-label="Clear tag search"
                        className="absolute right-2 rounded-full p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                </div>
              )}

              {groups.map((group) => {
                const selectedInGroup = group.items.filter((t) =>
                  selectedTagUids.includes(t.uid),
                );
                const hasSelectedInGroup = selectedInGroup.length > 0;
                const filteredItems = normalizedTagQuery
                  ? group.items.filter((t) =>
                      t.name.toLowerCase().includes(normalizedTagQuery),
                    )
                  : group.items;

                if (normalizedTagQuery && filteredItems.length === 0) {
                  return null;
                }

                const isCollapsed =
                  !normalizedTagQuery && collapsedTagNamespaces.has(group.namespace);
                const isExpanded =
                  Boolean(normalizedTagQuery) ||
                  expandedTagNamespaces.has(group.namespace);

                // Always keep selected tags visible at the front when compressed.
                const orderedItems = isExpanded
                  ? filteredItems
                  : [
                      ...filteredItems.filter((t) => selectedTagUids.includes(t.uid)),
                      ...filteredItems.filter((t) => !selectedTagUids.includes(t.uid)),
                    ];
                const visibleLimit = Math.max(
                  DEFAULT_VISIBLE_TAGS,
                  selectedInGroup.length,
                );
                const visibleItems = isExpanded
                  ? orderedItems
                  : orderedItems.slice(0, visibleLimit);
                const hiddenCount = Math.max(
                  0,
                  orderedItems.length - visibleItems.length,
                );

                return (
                  <div
                    key={group.namespace}
                    className="grid grid-cols-1 items-start gap-2 sm:grid-cols-[92px_minmax(0,1fr)] sm:items-start"
                  >
                    <button
                      type="button"
                      onClick={() => toggleTagNamespaceCollapsed(group.namespace)}
                      aria-expanded={!isCollapsed}
                      className="inline-flex items-center gap-1 pt-1 text-left text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                    >
                      {isCollapsed ? (
                        <ChevronRight className="h-3 w-3 shrink-0" />
                      ) : (
                        <ChevronDown className="h-3 w-3 shrink-0" />
                      )}
                      <span className="truncate">{group.label}</span>
                      <span className="m3-display-num text-[10px] font-medium opacity-75">
                        {group.items.length}
                      </span>
                      {hasSelectedInGroup && (
                        <span className="m3-display-num rounded-full bg-[var(--m3-primary)] px-1.5 text-[10px] font-bold text-[var(--m3-on-primary)]">
                          {selectedInGroup.length}
                        </span>
                      )}
                    </button>

                    {isCollapsed ? (
                      <div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-xs text-[var(--text-muted)]">
                        {hasSelectedInGroup ? (
                          selectedInGroup.map((tag) => (
                            <button
                              key={tag.uid}
                              type="button"
                              onClick={() => onToggleTag(tag.uid)}
                              className="rounded-full border border-[var(--m3-primary)] bg-[var(--m3-primary)] px-2.5 py-0.5 text-[11px] font-semibold text-[var(--m3-on-primary)] cursor-pointer"
                            >
                              {tag.name}
                            </button>
                          ))
                        ) : (
                          <button
                            type="button"
                            onClick={() => toggleTagNamespaceCollapsed(group.namespace)}
                            className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                          >
                            Show {group.items.length} {group.label.toLowerCase()}
                          </button>
                        )}
                      </div>
                    ) : (
                      <div
                        className="flex flex-wrap items-center gap-1.5"
                        role="group"
                        aria-label={`${group.label} filters`}
                      >
                        {!normalizedTagQuery && (
                          <button
                            type="button"
                            onClick={() => onClearNamespaceTags(group.namespace)}
                            className={`rounded-full border px-3 py-1 text-xs transition-colors cursor-pointer ${
                              !hasSelectedInGroup
                                ? "border-[var(--m3-primary)] bg-[var(--m3-primary)] font-semibold text-[var(--m3-on-primary)]"
                                : "border-[var(--border-subtle)] bg-[var(--surface-1)] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
                            }`}
                          >
                            All
                          </button>
                        )}
                        {visibleItems.map((tag) => {
                          const active = selectedTagUids.includes(tag.uid);
                          return (
                            <button
                              key={tag.uid}
                              type="button"
                              onClick={() => onToggleTag(tag.uid)}
                              className={`rounded-full border px-3 py-1 text-xs transition-colors cursor-pointer ${
                                active
                                  ? "border-[var(--m3-primary)] bg-[var(--m3-primary)] font-semibold text-[var(--m3-on-primary)]"
                                  : "border-[var(--border-subtle)] bg-[var(--surface-1)] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
                              }`}
                            >
                              {tag.name}
                            </button>
                          );
                        })}
                        {!normalizedTagQuery && hiddenCount > 0 && (
                          <button
                            type="button"
                            onClick={() => toggleTagNamespaceExpanded(group.namespace)}
                            className="rounded-full border border-dashed border-[var(--border-strong)] bg-[var(--surface-1)] px-2.5 py-1 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                          >
                            +{hiddenCount} more
                          </button>
                        )}
                        {!normalizedTagQuery &&
                          isExpanded &&
                          group.items.length > DEFAULT_VISIBLE_TAGS && (
                            <button
                              type="button"
                              onClick={() => toggleTagNamespaceExpanded(group.namespace)}
                              className="rounded-full border border-dashed border-[var(--border-strong)] px-2.5 py-1 text-xs font-medium text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                            >
                              Show less
                            </button>
                          )}
                      </div>
                    )}
                  </div>
                );
              })}

              {normalizedTagQuery &&
                groups.every(
                  (g) =>
                    !g.items.some((t) =>
                      t.name.toLowerCase().includes(normalizedTagQuery),
                    ),
                ) && (
                  <p className="text-xs text-[var(--text-muted)] sm:pl-[100px]">
                    No tags match &ldquo;{tagSearch.trim()}&rdquo;.
                  </p>
                )}
            </div>
          );
        })()}

        <div className="flex flex-wrap items-center gap-1.5 sm:pl-[84px]">
          {!showTagCreator ? (
            <button
              type="button"
              onClick={() => setShowTagCreator(true)}
              className="inline-flex items-center gap-1 rounded-full border border-dashed border-[var(--border-strong)] px-2.5 py-0.5 text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <Plus className="h-3 w-3" /> New Tag
            </button>
          ) : (
            <form
              onSubmit={(e) => void handleTagSubmit(e)}
              className="inline-flex items-center gap-1"
            >
              <select
                value={newTagNamespace}
                aria-label="Tag category"
                onChange={(e) =>
                  setNewTagNamespace(e.target.value as TagNamespace)
                }
                className="rounded border border-[var(--border-subtle)] bg-[var(--surface-1)] px-1.5 py-0.5 text-xs text-[var(--text-primary)]"
              >
                {TAG_NAMESPACE_ORDER.map((ns) => (
                  <option key={ns} value={ns}>
                    {TAG_NAMESPACE_SINGULAR_LABELS[ns]}
                  </option>
                ))}
              </select>
              <input
                type="text"
                value={newTagName}
                onChange={(e) => setNewTagName(e.target.value)}
                placeholder="Tag name"
                autoFocus
                className="w-28 rounded border border-[var(--border-subtle)] bg-[var(--surface-1)] px-2 py-0.5 text-xs text-[var(--text-primary)]"
              />
              <button
                type="submit"
                className="rounded bg-[var(--accent)] px-2 py-0.5 text-xs text-white cursor-pointer"
              >
                Add
              </button>
              <button
                type="button"
                onClick={() => setShowTagCreator(false)}
                className="px-1 text-xs text-[var(--text-muted)] cursor-pointer"
              >
                Cancel
              </button>
            </form>
          )}
        </div>
      </div>

      {/* Divider + Rules (DNF) */}
      <div className="my-4 h-px bg-[var(--border-subtle)]" />

      <div className="mb-2.5">
        <h4 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
          Rules
        </h4>
        <p className="mt-0.5 text-xs text-[var(--text-muted)]">
          AND is evaluated before OR. NOT inverts the rule it precedes.
        </p>
      </div>

      {rules.length === 0 ? (
        <div className="rounded-lg border border-dashed border-[var(--border-subtle)] px-3 py-4 text-center text-xs text-[var(--text-muted)]">
          No rules yet. Add a rule to filter by category, tags, or custom facets.
        </div>
      ) : (
        <div className="space-y-2">
          {rules.map((rule, idx) => (
            <div key={rule.id} className="space-y-1.5">
              {idx > 0 && rule.combinator === "OR" && (
                <div className="flex items-center gap-2 py-0.5">
                  <div className="h-px flex-1 bg-[var(--border-subtle)]" />
                  <span className="rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[10px] font-semibold text-[var(--accent)]">
                    OR GROUP
                  </span>
                  <div className="h-px flex-1 bg-[var(--border-subtle)]" />
                </div>
              )}
              <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-1)] p-2">
                {idx > 0 ? (
                  <select
                    value={rule.combinator}
                    onChange={(e) =>
                      updateRule(rule.id, {
                        combinator: e.target.value as FilterCombinator,
                      })
                    }
                    className="rounded border border-[var(--border-subtle)] bg-[var(--surface-2)] px-2 py-1 text-xs font-medium text-[var(--text-primary)]"
                  >
                    <option value="AND">AND</option>
                    <option value="OR">OR</option>
                  </select>
                ) : (
                  <span className="w-12 text-center text-xs font-medium text-[var(--text-muted)]">
                    WHERE
                  </span>
                )}

                <button
                  type="button"
                  onClick={() => updateRule(rule.id, { negated: !rule.negated })}
                  className={`rounded px-2 py-1 text-xs font-semibold cursor-pointer ${
                    rule.negated
                      ? "bg-[var(--danger)]/20 text-[var(--danger)]"
                      : "bg-[var(--surface-2)] text-[var(--text-muted)]"
                  }`}
                >
                  {rule.negated ? "NOT" : "IS"}
                </button>

                <select
                  value={serializeField(rule.field)}
                  onChange={(e) =>
                    updateRule(rule.id, { field: parseField(e.target.value) })
                  }
                  className="min-w-[130px] flex-1 rounded border border-[var(--border-subtle)] bg-[var(--surface-2)] px-2 py-1 text-xs text-[var(--text-primary)]"
                >
                  <optgroup label="Built-in Fields">
                    {BUILTIN_OPTIONS.map((opt) => (
                      <option key={opt.field} value={`builtin:${opt.field}`}>
                        {opt.label}
                      </option>
                    ))}
                  </optgroup>
                  <optgroup label="Tags">
                    <option value="tag">Tag Name</option>
                  </optgroup>
                  {facetSchemas.length > 0 && (
                    <optgroup label="extra_data Facets">
                      {facetSchemas.map((f) => (
                        <option key={f.key} value={`extra:${f.key}`}>
                          {f.key} ({f.valueType})
                        </option>
                      ))}
                    </optgroup>
                  )}
                </select>

                <select
                  value={rule.operator}
                  onChange={(e) =>
                    updateRule(rule.id, {
                      operator: e.target.value as FilterOperator,
                    })
                  }
                  className="rounded border border-[var(--border-subtle)] bg-[var(--surface-2)] px-2 py-1 text-xs text-[var(--text-primary)]"
                >
                  {OPERATOR_OPTIONS.map((op) => (
                    <option key={op.value} value={op.value}>
                      {op.label}
                    </option>
                  ))}
                </select>

                {rule.operator !== "has" && (
                  <input
                    type="text"
                    value={rule.value}
                    onChange={(e) => updateRule(rule.id, { value: e.target.value })}
                    placeholder="Value..."
                    className="w-28 rounded border border-[var(--border-subtle)] bg-[var(--surface-2)] px-2 py-1 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
                  />
                )}

                <button
                  type="button"
                  onClick={() => removeRule(rule.id)}
                  className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--danger)] cursor-pointer"
                  aria-label="Remove rule"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => addRule("AND")}
            className="inline-flex h-8 items-center gap-1.5 rounded-xl border border-dashed border-[var(--border-strong)] px-3 text-xs font-medium text-[var(--text-secondary)] hover:border-[var(--m3-primary)] hover:text-[var(--m3-primary)] cursor-pointer"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>Add filter rule</span>
          </button>
          {rules.length > 0 && (
            <button
              type="button"
              onClick={() => addRule("OR")}
              className="inline-flex h-8 items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)] px-3 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-hover)] cursor-pointer"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>Add OR Group</span>
            </button>
          )}
        </div>
        {rules.length > 0 && (
          <button
            type="button"
            onClick={() => onChange([])}
            className="text-xs text-[var(--text-secondary)] hover:text-[var(--danger)] cursor-pointer"
          >
            Clear Rules
          </button>
        )}
      </div>

      {onIncludeArchivedChange && (
        <div className="mt-4 border-t border-[var(--border-subtle)] pt-3">
          <div className="grid grid-cols-1 items-start gap-2 sm:grid-cols-[76px_minmax(0,1fr)] sm:items-center">
            <span className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              Other
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={!includeArchived}
              aria-label="Hide Archived"
              onClick={() => onIncludeArchivedChange(!includeArchived)}
              className="inline-flex items-center gap-2.5 text-xs font-medium text-[var(--text-primary)] cursor-pointer"
            >
              <span>Hide Archived</span>
              <span
                className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
                  !includeArchived ? "bg-[var(--m3-primary)]" : "bg-[var(--m3-surface-highest)]"
                }`}
              >
                <span
                  className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${
                    !includeArchived ? "translate-x-[18px]" : "translate-x-[3px]"
                  }`}
                />
              </span>
            </button>
          </div>
        </div>
      )}
    </div>
  );

  return typeof document !== "undefined"
    ? createPortal(panel, document.body)
    : panel;
}
