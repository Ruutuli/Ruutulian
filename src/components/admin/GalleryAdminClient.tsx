'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { GoogleDriveImage } from '@/components/oc/GoogleDriveImage';
import { convertGoogleDriveUrl, getGoogleDriveFileId } from '@/lib/utils/googleDriveImage';
import {
  driveFileViewUrl,
  GALLERY_ADMIN_PAGE_SIZE,
  GALLERY_ADMIN_PAGE_SIZES,
} from '@/lib/gallery/constants';
import { logger } from '@/lib/logger';

export interface GalleryOcOption {
  id: string;
  name: string;
  slug: string;
  image_url?: string | null;
  /** World / series name — used to disambiguate duplicate character names. */
  series?: string | null;
}

function buildDuplicateOcNameSet(ocOptions: GalleryOcOption[]): Set<string> {
  const counts = new Map<string, number>();
  for (const oc of ocOptions) {
    const key = oc.name.trim().toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const duplicates = new Set<string>();
  for (const [key, count] of counts) {
    if (count > 1) duplicates.add(key);
  }
  return duplicates;
}

export function formatGalleryOcLabel(
  oc: GalleryOcOption,
  duplicateNames: Set<string>
): string {
  const key = oc.name.trim().toLowerCase();
  const series = oc.series?.trim();
  if (duplicateNames.has(key) && series) {
    return `${oc.name} (${series})`;
  }
  return oc.name;
}

function ocMatchesSearch(oc: GalleryOcOption, q: string): boolean {
  const hay = `${oc.name} ${oc.slug} ${oc.series ?? ''}`.toLowerCase();
  return hay.includes(q);
}

interface GalleryItemOcRow {
  oc_id: string;
  oc: { id: string; name: string; slug: string; image_url?: string | null } | null;
}

export interface GalleryAdminItem {
  id: string;
  drive_file_id: string;
  name: string;
  mime_type: string | null;
  folder_id: string;
  published: boolean;
  is_nsfw: boolean;
  tags: string[] | null;
  sort_order: number | null;
  gallery_item_ocs?: GalleryItemOcRow[] | null;
}

interface GalleryStats {
  total: number;
  published: number;
  unpublished: number;
}

type PublishedFilter = 'all' | 'published' | 'unpublished' | 'draft_no_character';
type SortOption = 'sort_order' | 'name' | 'created' | 'updated' | 'live_first' | 'draft_first';

function linkedOcIds(item: GalleryAdminItem): string[] {
  return (item.gallery_item_ocs ?? []).map((r) => r.oc_id).filter(Boolean);
}

function galleryItemMatchesFilters(
  item: GalleryAdminItem,
  filters: { publishedFilter: PublishedFilter; ocId: string }
): boolean {
  const { publishedFilter, ocId } = filters;
  if (publishedFilter === 'published' && !item.published) return false;
  if (publishedFilter === 'unpublished' && item.published) return false;
  if (publishedFilter === 'draft_no_character') {
    if (item.published || linkedOcIds(item).length > 0) return false;
  }
  if (ocId && !linkedOcIds(item).includes(ocId)) return false;
  return true;
}

interface GalleryAdminClientProps {
  ocs: GalleryOcOption[];
}

function tagsToString(tags: string[] | null | undefined) {
  return (tags ?? []).join(', ');
}

function parseTags(input: string): string[] {
  return input
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

type AutoProfileImageResult = { ocId: string; ocName: string; image_url: string };

function formatAutoProfileImageNote(results: AutoProfileImageResult[] | undefined): string {
  if (!results?.length) return '';
  if (results.length === 1) {
    return ` Set ${results[0].ocName}'s profile image (they had none).`;
  }
  const names = results.map((r) => r.ocName).join(', ');
  return ` Set profile images for ${names} (no profile image yet).`;
}

function normalizeTextForOcMatch(raw: string): string {
  return raw
    .replace(/\.[a-z0-9]+$/i, '')
    .replace(/[_-]+/g, ' ')
    .replace(/[^\w\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .toLowerCase()
    .trim();
}

/** Common art-file suffixes after the character name (e.g. Oniji_Head.png). */
const FILENAME_ART_SUFFIXES = new Set([
  'head',
  'bust',
  'full',
  'body',
  'half',
  'ref',
  'reference',
  'sheet',
  'portrait',
  'icon',
  'chibi',
  'sd',
  'profile',
  'face',
  'render',
  'outfit',
  'alt',
  'base',
  'lineart',
  'flat',
  'color',
  'colored',
  'sketch',
  'draft',
]);

function meaningfulFilenameTokens(normalizedFilename: string): string[] {
  return normalizedFilename
    .split(' ')
    .filter((t) => t.length > 0 && !FILENAME_ART_SUFFIXES.has(t));
}

function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;

  const v0 = new Array(b.length + 1).fill(0);
  const v1 = new Array(b.length + 1).fill(0);

  for (let i = 0; i <= b.length; i++) v0[i] = i;

  for (let i = 0; i < a.length; i++) {
    v1[0] = i + 1;
    for (let j = 0; j < b.length; j++) {
      const cost = a[i] === b[j] ? 0 : 1;
      v1[j + 1] = Math.min(v1[j] + 1, v0[j + 1] + 1, v0[j] + cost);
    }
    for (let j = 0; j <= b.length; j++) v0[j] = v1[j];
  }
  return v1[b.length];
}

function scoreOcNameMatch(query: string, ocName: string): number {
  const q = normalizeTextForOcMatch(query);
  const cand = normalizeTextForOcMatch(ocName);
  if (!q || !cand) return 0;
  if (q === cand) return 1;
  if (cand.includes(q) || q.includes(cand)) return 0.95;

  const qWords = q.split(' ').filter(Boolean);
  const cWords = cand.split(' ').filter(Boolean);
  if (qWords.length > 0 && qWords.every((w) => cand.includes(w))) return 0.9;
  if (cWords.length > 0 && cWords.every((w) => q.includes(w))) return 0.85;

  const nameTokens = meaningfulFilenameTokens(q);
  if (nameTokens.length > 0 && nameTokens.every((w) => cand.includes(w))) return 0.92;

  const primaryName = nameTokens[0] ?? qWords[0];
  const primaryOc = cWords[0];
  if (primaryName && primaryOc && primaryName.length >= 2) {
    if (primaryName === primaryOc) return 0.92;
    if (primaryOc.startsWith(primaryName) || primaryName.startsWith(primaryOc)) {
      const minLen = Math.min(primaryName.length, primaryOc.length);
      if (minLen >= 3) return 0.88;
    }
  }

  const dist = levenshteinDistance(q, cand);
  const maxLen = Math.max(q.length, cand.length) || 1;
  return 1 - dist / maxLen;
}

/** Best OC match from gallery item filenames (e.g. "Alcyone Lorelei.png"). */
function suggestOcFromFilenames(
  items: GalleryAdminItem[],
  ocOptions: GalleryOcOption[]
): GalleryOcOption | null {
  const names = items
    .map((i) => i.name?.trim())
    .filter((n): n is string => Boolean(n));
  if (names.length === 0 || ocOptions.length === 0) return null;

  let best: { oc: GalleryOcOption; score: number } | null = null;

  for (const oc of ocOptions) {
    let bestForOc = 0;
    for (const filename of names) {
      bestForOc = Math.max(bestForOc, scoreOcNameMatch(filename, oc.name));
    }
    if (!best || bestForOc > best.score) {
      best = { oc, score: bestForOc };
    }
  }

  if (!best || best.score < 0.75) return null;
  return best.oc;
}

function buildItemsUrl(params: {
  page: number;
  pageSize: number;
  search: string;
  publishedFilter: PublishedFilter;
  ocId: string;
  sort: SortOption;
}) {
  const sp = new URLSearchParams();
  sp.set('limit', String(params.pageSize));
  sp.set('offset', String((params.page - 1) * params.pageSize));
  sp.set('sort', params.sort);
  if (params.search.trim()) sp.set('search', params.search.trim());
  if (params.publishedFilter === 'published') sp.set('publishedFilter', 'published');
  if (params.publishedFilter === 'unpublished') sp.set('publishedFilter', 'unpublished');
  if (params.publishedFilter === 'draft_no_character') {
    sp.set('publishedFilter', 'draft_no_character');
  }
  if (params.ocId) sp.set('ocId', params.ocId);
  return `/api/admin/gallery/items?${sp.toString()}`;
}

export function GalleryAdminClient({ ocs }: GalleryAdminClientProps) {
  const [items, setItems] = useState<GalleryAdminItem[]>([]);
  const [total, setTotal] = useState(0);
  const [stats, setStats] = useState<GalleryStats>({ total: 0, published: 0, unpublished: 0 });
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<number>(GALLERY_ADMIN_PAGE_SIZE);
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [publishedFilter, setPublishedFilter] = useState<PublishedFilter>('all');
  const [ocId, setOcId] = useState('');
  const [sort, setSort] = useState<SortOption>('sort_order');
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [addLinkInput, setAddLinkInput] = useState('');
  const [addingByLink, setAddingByLink] = useState(false);
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [pinnedEditItem, setPinnedEditItem] = useState<GalleryAdminItem | null>(null);
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [bulkOcIds, setBulkOcIds] = useState<string[]>([]);
  const [bulkOcSearch, setBulkOcSearch] = useState('');
  const [bulkTagPanelOpen, setBulkTagPanelOpen] = useState(false);
  const [bulkApplying, setBulkApplying] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [dismissedFilenameSuggestionKey, setDismissedFilenameSuggestionKey] = useState<
    string | null
  >(null);

  const REMOVE_FROM_GALLERY_CONFIRM =
    'Remove from gallery? Files stay in Google Drive but will not show here or on the public site. Future syncs will not bring them back.';

  const pageRef = useRef(page);
  pageRef.current = page;

  const filtersRef = useRef({ search, publishedFilter, ocId, sort, pageSize });
  filtersRef.current = { search, publishedFilter, ocId, sort, pageSize };

  const ocOptions = useMemo(() => [...ocs].sort((a, b) => a.name.localeCompare(b.name)), [ocs]);
  const duplicateOcNames = useMemo(() => buildDuplicateOcNameSet(ocOptions), [ocOptions]);
  const formatOcLabel = useCallback(
    (oc: GalleryOcOption) => formatGalleryOcLabel(oc, duplicateOcNames),
    [duplicateOcNames]
  );
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const selectedItem = useMemo(() => {
    if (!selectedId) return null;
    const fromList = items.find((i) => i.id === selectedId);
    if (fromList) return fromList;
    return pinnedEditItem?.id === selectedId ? pinnedEditItem : null;
  }, [items, selectedId, pinnedEditItem]);

  useEffect(() => {
    if (!selectedId) return;
    const fromList = items.find((i) => i.id === selectedId);
    if (fromList) setPinnedEditItem(fromList);
  }, [items, selectedId]);

  useEffect(() => {
    const t = window.setTimeout(() => {
      const next = searchInput.trim();
      setSearch(next.length >= 2 ? next : '');
      setPage(1);
    }, 300);
    return () => window.clearTimeout(t);
  }, [searchInput]);

  useEffect(() => {
    if (selectionMode && selectedIds.size > 0) {
      setBulkTagPanelOpen(true);
    }
  }, [selectionMode, selectedIds.size]);

  const loadItems = useCallback(async (pageToLoad: number) => {
    setLoading(true);
    let shouldClearLoading = true;
    const f = filtersRef.current;
    try {
      const p = Math.max(1, pageToLoad);
      const res = await fetch(
        buildItemsUrl({
          page: p,
          pageSize: f.pageSize,
          search: f.search,
          publishedFilter: f.publishedFilter,
          ocId: f.ocId,
          sort: f.sort,
        })
      );
      const json = await res.json();
      if (!json.success) {
        setMessage({ type: 'error', text: json.error || 'Failed to load gallery items' });
        setItems([]);
        setTotal(0);
        return;
      }
      const t = typeof json.total === 'number' ? json.total : 0;
      const tp = Math.max(1, Math.ceil(t / f.pageSize));
      const corrected = Math.min(p, tp);
      if (json.stats) setStats(json.stats);
      setTotal(t);
      if (corrected !== p) {
        setPage(corrected);
        shouldClearLoading = false;
        return;
      }
      setItems(json.data ?? []);
    } catch (e) {
      logger.error('GalleryAdmin', 'Load failed', e);
      setMessage({ type: 'error', text: 'Failed to load gallery items' });
      setItems([]);
      setTotal(0);
    } finally {
      if (shouldClearLoading) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadItems(page);
  }, [page, search, publishedFilter, ocId, sort, pageSize, loadItems]);

  const reloadCurrentPage = useCallback(() => loadItems(pageRef.current), [loadItems]);

  const applySavedGalleryItem = useCallback(
    (updated: GalleryAdminItem) => {
      const f = filtersRef.current;
      if (!galleryItemMatchesFilters(updated, f)) {
        setItems((prev) => prev.filter((i) => i.id !== updated.id));
        setTotal((t) => Math.max(0, t - 1));
        setSelectedId((id) => (id === updated.id ? null : id));
        setPinnedEditItem((pinned) => (pinned?.id === updated.id ? null : pinned));
        void loadItems(pageRef.current);
        return;
      }
      setPinnedEditItem(updated);
      setItems((prev) => {
        const idx = prev.findIndex((i) => i.id === updated.id);
        if (idx === -1) return prev;
        const next = [...prev];
        next[idx] = updated;
        return next;
      });
    },
    [loadItems]
  );

  function resetFilters() {
    setSearchInput('');
    setSearch('');
    setPublishedFilter('all');
    setOcId('');
    setSort('sort_order');
    setPage(1);
  }

  const hasActiveFilters =
    search.trim() !== '' || publishedFilter !== 'all' || ocId !== '' || sort !== 'sort_order';

  const pageItemIds = useMemo(() => items.map((i) => i.id), [items]);
  const allOnPageSelected =
    pageItemIds.length > 0 && pageItemIds.every((id) => selectedIds.has(id));

  const filteredBulkOcOptions = useMemo(() => {
    const q = bulkOcSearch.trim().toLowerCase();
    const selected = ocOptions.filter((oc) => bulkOcIds.includes(oc.id));
    const matches = q ? ocOptions.filter((oc) => ocMatchesSearch(oc, q)) : ocOptions;
    const seen = new Set<string>();
    const merged: GalleryOcOption[] = [];
    for (const oc of [...selected, ...matches]) {
      if (seen.has(oc.id)) continue;
      seen.add(oc.id);
      merged.push(oc);
    }
    return merged;
  }, [ocOptions, bulkOcSearch, bulkOcIds]);

  const bulkSelectedOcs = useMemo(
    () => ocOptions.filter((oc) => bulkOcIds.includes(oc.id)),
    [ocOptions, bulkOcIds]
  );

  const bulkSelectedItems = useMemo(
    () => items.filter((i) => selectedIds.has(i.id)),
    [items, selectedIds]
  );

  const filenameSuggestedOc = useMemo(
    () => suggestOcFromFilenames(bulkSelectedItems, ocOptions),
    [bulkSelectedItems, ocOptions]
  );

  const filenameSuggestionKey = useMemo(() => {
    if (!filenameSuggestedOc) return null;
    return `${filenameSuggestedOc.id}:${[...selectedIds].sort().join(',')}`;
  }, [filenameSuggestedOc, selectedIds]);

  const showFilenameSuggestion =
    Boolean(filenameSuggestedOc) &&
    Boolean(filenameSuggestionKey) &&
    !bulkOcIds.includes(filenameSuggestedOc!.id) &&
    dismissedFilenameSuggestionKey !== filenameSuggestionKey;

  function exitSelectionMode() {
    setSelectionMode(false);
    setSelectedIds(new Set());
    setBulkOcIds([]);
    setBulkOcSearch('');
    setBulkTagPanelOpen(false);
    setDismissedFilenameSuggestionKey(null);
  }

  function toggleItemSelection(itemId: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(itemId)) next.delete(itemId);
      else next.add(itemId);
      return next;
    });
  }

  function toggleSelectAllOnPage() {
    if (allOnPageSelected) {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const id of pageItemIds) next.delete(id);
        return next;
      });
    } else {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const id of pageItemIds) next.add(id);
        return next;
      });
    }
  }

  async function applyBulkOcTag(mode: 'add' | 'remove' | 'replace') {
    if (selectedIds.size === 0 || bulkOcIds.length === 0) return;

    const modeLabel =
      mode === 'add' ? 'add' : mode === 'remove' ? 'remove' : 'replace with only';
    const ocNames = bulkOcIds
      .map((id) => {
        const oc = ocOptions.find((o) => o.id === id);
        return oc ? formatOcLabel(oc) : null;
      })
      .filter(Boolean)
      .join(', ');

    if (
      mode === 'replace' &&
      !window.confirm(
        `Replace character links on ${selectedIds.size} image(s) with only: ${ocNames}? Existing links on those images will be cleared.`
      )
    ) {
      return;
    }

    setBulkApplying(true);
    setMessage(null);
    try {
      const res = await fetch('/api/admin/gallery/items/bulk-oc-tag', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          itemIds: [...selectedIds],
          ocIds: bulkOcIds,
          mode,
        }),
      });
      const json = await res.json();
      if (!json.success) {
        setMessage({ type: 'error', text: json.error || 'Bulk tag failed' });
        return;
      }
      const count = json.data?.itemCount ?? selectedIds.size;
      const profileNote = formatAutoProfileImageNote(
        json.profileImagesSet as AutoProfileImageResult[] | undefined
      );
      setMessage({
        type: 'success',
        text:
          mode === 'remove'
            ? `Updated character links on ${count} image(s) (${modeLabel}: ${ocNames}).`
            : `Updated character links on ${count} image(s) (${modeLabel}: ${ocNames}). Images were published for the public site.${profileNote}`,
      });
      setBulkTagPanelOpen(true);
      await reloadCurrentPage();
    } catch (e) {
      logger.error('GalleryAdmin', 'Bulk tag failed', e);
      setMessage({ type: 'error', text: 'Bulk tag request failed' });
    } finally {
      setBulkApplying(false);
    }
  }

  async function removeFromGallery(itemIds: string[], options?: { closeEditor?: boolean }) {
    if (itemIds.length === 0) return;

    const countLabel = itemIds.length === 1 ? 'this image' : `${itemIds.length} images`;
    if (!window.confirm(`${REMOVE_FROM_GALLERY_CONFIRM}\n\nRemove ${countLabel}?`)) {
      return;
    }

    setRemoving(true);
    setMessage(null);
    try {
      const res = await fetch(
        itemIds.length === 1
          ? `/api/admin/gallery/items/${itemIds[0]}`
          : '/api/admin/gallery/items/bulk-remove',
        {
          method: itemIds.length === 1 ? 'DELETE' : 'POST',
          headers: itemIds.length === 1 ? undefined : { 'Content-Type': 'application/json' },
          body:
            itemIds.length === 1 ? undefined : JSON.stringify({ itemIds }),
        }
      );
      const json = await res.json();
      if (!json.success) {
        setMessage({ type: 'error', text: json.error || 'Failed to remove from gallery' });
        return;
      }
      const removed = json.data?.removed ?? itemIds.length;
      setMessage({
        type: 'success',
        text:
          removed === 1
            ? 'Removed from gallery. It will not reappear on sync.'
            : `Removed ${removed} image(s) from gallery. They will not reappear on sync.`,
      });
      if (options?.closeEditor) {
        setSelectedId(null);
        setPinnedEditItem(null);
      }
      if (selectionMode) {
        setSelectedIds(new Set());
      }
      await reloadCurrentPage();
    } catch (e) {
      logger.error('GalleryAdmin', 'Remove failed', e);
      setMessage({ type: 'error', text: 'Failed to remove from gallery' });
    } finally {
      setRemoving(false);
    }
  }

  async function addByLink() {
    const raw = addLinkInput.trim();
    if (!raw) return;

    setAddingByLink(true);
    setMessage(null);
    try {
      const res = await fetch('/api/admin/gallery/items/add-by-link', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ urls: raw }),
      });
      const json = await res.json();
      const added = (json.data?.added ?? []) as GalleryAdminItem[];
      const existing = (json.data?.existing ?? []) as { id: string }[];
      const failed = (json.data?.failed ?? []) as { input: string; error: string }[];

      if (!json.success && added.length === 0 && existing.length === 0) {
        const failHint =
          failed.length > 0 ? failed.map((f) => f.error).join(' ') : json.error || 'Could not add link.';
        setMessage({ type: 'error', text: failHint });
        return;
      }

      const parts: string[] = [];
      if (added.length > 0) {
        parts.push(
          `Added ${added.length} image${added.length === 1 ? '' : 's'} (draft — link characters to publish).`
        );
      }
      if (existing.length > 0) {
        parts.push(
          `${existing.length} already in the gallery${added.length > 0 ? '' : ''}.`
        );
      }
      if (failed.length > 0) {
        parts.push(`${failed.length} link${failed.length === 1 ? '' : 's'} skipped (invalid or failed).`);
      }
      setMessage({ type: 'success', text: parts.join(' ') });
      setAddLinkInput('');
      await loadItems(pageRef.current);
      const openId = added[0]?.id ?? existing[0]?.id;
      if (openId) {
        setSelectedId(openId);
        setPinnedEditItem(added[0] ?? null);
      }
    } catch (e) {
      logger.error('GalleryAdmin', 'Add by link failed', e);
      setMessage({ type: 'error', text: 'Add by link request failed' });
    } finally {
      setAddingByLink(false);
    }
  }

  async function runSync() {
    setSyncing(true);
    setMessage(null);
    try {
      const res = await fetch('/api/admin/gallery/sync', { method: 'POST' });
      const json = await res.json();
      if (!json.success) {
        const errDetail =
          Array.isArray(json.errors) && json.errors.length > 0
            ? json.errors.join('; ')
            : 'Sync completed with issues';
        setMessage({
          type: 'error',
          text: `${errDetail} (${json.synced ?? 0} files touched).`,
        });
      } else {
        const removed = json.removed ?? 0;
        const removedNote =
          removed > 0
            ? ` Removed ${removed} item(s) from old or deleted folders.`
            : '';
        setMessage({
          type: 'success',
          text: `Synced ${json.synced ?? 0} image(s) from ${json.folders ?? 0} configured folder(s).${removedNote}`,
        });
      }
      await loadItems(pageRef.current);
    } catch (e) {
      logger.error('GalleryAdmin', 'Sync failed', e);
      setMessage({ type: 'error', text: 'Sync request failed' });
    } finally {
      setSyncing(false);
    }
  }

  const showBulkBar = selectionMode && bulkTagPanelOpen;

  function handleBulkOcSearchChange(value: string) {
    setBulkOcSearch(value);
  }

  return (
    <>
      <div className="space-y-6 min-w-0">
      <section className="rounded-lg border border-gray-700/80 bg-gray-800/30 p-4 sm:p-5 space-y-4">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
          <p className="text-gray-400 text-sm max-w-2xl leading-relaxed">
            Pull images only from the Drive folders listed in Site Settings (including nested subfolders).
            Sync removes gallery rows from folders no longer in settings or files deleted from Drive.
            Use &quot;Remove from gallery&quot; on images you do not want — they stay on Drive but will not
            sync back in. New files stay unpublished until you enable them. Share folders with your Google
            service account email (Viewer).
          </p>
          <button
            type="button"
            disabled={syncing}
            onClick={() => void runSync()}
            className="shrink-0 px-4 py-2 rounded-md bg-purple-600 hover:bg-purple-700 disabled:opacity-50 text-white text-sm font-medium"
          >
            {syncing ? 'Syncing…' : 'Sync from Google Drive'}
          </button>
        </div>

        <details className="rounded-md border border-gray-700/80 bg-gray-900/40 px-4 py-3 group">
          <summary className="text-sm font-medium text-gray-200 cursor-pointer list-none flex items-center justify-between gap-2">
            <span>Add by Google Drive link</span>
            <span className="text-gray-500 text-xs group-open:rotate-180 transition-transform" aria-hidden>
              ▼
            </span>
          </summary>
          <div className="mt-3 space-y-3 pt-3 border-t border-gray-700/60">
            <p className="text-xs text-gray-500 leading-relaxed">
              Paste a file&apos;s share link or file ID (one per line). The file must be shared with your
              Google service account (Viewer), same as folder sync. New items start as drafts.
            </p>
            <textarea
              value={addLinkInput}
              onChange={(e) => setAddLinkInput(e.target.value)}
              placeholder={
                'https://drive.google.com/file/d/…/view\nhttps://drive.google.com/open?id=…'
              }
              rows={3}
              className="w-full px-3 py-2 text-sm bg-gray-950 border border-gray-600 rounded-md text-gray-100 placeholder-gray-600 font-mono resize-y min-h-18"
            />
            <button
              type="button"
              disabled={addingByLink || !addLinkInput.trim()}
              onClick={() => void addByLink()}
              className="px-4 py-2 rounded-md border border-gray-600 bg-gray-800 text-gray-100 hover:bg-gray-700 disabled:opacity-50 text-sm font-medium"
            >
              {addingByLink ? 'Adding…' : 'Add to gallery'}
            </button>
          </div>
        </details>

        <div className="grid grid-cols-3 gap-3">
          <StatPill label="Total" value={stats.total} />
          <StatPill label="Live" value={stats.published} accent="green" />
          <StatPill label="Draft" value={stats.unpublished} accent="amber" />
        </div>
      </section>

      {message && (
        <div
          className={`p-3 rounded border text-sm ${
            message.type === 'success'
              ? 'bg-green-900/30 border-green-700 text-green-200'
              : 'bg-red-900/30 border-red-700 text-red-200'
          }`}
        >
          {message.text}
        </div>
      )}

      <section className="rounded-lg border border-gray-700/80 bg-gray-800/30 p-4 space-y-4 sticky top-0 z-20 backdrop-blur-xs bg-gray-900/95">
        <input
          type="search"
          value={searchInput}
          onChange={(e) => setSearchInput(e.target.value)}
          placeholder="Search (2+ chars): filename, tags, or character (naho → ItsNahochan)…"
          className="w-full px-4 py-2.5 bg-gray-900/90 border border-gray-600/70 rounded-md text-gray-100 placeholder-gray-500 text-sm focus:outline-hidden focus:ring-2 focus:ring-purple-500 focus:border-transparent"
          aria-label="Search gallery items"
        />

        <div className="flex flex-wrap gap-3 items-center">
          <FilterSelect
            label="Status"
            value={publishedFilter}
            onChange={(v) => {
              setPublishedFilter(v as PublishedFilter);
              setPage(1);
            }}
            options={[
              { value: 'all', label: 'All (live & draft)' },
              { value: 'published', label: 'Live only' },
              { value: 'unpublished', label: 'Draft only' },
              { value: 'draft_no_character', label: 'Draft, no character' },
            ]}
          />
          <FilterSelect
            label="Character"
            value={ocId}
            onChange={(v) => {
              setOcId(v);
              setPage(1);
            }}
            options={[
              { value: '', label: 'Any character' },
              ...ocOptions.map((oc) => ({ value: oc.id, label: formatOcLabel(oc) })),
            ]}
          />
          <FilterSelect
            label="Sort"
            value={sort}
            onChange={(v) => {
              setSort(v as SortOption);
              setPage(1);
            }}
            options={[
              { value: 'sort_order', label: 'Sort order' },
              { value: 'name', label: 'Character name' },
              { value: 'created', label: 'Newest' },
              { value: 'updated', label: 'Recently updated' },
              { value: 'live_first', label: 'Live first' },
              { value: 'draft_first', label: 'Draft first' },
            ]}
          />
          <FilterSelect
            label="Per page"
            value={String(pageSize)}
            onChange={(v) => {
              setPageSize(Number(v));
              setPage(1);
            }}
            options={GALLERY_ADMIN_PAGE_SIZES.map((n) => ({ value: String(n), label: String(n) }))}
          />
          {hasActiveFilters ? (
            <button
              type="button"
              onClick={resetFilters}
              className="text-sm text-purple-300 hover:text-purple-200 underline-offset-2 hover:underline"
            >
              Clear filters
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => {
              if (selectionMode) exitSelectionMode();
              else {
                setSelectedId(null);
                setSelectionMode(true);
                setBulkTagPanelOpen(true);
              }
            }}
            className={`text-sm px-3 py-1.5 rounded-md border transition-colors ${
              selectionMode
                ? 'border-purple-500 bg-purple-900/40 text-purple-200'
                : 'border-gray-600 bg-gray-800 text-gray-300 hover:bg-gray-700'
            }`}
          >
            {selectionMode ? 'Cancel select' : 'Select images'}
          </button>
          <span className="text-sm text-gray-500 ml-auto">
            {loading ? 'Loading…' : `${total.toLocaleString()} match${total === 1 ? '' : 'es'}`}
          </span>
        </div>

        {selectionMode && items.length > 0 ? (
          <div className="flex flex-wrap items-center gap-3 pt-1 border-t border-gray-700/60">
            <label className="flex items-center gap-2 text-sm text-gray-300 cursor-pointer">
              <input
                type="checkbox"
                checked={allOnPageSelected}
                onChange={toggleSelectAllOnPage}
                className="rounded-sm border-gray-600 bg-gray-700 text-purple-600"
              />
              Select all on this page ({pageItemIds.length})
            </label>
            {selectedIds.size > 0 ? (
              <button
                type="button"
                onClick={() => setSelectedIds(new Set())}
                className="text-sm text-gray-400 hover:text-gray-200 underline-offset-2 hover:underline"
              >
                Clear selection
              </button>
            ) : null}
            {selectedIds.size > 0 && !bulkTagPanelOpen ? (
              <button
                type="button"
                onClick={() => setBulkTagPanelOpen(true)}
                className="text-sm px-3 py-1.5 rounded-md border border-purple-500/60 bg-purple-900/30 text-purple-200 hover:bg-purple-900/50"
              >
                Tag selected
              </button>
            ) : null}
            <span className="text-sm text-purple-300 ml-auto">{selectedIds.size} selected</span>
          </div>
        ) : null}
      </section>

      {loading && items.length === 0 ? (
        <div className="text-gray-400 text-sm py-12 text-center">Loading gallery items…</div>
      ) : stats.total === 0 ? (
        <div className="text-gray-400 text-sm rounded-lg border border-gray-700/80 bg-gray-800/20 p-8 text-center">
          No items yet. Run sync after sharing folders with the service account and setting{' '}
          <code className="text-purple-300">GOOGLE_SERVICE_ACCOUNT_JSON</code>,{' '}
          <code className="text-purple-300">GOOGLE_SERVICE_ACCOUNT_JSON_PATH</code>, or{' '}
          <code className="text-purple-300">GOOGLE_APPLICATION_CREDENTIALS</code>.
        </div>
      ) : total === 0 ? (
        <div className="text-gray-400 text-sm rounded-lg border border-gray-700/80 bg-gray-800/20 p-8 text-center">
          No items match your filters.{' '}
          <button type="button" onClick={resetFilters} className="text-purple-300 hover:underline">
            Clear filters
          </button>
        </div>
      ) : (
        <>
          <GalleryAdminPaginationBar
            page={page}
            totalPages={totalPages}
            total={total}
            pageSize={pageSize}
            loading={loading}
            onPageChange={setPage}
          />
          <div
            className={`grid gap-3 grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 ${
              loading ? 'opacity-60 pointer-events-none' : ''
            }`}
          >
            {items.map((item) => (
              <GalleryAdminTile
                key={item.id}
                item={item}
                selectionMode={selectionMode}
                selected={
                  selectionMode ? selectedIds.has(item.id) : selectedId === item.id
                }
                onSelect={() => {
                  if (selectionMode) toggleItemSelection(item.id);
                  else {
                    setSelectedId(item.id);
                    setPinnedEditItem(item);
                  }
                }}
                onRemove={() => void removeFromGallery([item.id])}
                removing={removing}
              />
            ))}
          </div>
          <GalleryAdminPaginationBar
            page={page}
            totalPages={totalPages}
            total={total}
            pageSize={pageSize}
            loading={loading}
            onPageChange={setPage}
          />
        </>
      )}

      {selectedId && selectedItem && !selectionMode ? (
        <GalleryAdminEditDrawer
          item={selectedItem}
          ocOptions={ocOptions}
          formatOcLabel={formatOcLabel}
          onClose={() => {
            setSelectedId(null);
            setPinnedEditItem(null);
          }}
          onSaved={async (updated) => {
            if (updated) {
              applySavedGalleryItem(updated);
              return;
            }
            await reloadCurrentPage();
          }}
          onRemove={() => void removeFromGallery([selectedItem.id], { closeEditor: true })}
          removing={removing}
        />
      ) : null}
      </div>

      {showBulkBar ? (
        <GalleryBulkOcTagBar
          selectedCount={selectedIds.size}
          ocOptions={filteredBulkOcOptions}
          formatOcLabel={formatOcLabel}
          selectedOcs={bulkSelectedOcs}
          bulkOcSearch={bulkOcSearch}
          onBulkOcSearchChange={handleBulkOcSearchChange}
          bulkOcIds={bulkOcIds}
          onToggleOc={(ocId) => {
            setBulkOcIds((prev) =>
              prev.includes(ocId) ? prev.filter((id) => id !== ocId) : [...prev, ocId]
            );
          }}
          onClearOcSelection={() => setBulkOcIds([])}
          onClose={() => setBulkTagPanelOpen(false)}
          applying={bulkApplying}
          onAdd={() => void applyBulkOcTag('add')}
          onRemoveOcLinks={() => void applyBulkOcTag('remove')}
          onRemoveFromGallery={() => void removeFromGallery([...selectedIds])}
          removingFromGallery={removing}
          suggestedOc={showFilenameSuggestion ? filenameSuggestedOc : null}
          onAcceptSuggestion={() => {
            if (!filenameSuggestedOc) return;
            setBulkOcIds((prev) =>
              prev.includes(filenameSuggestedOc.id) ? prev : [...prev, filenameSuggestedOc.id]
            );
          }}
          onDismissSuggestion={() => {
            if (filenameSuggestionKey) setDismissedFilenameSuggestionKey(filenameSuggestionKey);
          }}
        />
      ) : null}
    </>
  );
}

function StatPill({
  label,
  value,
  accent,
}: {
  label: string;
  value: number;
  accent?: 'green' | 'amber';
}) {
  const accentClass =
    accent === 'green'
      ? 'text-green-300'
      : accent === 'amber'
        ? 'text-amber-300'
        : 'text-gray-100';
  return (
    <div className="rounded-md bg-gray-900/60 border border-gray-700/60 px-3 py-2.5 text-center">
      <div className={`text-xl font-semibold tabular-nums ${accentClass}`}>{value.toLocaleString()}</div>
      <div className="text-xs text-gray-500 mt-0.5">{label}</div>
    </div>
  );
}

function FilterSelect({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: { value: string; label: string }[];
}) {
  return (
    <div className="flex items-center gap-2 min-w-0">
      <label className="text-xs text-gray-500 whitespace-nowrap">{label}</label>
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="max-w-44 px-2.5 py-1.5 bg-gray-900/90 border border-gray-600/70 rounded-md text-gray-100 text-sm focus:outline-hidden focus:ring-2 focus:ring-purple-500 truncate"
      >
        {options.map((opt) => (
          <option key={opt.value || '__empty'} value={opt.value}>
            {opt.label}
          </option>
        ))}
      </select>
    </div>
  );
}

function GalleryAdminPaginationBar({
  page,
  totalPages,
  total,
  pageSize,
  loading,
  onPageChange,
}: {
  page: number;
  totalPages: number;
  total: number;
  pageSize: number;
  loading: boolean;
  onPageChange: (page: number) => void;
}) {
  const [jumpInput, setJumpInput] = useState(String(page));

  useEffect(() => {
    setJumpInput(String(page));
  }, [page]);

  function goToJump() {
    const n = parseInt(jumpInput, 10);
    if (!Number.isFinite(n)) return;
    onPageChange(Math.min(Math.max(1, n), totalPages));
  }

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 text-sm text-gray-400">
      <span>
        Showing {(page - 1) * pageSize + 1}–{Math.min(page * pageSize, total)} of {total.toLocaleString()}
        {totalPages > 1 ? ` · page ${page} of ${totalPages.toLocaleString()}` : ''}
      </span>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={page <= 1 || loading}
          onClick={() => onPageChange(1)}
          className="px-2.5 py-1.5 rounded-md border border-gray-600 bg-gray-800 text-gray-200 disabled:opacity-40 hover:bg-gray-700"
          title="First page"
        >
          «
        </button>
        <button
          type="button"
          disabled={page <= 1 || loading}
          onClick={() => onPageChange(page - 1)}
          className="px-3 py-1.5 rounded-md border border-gray-600 bg-gray-800 text-gray-200 disabled:opacity-40 hover:bg-gray-700"
        >
          Previous
        </button>
        <div className="flex items-center gap-1.5">
          <input
            type="number"
            min={1}
            max={totalPages}
            value={jumpInput}
            onChange={(e) => setJumpInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') goToJump();
            }}
            className="w-14 px-2 py-1.5 text-center rounded-md border border-gray-600 bg-gray-900 text-gray-100 text-sm"
            aria-label="Page number"
          />
          <button
            type="button"
            disabled={loading}
            onClick={goToJump}
            className="px-2 py-1.5 rounded-md border border-gray-600 bg-gray-800 text-gray-300 hover:bg-gray-700 disabled:opacity-40"
          >
            Go
          </button>
        </div>
        <button
          type="button"
          disabled={page >= totalPages || loading}
          onClick={() => onPageChange(page + 1)}
          className="px-3 py-1.5 rounded-md border border-gray-600 bg-gray-800 text-gray-200 disabled:opacity-40 hover:bg-gray-700"
        >
          Next
        </button>
        <button
          type="button"
          disabled={page >= totalPages || loading}
          onClick={() => onPageChange(totalPages)}
          className="px-2.5 py-1.5 rounded-md border border-gray-600 bg-gray-800 text-gray-200 disabled:opacity-40 hover:bg-gray-700"
          title="Last page"
        >
          »
        </button>
      </div>
    </div>
  );
}

function GalleryBulkOcTagBar({
  selectedCount,
  ocOptions,
  formatOcLabel,
  selectedOcs,
  bulkOcSearch,
  onBulkOcSearchChange,
  bulkOcIds,
  onToggleOc,
  onClearOcSelection,
  onClose,
  applying,
  onAdd,
  onRemoveOcLinks,
  onRemoveFromGallery,
  removingFromGallery,
  suggestedOc,
  onAcceptSuggestion,
  onDismissSuggestion,
}: {
  selectedCount: number;
  ocOptions: GalleryOcOption[];
  formatOcLabel: (oc: GalleryOcOption) => string;
  selectedOcs: GalleryOcOption[];
  bulkOcSearch: string;
  onBulkOcSearchChange: (value: string) => void;
  bulkOcIds: string[];
  onToggleOc: (ocId: string) => void;
  onClearOcSelection: () => void;
  onClose: () => void;
  applying: boolean;
  onAdd: () => void;
  onRemoveOcLinks: () => void;
  onRemoveFromGallery: () => void;
  removingFromGallery: boolean;
  suggestedOc: GalleryOcOption | null;
  onAcceptSuggestion: () => void;
  onDismissSuggestion: () => void;
}) {
  const canApply = bulkOcIds.length > 0 && !applying;
  const hasSearch = bulkOcSearch.trim().length > 0;

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <aside
      className="fixed inset-y-0 right-0 z-50 flex w-80 max-w-[100vw] flex-col overflow-hidden border-l border-gray-700 bg-gray-900 shadow-2xl"
      aria-label="Bulk character tagging"
    >
      <div className="flex shrink-0 items-center justify-between gap-3 border-b border-gray-700 px-4 py-3">
        <div className="min-w-0">
          <h2 className="text-base font-semibold text-gray-100">Tag images</h2>
          <p className="text-xs text-gray-500 mt-0.5">
            {selectedCount} selected — scroll the gallery to add more
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="shrink-0 p-1.5 rounded-md text-gray-400 hover:text-gray-200 hover:bg-gray-800"
          aria-label="Close"
        >
          <span className="text-xl leading-none" aria-hidden>
            ×
          </span>
        </button>
      </div>
      <div className="flex flex-1 min-h-0 flex-col gap-3 overflow-hidden px-4 py-4">
        <p className="shrink-0 text-xs text-gray-400 leading-relaxed">
          Pick one or more characters, then apply. Search narrows the list; your picks stay selected.
        </p>
        {suggestedOc ? (
          <div className="shrink-0 rounded-md border border-purple-500/50 bg-purple-950/40 p-3 space-y-2">
            <p className="text-xs text-purple-200 leading-relaxed">
              Suggested from filename{selectedCount === 1 ? '' : 's'}:{' '}
              <span className="font-medium text-purple-100">{formatOcLabel(suggestedOc)}</span>
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={onAcceptSuggestion}
                className="flex-1 px-3 py-1.5 text-xs rounded-md bg-purple-600 hover:bg-purple-500 text-white font-medium"
              >
                Use suggestion
              </button>
              <button
                type="button"
                onClick={onDismissSuggestion}
                className="px-3 py-1.5 text-xs rounded-md border border-gray-600 text-gray-300 hover:bg-gray-800"
              >
                Dismiss
              </button>
            </div>
          </div>
        ) : null}
        <input
          type="search"
          value={bulkOcSearch}
          onChange={(e) => onBulkOcSearchChange(e.target.value)}
          placeholder="Search characters…"
          className="shrink-0 w-full px-3 py-2 text-sm bg-gray-900 border border-gray-500 rounded-md text-gray-50 placeholder-gray-400 focus:outline-hidden focus:ring-2 focus:ring-purple-500"
        />
        {selectedOcs.length > 0 ? (
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <span className="text-xs text-gray-500 w-full">To tag:</span>
            {selectedOcs.map((oc) => (
              <span
                key={oc.id}
                className="inline-flex items-center gap-1 text-xs px-2 py-1 rounded-full bg-purple-900/60 text-purple-100 ring-1 ring-purple-500/40"
              >
                {formatOcLabel(oc)}
                <button
                  type="button"
                  onClick={() => onToggleOc(oc.id)}
                  className="text-purple-300 hover:text-white leading-none"
                  aria-label={`Remove ${formatOcLabel(oc)}`}
                >
                  ×
                </button>
              </span>
            ))}
            <button
              type="button"
              onClick={onClearOcSelection}
              className="text-xs text-gray-400 hover:text-gray-200 underline-offset-2 hover:underline"
            >
              Clear
            </button>
          </div>
        ) : null}
        <div
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain rounded-md border border-gray-500 bg-gray-900/80 p-2 space-y-0.5"
          onClick={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
        >
          {ocOptions.length === 0 ? (
            <p className="text-sm text-gray-400 px-2 py-2">
              {hasSearch ? 'No characters match.' : 'No characters found.'}
            </p>
          ) : (
            ocOptions.map((oc) => (
              <label
                key={oc.id}
                className={`flex items-center gap-2.5 text-sm py-1.5 px-2 rounded-md cursor-pointer hover:bg-gray-800 ${
                  bulkOcIds.includes(oc.id)
                    ? 'text-white bg-purple-900/50 ring-1 ring-purple-500/40'
                    : 'text-gray-200'
                }`}
                onClick={(e) => e.stopPropagation()}
              >
                <input
                  type="checkbox"
                  checked={bulkOcIds.includes(oc.id)}
                  onChange={() => onToggleOc(oc.id)}
                  onClick={(e) => e.stopPropagation()}
                  className="rounded-sm border-gray-500 bg-gray-800 text-purple-500 shrink-0"
                />
                <span className="truncate">{formatOcLabel(oc)}</span>
              </label>
            ))
          )}
        </div>
      </div>
      <div className="shrink-0 z-20 space-y-2 border-t border-gray-700 bg-gray-950 px-4 pt-3 pb-[max(1.25rem,env(safe-area-inset-bottom))] shadow-[0_-8px_24px_rgba(0,0,0,0.55)]">
        <button
          type="button"
          disabled={!canApply}
          onClick={onAdd}
          className="w-full px-4 py-2 text-sm rounded-md bg-purple-600 hover:bg-purple-500 text-white disabled:opacity-50 font-medium"
        >
          {applying ? 'Applying…' : 'Add to selected'}
        </button>
        <button
          type="button"
          disabled={!canApply}
          onClick={onRemoveOcLinks}
          className="w-full px-4 py-2 text-sm rounded-md border border-red-500/60 bg-red-950/80 text-red-100 hover:bg-red-900/70 hover:border-red-400/70 disabled:opacity-50 font-medium"
        >
          Remove character links
        </button>
        <button
          type="button"
          disabled={removingFromGallery || applying}
          onClick={onRemoveFromGallery}
          className="w-full px-4 py-2 text-sm rounded-md border border-red-700/70 bg-red-950 text-red-200 hover:bg-red-900 disabled:opacity-50 font-medium"
        >
          {removingFromGallery ? 'Removing…' : 'Remove from gallery'}
        </button>
        <p className="text-[11px] text-gray-500 leading-relaxed">
          Removes selected images from admin and public gallery. Files stay on Drive; sync will not
          bring them back.
        </p>
      </div>
    </aside>
  );
}

function GalleryAdminTile({
  item,
  selectionMode,
  selected,
  onSelect,
  onRemove,
  removing,
}: {
  item: GalleryAdminItem;
  selectionMode: boolean;
  selected: boolean;
  onSelect: () => void;
  onRemove: () => void;
  removing?: boolean;
}) {
  const src = convertGoogleDriveUrl(driveFileViewUrl(item.drive_file_id));
  const linkedOcs = (item.gallery_item_ocs ?? [])
    .map((r) => r.oc?.name)
    .filter(Boolean) as string[];
  const tags = item.tags ?? [];
  const displayName = item.name || item.drive_file_id;

  return (
    <div
      className={`group text-left rounded-lg border overflow-hidden transition-all ${
        selected
          ? selectionMode
            ? 'border-purple-400 ring-2 ring-purple-400/60 bg-purple-950/20'
            : 'border-purple-500 ring-1 ring-purple-500/50'
          : 'border-gray-700/80 hover:border-gray-500 bg-gray-800/40'
      }`}
    >
      <div className="aspect-square bg-gray-950 relative">
        <button
          type="button"
          onClick={onSelect}
          className="absolute inset-0 w-full h-full focus:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-purple-500"
        >
          <GoogleDriveImage
            src={src}
            alt={displayName}
            className="w-full h-full object-cover"
          />
        </button>
        {selectionMode ? (
          <span
            className={`pointer-events-none absolute top-1.5 left-1.5 flex h-5 w-5 items-center justify-center rounded border text-[10px] font-bold ${
              selected
                ? 'bg-purple-600 border-purple-400 text-white'
                : 'bg-gray-900/90 border-gray-500 text-transparent'
            }`}
            aria-hidden
          >
            ✓
          </span>
        ) : null}
        <div className="pointer-events-none absolute top-1.5 right-1.5 flex flex-col items-end gap-1">
          {item.is_nsfw ? (
            <span className="text-[10px] font-semibold uppercase tracking-wide px-1.5 py-0.5 rounded-sm bg-red-950/90 text-red-200 border border-red-700/50">
              NSFW
            </span>
          ) : null}
          <span
            className={`text-[10px] font-medium px-1.5 py-0.5 rounded ${
              item.published
                ? 'bg-green-900/90 text-green-200 border border-green-700/50'
                : 'bg-gray-900/90 text-gray-400 border border-gray-600/50'
            }`}
          >
            {item.published ? 'Live' : 'Draft'}
          </span>
        </div>
        <button
          type="button"
          disabled={removing}
          onClick={(e) => {
            e.stopPropagation();
            onRemove();
          }}
          className="absolute bottom-1 left-1 z-10 flex h-5 w-5 items-center justify-center rounded-full bg-gray-900/95 border border-gray-600/80 text-gray-300 text-sm leading-none shadow-xs hover:bg-red-950 hover:border-red-600/80 hover:text-red-100 focus:outline-hidden focus-visible:ring-2 focus-visible:ring-red-500 disabled:opacity-40"
          aria-label="Remove from gallery"
          title="Remove from gallery"
        >
          ×
        </button>
      </div>
      <button
        type="button"
        onClick={onSelect}
        className="w-full p-2 space-y-1 text-left focus:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-purple-500"
      >
        <div className="text-xs text-gray-200 font-medium truncate" title={displayName}>
          {displayName}
        </div>
        {tags.length > 0 ? (
          <div className="flex flex-wrap gap-1">
            {tags.slice(0, 2).map((tag) => (
              <span
                key={tag}
                className="text-[10px] px-1 py-0.5 rounded-sm bg-gray-900/80 text-gray-400 border border-gray-700/60 truncate max-w-full"
              >
                {tag}
              </span>
            ))}
            {tags.length > 2 ? (
              <span className="text-[10px] text-gray-500">+{tags.length - 2}</span>
            ) : null}
          </div>
        ) : null}
        {linkedOcs.length > 0 ? (
          <div className="text-[10px] text-gray-500 truncate" title={linkedOcs.join(', ')}>
            {linkedOcs.slice(0, 2).join(', ')}
            {linkedOcs.length > 2 ? ` +${linkedOcs.length - 2}` : ''}
          </div>
        ) : null}
      </button>
    </div>
  );
}

function GalleryEditSection({
  step,
  title,
  description,
  accent = 'gray',
  children,
}: {
  step: number;
  title: string;
  description: string;
  accent?: 'gray' | 'green' | 'purple';
  children: ReactNode;
}) {
  const accentStyles =
    accent === 'green'
      ? 'border-green-700/50 bg-green-950/15'
      : accent === 'purple'
        ? 'border-purple-700/50 bg-purple-950/15'
        : 'border-gray-600/70 bg-gray-800/30';
  const stepStyles =
    accent === 'green'
      ? 'bg-green-900/60 text-green-200'
      : accent === 'purple'
        ? 'bg-purple-900/60 text-purple-200'
        : 'bg-gray-700 text-gray-200';

  return (
    <section className={`rounded-xl border p-4 sm:p-5 space-y-4 ${accentStyles}`}>
      <div className="flex gap-3">
        <span
          className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-sm font-semibold ${stepStyles}`}
        >
          {step}
        </span>
        <div className="min-w-0 pt-0.5">
          <h3 className="text-base font-semibold text-gray-100">{title}</h3>
          <p className="text-sm text-gray-400 mt-1 leading-relaxed">{description}</p>
        </div>
      </div>
      <div className="space-y-3">{children}</div>
    </section>
  );
}

function GalleryAdminEditDrawer({
  item,
  ocOptions,
  formatOcLabel,
  onClose,
  onSaved,
  onRemove,
  removing,
}: {
  item: GalleryAdminItem;
  ocOptions: GalleryOcOption[];
  formatOcLabel: (oc: GalleryOcOption) => string;
  onClose: () => void;
  onSaved: (updated?: GalleryAdminItem) => Promise<void>;
  onRemove: () => void;
  removing: boolean;
}) {
  const [published, setPublished] = useState(item.published);
  const [isNsfw, setIsNsfw] = useState(Boolean(item.is_nsfw));
  const [tagsStr, setTagsStr] = useState(tagsToString(item.tags));
  const [sortOrder, setSortOrder] = useState(String(item.sort_order ?? 0));
  const [selectedOcIds, setSelectedOcIds] = useState<string[]>(() =>
    (item.gallery_item_ocs ?? []).map((r) => r.oc_id)
  );
  const [ocSearch, setOcSearch] = useState('');
  const [dismissedFilenameSuggestion, setDismissedFilenameSuggestion] = useState(false);
  const [ocImageUrlOverrides, setOcImageUrlOverrides] = useState<Record<string, string | null>>({});
  const [saving, setSaving] = useState(false);
  const [settingMainImageFor, setSettingMainImageFor] = useState<string | null>(null);
  const [localMessage, setLocalMessage] = useState<string | null>(null);
  const [imageLightbox, setImageLightbox] = useState(false);

  const src = convertGoogleDriveUrl(driveFileViewUrl(item.drive_file_id));

  useEffect(() => {
    setOcSearch('');
    setDismissedFilenameSuggestion(false);
    setOcImageUrlOverrides({});
    setLocalMessage(null);
    setImageLightbox(false);
  }, [item.id]);

  useEffect(() => {
    setPublished(item.published);
    setIsNsfw(Boolean(item.is_nsfw));
    setTagsStr(tagsToString(item.tags));
    setSortOrder(String(item.sort_order ?? 0));
    setSelectedOcIds((item.gallery_item_ocs ?? []).map((r) => r.oc_id));
  }, [
    item.id,
    item.published,
    item.is_nsfw,
    item.tags,
    item.sort_order,
    item.gallery_item_ocs,
  ]);

  const filenameSuggestedOc = useMemo(
    () => suggestOcFromFilenames([item], ocOptions),
    [item, ocOptions]
  );

  const showFilenameSuggestion =
    Boolean(filenameSuggestedOc) &&
    !selectedOcIds.includes(filenameSuggestedOc!.id) &&
    !dismissedFilenameSuggestion;

  const initialOcIds = useMemo(
    () => [...(item.gallery_item_ocs ?? []).map((r) => r.oc_id)].sort(),
    [item.gallery_item_ocs]
  );

  const filteredOcOptions = useMemo(() => {
    const q = ocSearch.trim().toLowerCase();
    if (!q) return ocOptions;
    return ocOptions.filter((oc) => ocMatchesSearch(oc, q));
  }, [ocOptions, ocSearch]);

  const linkedProfileOcs = useMemo(() => {
    return selectedOcIds
      .map((id) => ocOptions.find((o) => o.id === id))
      .filter((oc): oc is GalleryOcOption => Boolean(oc));
  }, [selectedOcIds, ocOptions]);

  const getOcImageUrl = useCallback(
    (ocId: string): string | null | undefined => {
      if (ocId in ocImageUrlOverrides) return ocImageUrlOverrides[ocId];
      const fromItem = (item.gallery_item_ocs ?? []).find((r) => r.oc_id === ocId)?.oc?.image_url;
      if (fromItem !== undefined) return fromItem;
      return ocOptions.find((o) => o.id === ocId)?.image_url;
    },
    [ocImageUrlOverrides, item.gallery_item_ocs, ocOptions]
  );

  const isMainProfileImage = useCallback(
    (ocId: string) => {
      const imageUrl = getOcImageUrl(ocId);
      if (!imageUrl) return false;
      return getGoogleDriveFileId(imageUrl) === item.drive_file_id;
    },
    [getOcImageUrl, item.drive_file_id]
  );

  const isDirty = useMemo(() => {
    if (published !== item.published) return true;
    if (isNsfw !== Boolean(item.is_nsfw)) return true;
    const tagsNormalized = [...parseTags(tagsStr)].sort().join('|');
    const tagsFromItem = [...(item.tags ?? [])].map((t) => t.trim()).filter(Boolean).sort().join('|');
    if (tagsNormalized !== tagsFromItem) return true;
    const soItem = item.sort_order ?? 0;
    const soLocal = parseInt(sortOrder, 10);
    if ((Number.isFinite(soLocal) ? soLocal : 0) !== soItem) return true;
    const a = [...selectedOcIds].sort().join(',');
    const b = initialOcIds.join(',');
    if (a !== b) return true;
    return false;
  }, [published, isNsfw, item, tagsStr, sortOrder, selectedOcIds, initialOcIds]);

  async function save() {
    if (!isDirty) return;
    setSaving(true);
    setLocalMessage(null);
    const so = parseInt(sortOrder, 10);
    try {
      const res = await fetch(`/api/admin/gallery/items/${item.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          published,
          isNsfw,
          tags: parseTags(tagsStr),
          sortOrder: Number.isFinite(so) ? so : 0,
          ocIds: selectedOcIds,
        }),
      });
      const json = await res.json();
      if (!json.success) {
        setLocalMessage(json.error || 'Save failed');
        return;
      }
      if (json.data?.published === true) setPublished(true);
      applyAutoProfileImageResults(json.profileImagesSet as AutoProfileImageResult[] | undefined);
      if (json.data) await onSaved(json.data as GalleryAdminItem);
      const publishedNote =
        selectedOcIds.length > 0 && !item.published ? ' Published on the public site.' : '';
      if (!json.profileImagesSet?.length) {
        setLocalMessage(`Saved.${publishedNote}`);
      }
      window.setTimeout(() => setLocalMessage(null), 2000);
    } catch {
      setLocalMessage('Save failed');
    } finally {
      setSaving(false);
    }
  }

  function applyAutoProfileImageResults(results: AutoProfileImageResult[] | undefined) {
    if (!results?.length) return;
    setOcImageUrlOverrides((prev) => {
      const next = { ...prev };
      for (const r of results) next[r.ocId] = r.image_url;
      return next;
    });
    const note = formatAutoProfileImageNote(results);
    setLocalMessage(`Character links updated.${note}`);
    window.setTimeout(() => setLocalMessage(null), 4000);
  }

  function toggleOc(ocId: string) {
    const next = selectedOcIds.includes(ocId)
      ? selectedOcIds.filter((id) => id !== ocId)
      : [...selectedOcIds, ocId];
    setSelectedOcIds(next);
    if (next.length > selectedOcIds.length) setPublished(true);
  }

  async function setProfileImageToggle(ocId: string, enabled: boolean) {
    if (!enabled || isMainProfileImage(ocId)) return;

    const oc = ocOptions.find((o) => o.id === ocId);
    const ocName = oc ? formatOcLabel(oc) : 'character';
    setSettingMainImageFor(ocId);
    setLocalMessage(null);
    try {
      const res = await fetch(`/api/admin/gallery/items/${item.id}/set-main-image`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ocId }),
      });
      const json = await res.json();
      if (!json.success) {
        setLocalMessage(json.error || 'Failed to set profile image');
        return;
      }
      const newUrl =
        typeof json.data?.image_url === 'string'
          ? json.data.image_url
          : driveFileViewUrl(item.drive_file_id);
      setOcImageUrlOverrides((prev) => ({ ...prev, [ocId]: newUrl }));
      if (json.data?.published !== false) setPublished(true);
      await onSaved();
      setLocalMessage(
        `Profile image updated for ${json.data?.ocName ?? ocName}. Image published on the public site.`
      );
      window.setTimeout(() => setLocalMessage(null), 3000);
    } catch {
      setLocalMessage('Failed to set profile image');
    } finally {
      setSettingMainImageFor(null);
    }
  }

  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, []);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        if (imageLightbox) {
          setImageLightbox(false);
        } else {
          onClose();
        }
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, imageLightbox]);

  return (
    <>
      <button
        type="button"
        className="fixed inset-0 z-40 bg-black/60"
        aria-label="Close editor"
        onClick={onClose}
      />
      <aside
        className="fixed top-0 right-0 z-50 h-dvh max-h-dvh w-full max-w-lg sm:max-w-2xl lg:max-w-3xl bg-gray-900 border-l border-gray-700 shadow-2xl flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3 px-5 py-4 border-b border-gray-700 shrink-0">
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-gray-100">Edit gallery item</h2>
            <p className="text-xs text-gray-500 mt-0.5 truncate">
              {item.name || item.drive_file_id}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="shrink-0 p-1.5 rounded-md text-gray-400 hover:text-gray-200 hover:bg-gray-800"
            aria-label="Close"
          >
            ✕
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain">
          <div className="flex flex-col lg:flex-row lg:min-h-full">
          <div className="lg:w-[min(42%,22rem)] shrink-0 border-b lg:border-b-0 lg:border-r border-gray-700 bg-gray-950 flex flex-col lg:sticky lg:top-0 lg:self-start">
            <div className="relative">
              <button
                type="button"
                onClick={() => setImageLightbox(true)}
                className="w-full p-4 flex items-center justify-center focus:outline-hidden focus-visible:ring-2 focus-visible:ring-purple-500 focus-visible:ring-inset max-h-[min(36vh,280px)] lg:max-h-[min(52vh,420px)]"
                title="Click to view full image"
              >
                <GoogleDriveImage
                  src={src}
                  alt={item.name || item.drive_file_id}
                  className="max-w-full max-h-[min(34vh,260px)] lg:max-h-[min(50vh,400px)] w-auto h-auto object-contain"
                />
              </button>
              <button
                type="button"
                disabled={removing}
                onClick={onRemove}
                className="absolute bottom-2 left-2 z-10 flex h-6 w-6 items-center justify-center rounded-full bg-gray-900/95 border border-gray-600/80 text-gray-300 text-base leading-none shadow-xs hover:bg-red-950 hover:border-red-600/80 hover:text-red-100 focus:outline-hidden focus-visible:ring-2 focus-visible:ring-red-500 disabled:opacity-40"
                aria-label="Remove from gallery"
                title="Remove from gallery"
              >
                ×
              </button>
            </div>
            <div className="shrink-0 p-4 space-y-3 border-t border-gray-800">
              {item.name ? (
                <p className="text-sm text-gray-200 font-medium wrap-break-word leading-snug">{item.name}</p>
              ) : null}
              <p className="text-[11px] text-gray-500 font-mono break-all leading-relaxed">
                {item.drive_file_id}
              </p>
              <a
                href={driveFileViewUrl(item.drive_file_id)}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center justify-center gap-1.5 w-full px-3 py-2 text-sm rounded-md border border-gray-600 bg-gray-800 text-gray-200 hover:bg-gray-700 hover:border-gray-500 hover:text-white transition-colors"
              >
                Open in Google Drive
                <span aria-hidden="true">↗</span>
              </a>
            </div>
          </div>

          <div className="flex-1 min-w-0">
            <div className="p-4 sm:p-5 space-y-5 pb-4">
              <GalleryEditSection
                step={1}
                title="Character galleries"
                description="Choose which character pages include this image in their personal gallery. Linking a character publishes this image on the site. This does not change their profile picture."
              >
                <p className="text-xs text-gray-500">
                  {selectedOcIds.length === 0
                    ? 'Not linked to any character yet.'
                    : `${selectedOcIds.length} character${selectedOcIds.length === 1 ? '' : 's'} selected`}
                </p>
                {showFilenameSuggestion && filenameSuggestedOc ? (
                  <div className="rounded-md border border-purple-500/50 bg-purple-950/40 p-3 space-y-2">
                    <p className="text-xs text-purple-200 leading-relaxed">
                      Suggested from filename:{' '}
                      <span className="font-medium text-purple-100">
                        {formatOcLabel(filenameSuggestedOc)}
                      </span>
                    </p>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          const next = selectedOcIds.includes(filenameSuggestedOc.id)
                            ? selectedOcIds
                            : [...selectedOcIds, filenameSuggestedOc.id];
                          setSelectedOcIds(next);
                          setPublished(true);
                        }}
                        className="flex-1 px-3 py-1.5 text-xs rounded-md bg-purple-600 hover:bg-purple-500 text-white font-medium"
                      >
                        Use suggestion
                      </button>
                      <button
                        type="button"
                        onClick={() => setDismissedFilenameSuggestion(true)}
                        className="px-3 py-1.5 text-xs rounded-md border border-gray-600 text-gray-300 hover:bg-gray-800"
                      >
                        Dismiss
                      </button>
                    </div>
                  </div>
                ) : null}
                <input
                  type="search"
                  value={ocSearch}
                  onChange={(e) => setOcSearch(e.target.value)}
                  placeholder="Search characters…"
                  className="w-full px-3 py-2 text-sm bg-gray-950 border border-gray-600 rounded-md text-gray-100"
                />
                <div
                  className="max-h-56 sm:max-h-64 overflow-y-auto rounded-md border border-gray-600 bg-gray-950/80 p-2 space-y-0.5"
                  onClick={(e) => e.stopPropagation()}
                  onMouseDown={(e) => e.stopPropagation()}
                >
                  {filteredOcOptions.length === 0 ? (
                    <p className="text-sm text-gray-500 px-2 py-3">No characters match.</p>
                  ) : (
                    filteredOcOptions.map((oc) => {
                      const isLinked = selectedOcIds.includes(oc.id);
                      return (
                        <label
                          key={oc.id}
                          className={`flex items-center gap-2.5 text-sm py-1.5 px-2 rounded-md cursor-pointer hover:bg-gray-800/80 ${
                            isLinked ? 'text-gray-100 bg-gray-800/40' : 'text-gray-400'
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={isLinked}
                            onChange={() => toggleOc(oc.id)}
                            className="rounded-sm border-gray-600 bg-gray-700 text-purple-600 shrink-0 disabled:opacity-50"
                          />
                          <span className="truncate">{formatOcLabel(oc)}</span>
                        </label>
                      );
                    })
                  )}
                </div>
              </GalleryEditSection>

              <GalleryEditSection
                step={2}
                title="Publish on site"
                description="When published, this image can appear on the public site gallery. Unpublished images stay admin-only."
                accent="green"
              >
                <div className="flex items-center justify-between gap-4 rounded-md border border-gray-700/80 bg-gray-950/60 px-4 py-3">
                  <div>
                    <p className="text-sm font-medium text-gray-100">
                      {published ? 'Published' : 'Unpublished'}
                    </p>
                    <p className="text-xs text-gray-500 mt-0.5">
                      {published ? 'Visible on the public gallery' : 'Hidden from visitors'}
                    </p>
                  </div>
                  <label className="relative inline-flex items-center cursor-pointer shrink-0">
                    <input
                      type="checkbox"
                      checked={published}
                      onChange={(e) => setPublished(e.target.checked)}
                      className="sr-only peer"
                    />
                    <span className="w-11 h-6 bg-gray-700 rounded-full peer peer-checked:bg-green-600 peer-focus-visible:ring-2 peer-focus-visible:ring-green-500/50 after:content-[''] after:absolute after:top-0.5 after:left-0.5 after:bg-white after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:after:translate-x-5" />
                  </label>
                </div>
                <div className="flex items-center justify-between gap-4 rounded-md border border-red-900/40 bg-red-950/20 px-4 py-3">
                  <div>
                    <p className="text-sm font-medium text-gray-100">NSFW</p>
                    <p className="text-xs text-gray-500 mt-0.5">
                      {isNsfw
                        ? 'Blurred until visitors click to reveal'
                        : 'Shown normally to visitors'}
                    </p>
                  </div>
                  <label className="relative inline-flex items-center cursor-pointer shrink-0">
                    <input
                      type="checkbox"
                      checked={isNsfw}
                      onChange={(e) => setIsNsfw(e.target.checked)}
                      className="sr-only peer"
                    />
                    <span className="w-11 h-6 bg-gray-700 rounded-full peer peer-checked:bg-red-600 peer-focus-visible:ring-2 peer-focus-visible:ring-red-500/50 after:content-[''] after:absolute after:top-0.5 after:left-0.5 after:bg-white after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:after:translate-x-5" />
                  </label>
                </div>
              </GalleryEditSection>

              <GalleryEditSection
                step={3}
                title="Replace main profile image"
                description="Use this file as a linked character's primary image on their profile, cards, and infobox. Separate from their gallery list."
                accent="purple"
              >
                {linkedProfileOcs.length === 0 ? (
                  <p className="text-sm text-gray-500 rounded-md border border-gray-700/80 bg-gray-950/60 px-4 py-3">
                    Link this image to a character in step 1 first.
                  </p>
                ) : (
                  <div className="space-y-3">
                    {linkedProfileOcs.map((oc) => {
                      const isMain = isMainProfileImage(oc.id);
                      const busy = settingMainImageFor === oc.id;
                      const label =
                        linkedProfileOcs.length === 1
                          ? 'Replace main profile image?'
                          : `Replace ${formatOcLabel(oc)}'s main profile image?`;
                      return (
                        <div
                          key={oc.id}
                          className="flex items-center justify-between gap-4 rounded-md border border-gray-700/80 bg-gray-950/60 px-4 py-3"
                        >
                          <div className="min-w-0">
                            <p className="text-sm font-medium text-gray-100">{label}</p>
                            <p className="text-xs text-gray-500 mt-0.5">
                              {busy
                                ? 'Updating…'
                                : isMain
                                  ? `Currently ${formatOcLabel(oc)}'s profile image`
                                  : linkedProfileOcs.length === 1
                                    ? 'Off — keeps their current profile image'
                                    : `Off — keeps ${formatOcLabel(oc)}'s current profile image`}
                            </p>
                          </div>
                          <label className="relative inline-flex items-center cursor-pointer shrink-0">
                            <input
                              type="checkbox"
                              checked={isMain}
                              disabled={busy || isMain}
                              onChange={(e) => void setProfileImageToggle(oc.id, e.target.checked)}
                              className="sr-only peer"
                            />
                            <span className="w-11 h-6 bg-gray-700 rounded-full peer peer-checked:bg-purple-600 peer-disabled:opacity-50 peer-focus-visible:ring-2 peer-focus-visible:ring-purple-500/50 after:content-[''] after:absolute after:top-0.5 after:left-0.5 after:bg-white after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:after:translate-x-5" />
                          </label>
                        </div>
                      );
                    })}
                    <p className="text-xs text-gray-500">Turn on to apply immediately.</p>
                  </div>
                )}
              </GalleryEditSection>

              <details className="rounded-lg border border-gray-700/60 bg-gray-800/20 px-4 py-3 group">
                <summary className="text-sm font-medium text-gray-300 cursor-pointer list-none flex items-center justify-between gap-2">
                  <span>Tags & sort order</span>
                  <span className="text-gray-500 text-xs group-open:rotate-180 transition-transform">
                    ▼
                  </span>
                </summary>
                <div className="mt-4 space-y-3 pt-1 border-t border-gray-700/50">
                  <div>
                    <label className="block text-xs text-gray-400 mb-1">Tags (comma-separated)</label>
                    <input
                      type="text"
                      value={tagsStr}
                      onChange={(e) => setTagsStr(e.target.value)}
                      className="w-full px-3 py-2 text-sm bg-gray-950 border border-gray-600 rounded-md text-gray-100"
                      placeholder="sketch, commission, …"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-gray-400 mb-1">Sort order</label>
                    <input
                      type="number"
                      value={sortOrder}
                      onChange={(e) => setSortOrder(e.target.value)}
                      className="w-full px-3 py-2 text-sm bg-gray-950 border border-gray-600 rounded-md text-gray-100"
                    />
                  </div>
                </div>
              </details>

              {isDirty ? (
                <p className="text-sm text-amber-300/90 px-1">
                  Unsaved changes to character links, publish status, NSFW, tags, or sort order.
                </p>
              ) : null}
              {localMessage ? (
                <p
                  className={`text-sm px-1 ${
                    localMessage === 'Saved' ||
                      localMessage.startsWith('Profile image updated') ||
                      localMessage.startsWith('Character links updated')
                      ? 'text-green-400'
                      : 'text-red-400'
                  }`}
                >
                  {localMessage}
                </p>
              ) : null}
            </div>
          </div>
          </div>
        </div>

        <div className="shrink-0 z-20 px-4 sm:px-5 pt-3 pb-[max(1rem,env(safe-area-inset-bottom))] border-t border-gray-700 bg-gray-900 shadow-[0_-8px_24px_rgba(0,0,0,0.55)]">
          <p className="text-xs text-gray-500 mb-2">
            Save applies to character galleries, publish status, NSFW, tags, and sort order only.
          </p>
          <button
            type="button"
            disabled={saving || !isDirty}
            onClick={() => void save()}
            className={`w-full py-3 text-sm rounded-md font-medium disabled:opacity-50 disabled:cursor-not-allowed ${
              isDirty
                ? 'bg-purple-600 hover:bg-purple-700 text-white'
                : 'bg-gray-800 text-gray-400 border border-gray-700'
            }`}
          >
            {saving ? 'Saving…' : isDirty ? 'Save gallery settings' : 'No changes to save'}
          </button>
        </div>
      </aside>

      {imageLightbox ? (
        <div
          className="fixed inset-0 z-60 bg-black/95 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Gallery image preview"
          onClick={() => setImageLightbox(false)}
        >
          <button
            type="button"
            className="absolute top-4 right-4 z-10 p-2.5 rounded-full bg-black/60 text-gray-200 hover:text-white"
            onClick={() => setImageLightbox(false)}
            aria-label="Close preview"
          >
            ✕
          </button>
          <div
            className="max-w-full max-h-[92vh] flex items-center justify-center"
            onClick={(e) => e.stopPropagation()}
          >
            <GoogleDriveImage
              src={src}
              alt={item.name || item.drive_file_id}
              className="max-w-full max-h-[min(92vh,900px)] w-auto h-auto object-contain mx-auto"
              priority
            />
          </div>
        </div>
      ) : null}
    </>
  );
}
