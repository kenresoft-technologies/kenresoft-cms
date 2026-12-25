import { useState, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight, Search } from 'lucide-react';
import { toast } from 'sonner';

import { ApiError } from '@/lib/api-client';
import {
  picsumSeedUrl,
  picsumThumbnailUrl,
  useImportExternalMedia,
  useMediaFolders,
  useMediaList,
  usePicsumCatalog,
  usePixabaySearch,
  type PicsumPhoto,
} from '@/lib/queries/media';
import { isVideoContentType, type Media, type PixabayHit } from '@/lib/types';
import { cn } from '@/lib/utils';
import { usePagination } from '@/lib/use-pagination';
import { MediaThumbnail } from '@/components/media-thumbnail';
import { PaginationControls } from '@/components/pagination-controls';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';

// What a place that uses media can take. Almost all of them put the file in an <img>, so images are
// what the picker offers unless it's told otherwise.
export type MediaKind = 'image' | 'video' | 'any';

export interface PickedMedia {
  filename: string;
  altText: string | null;
  // The library item itself, when one was chosen rather than just imported (an import is an image).
  media?: Media;
}

interface MediaPickerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  selectedId?: string | undefined;
  // Receives the chosen media's id and, for callers that need it (e.g. inserting an image), its
  // display name.
  onSelect: (mediaId: string, item: PickedMedia) => void;
  trigger: ReactNode;
  title?: string;
  kind?: MediaKind;
}

// Either a real catalog photo (browsed, has a stable id/author/native size) or a seed "search" —
// Picsum has no keyword/tag search over its catalog, but /seed/{word}/... deterministically
// generates the same image for the same word every time, which is the closest thing it has to
// one and is what the original, pre-browsing version of this tab offered before it was replaced
// outright rather than kept alongside browsing.
type PicsumSelection = { kind: 'catalog'; photo: PicsumPhoto } | { kind: 'seed'; seed: string };

// Real keyword search over Pixabay's photo library, proxied through this deployment's API so the
// PIXABAY_API_KEY secret never reaches the browser. Without that secret the tab explains how to set
// it up (Picsum, the tab next to it, keeps working with no key). As with Picsum, the chosen image
// is downloaded into R2 before onSelect fires — never hot-linked — so the caller always receives a
// real, persisted media id.
function PixabayImportTab({
  defaultFolderId,
  onImported,
}: {
  defaultFolderId?: string | undefined;
  onImported: (mediaId: string, item: { filename: string; altText: string | null }) => void;
}) {
  const [input, setInput] = useState('');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<PixabayHit | null>(null);
  const [altText, setAltText] = useState('');
  const [folderId, setFolderId] = useState(defaultFolderId ?? '');
  const { data, isLoading, isError, error } = usePixabaySearch(query, page);
  const { data: folders } = useMediaFolders();
  const importMedia = useImportExternalMedia();

  function submitSearch() {
    setPage(1);
    setQuery(input.trim());
  }

  function choose(hit: PixabayHit) {
    setSelected(hit);
    setAltText(hit.tags);
  }

  function handleImport() {
    if (!selected) return;
    importMedia.mutate(
      {
        source: 'pixabay',
        imageUrl: selected.imageUrl,
        pictureId: String(selected.id),
        width: Math.min(5000, selected.width),
        height: Math.min(5000, selected.height),
        altText: altText.trim() || undefined,
        folderId: folderId || undefined,
      },
      {
        onSuccess: (media) => {
          toast.success('Image imported from Pixabay');
          onImported(media.id, { filename: media.filename, altText: media.altText });
        },
        onError: (err) => toast.error(err instanceof ApiError ? err.message : 'Failed to import image'),
      },
    );
  }

  if (data && !data.configured) {
    return (
      <div className="flex flex-col gap-2 rounded-md border border-dashed p-4 text-sm">
        <p className="font-medium">Pixabay isn't set up on this deployment</p>
        <p className="text-muted-foreground">
          Get a free API key at{' '}
          <a href="https://pixabay.com/api/docs/" target="_blank" rel="noreferrer" className="underline">
            pixabay.com/api/docs
          </a>
          , then an administrator can add it in{' '}
          <a href="/settings?section=api" className="underline">
            Settings → API → Image sources
          </a>
          .
        </p>
        <p className="text-muted-foreground">Picsum works without a key in the meantime.</p>
      </div>
    );
  }

  if (selected) {
    return (
      <div className="flex flex-col gap-4 py-2">
        <button
          type="button"
          onClick={() => setSelected(null)}
          className="inline-flex w-fit items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
        >
          <ChevronLeft className="size-4" /> Back
        </button>
        <div className="overflow-hidden rounded-md bg-muted">
          <img src={selected.previewUrl} alt="Selected preview" className="mx-auto max-h-72 w-full object-contain" />
        </div>
        <p className="text-sm text-muted-foreground">
          Photo by{' '}
          <a href={selected.pageUrl} target="_blank" rel="noreferrer" className="underline">
            {selected.user}
          </a>{' '}
          on Pixabay — original {selected.width}×{selected.height}px
        </p>
        {folders && folders.length > 0 ? (
          <div className="flex flex-col gap-2">
            <Label htmlFor="pixabay-folder">Folder</Label>
            <Select value={folderId || 'unfiled'} onValueChange={(v) => setFolderId(v === 'unfiled' ? '' : v)}>
              <SelectTrigger id="pixabay-folder">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="unfiled">Unfiled</SelectItem>
                {folders.map((folder) => (
                  <SelectItem key={folder.id} value={folder.id}>
                    {folder.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ) : null}
        <div className="flex flex-col gap-2">
          <Label htmlFor="pixabay-alt">Alt text</Label>
          <Input id="pixabay-alt" value={altText} onChange={(e) => setAltText(e.target.value)} />
        </div>
        <Button type="button" onClick={handleImport} disabled={importMedia.isPending} className="self-start">
          {importMedia.isPending ? 'Importing…' : 'Import this photo'}
        </Button>
      </div>
    );
  }

  const pageCount = data ? Math.max(1, Math.ceil(data.total / 24)) : 1;

  return (
    <div className="flex flex-col gap-3 py-2">
      <div className="flex gap-2">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                submitSearch();
              }
            }}
            placeholder="Search Pixabay photos (e.g. office, mountains)…"
            aria-label="Search Pixabay"
            className="pl-8"
          />
        </div>
        <Button type="button" variant="outline" onClick={submitSearch}>
          Search
        </Button>
      </div>
      {isError ? (
        <p className="text-sm text-destructive">
          {error instanceof ApiError ? error.message : "Couldn't reach Pixabay. Try again."}
        </p>
      ) : isLoading ? (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
          {Array.from({ length: 12 }).map((_, i) => (
            <Skeleton key={i} className="aspect-square w-full rounded-md" />
          ))}
        </div>
      ) : data && data.hits.length === 0 ? (
        <p className="text-sm text-muted-foreground">No photos found{query ? ` for "${query}"` : ''}.</p>
      ) : (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
          {(data?.hits ?? []).map((hit) => (
            <button
              key={hit.id}
              type="button"
              title={`Photo by ${hit.user}`}
              onClick={() => choose(hit)}
              className="group relative block aspect-square w-full overflow-hidden rounded-md bg-muted ring-2 ring-transparent outline-none focus-visible:ring-primary group-hover:ring-primary"
            >
              <img
                src={hit.previewUrl}
                alt={hit.tags}
                loading="lazy"
                className="absolute inset-0 h-full w-full object-cover transition-transform group-hover:scale-105"
              />
            </button>
          ))}
        </div>
      )}
      <div className="flex items-center justify-between pt-1">
        <Button type="button" variant="outline" size="sm" onClick={() => setPage((p) => Math.max(1, p - 1))} disabled={page === 1}>
          <ChevronLeft className="size-4" /> Previous
        </Button>
        <span className="text-sm text-muted-foreground">
          Page {page} of {pageCount}
        </span>
        <Button type="button" variant="outline" size="sm" onClick={() => setPage((p) => p + 1)} disabled={page >= pageCount}>
          Next <ChevronRight className="size-4" />
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        Photos from{' '}
        <a href="https://pixabay.com" target="_blank" rel="noreferrer" className="underline">
          Pixabay
        </a>{' '}
        — free to use, downloaded into your Media Library.
      </p>
    </div>
  );
}

// Picsum needs no API key, which is why it stays as the zero-setup fallback next to Pixabay — it
// has no keyword search, only a browsable catalog and repeatable seeds. See IMPORT_MEDIA_SOURCES's
// own comment in packages/contracts/schemas/media.ts. The image is downloaded and stored in R2 like a normal
// upload before onSelect ever fires, so the caller always receives a real, already-persisted
// media id, identical to picking an existing library item.
//
// Two steps, not one blind fetch: browse real photos from Picsum's own catalog (thumbnails,
// author credit, pagination) or jump straight to a specific one by seed, preview the actual
// selection full-size, then import — the original version imported an unseen, un-chosen
// random/seeded photo on a single click.
function PicsumImportTab({
  defaultFolderId,
  onImported,
}: {
  defaultFolderId?: string | undefined;
  onImported: (mediaId: string, item: { filename: string; altText: string | null }) => void;
}) {
  const [page, setPage] = useState(1);
  const [seedQuery, setSeedQuery] = useState('');
  const [selection, setSelection] = useState<PicsumSelection | null>(null);
  const [width, setWidth] = useState('800');
  const [height, setHeight] = useState('600');
  const [altText, setAltText] = useState('');
  const [grayscale, setGrayscale] = useState(false);
  const [blur, setBlur] = useState(0);
  const [folderId, setFolderId] = useState(defaultFolderId ?? '');
  const { data: photos, isLoading, isError } = usePicsumCatalog(page);
  const { data: folders } = useMediaFolders();
  const importMedia = useImportExternalMedia();

  function chooseCatalogPhoto(photo: PicsumPhoto) {
    setSelection({ kind: 'catalog', photo });
    // Default to the photo's own real resolution rather than an arbitrary downscale — Picsum's
    // native photos are often much larger than what the original fixed-900px default kept,
    // discarding real quality for no reason; capped at the API's own 5000px max either axis.
    setWidth(String(Math.min(5000, photo.width)));
    setHeight(String(Math.min(5000, photo.height)));
    setAltText(`Photo by ${photo.author} via Picsum`);
  }

  function searchSeed() {
    const trimmed = seedQuery.trim();
    if (!trimmed) return;
    setSelection({ kind: 'seed', seed: trimmed });
    setWidth('1600');
    setHeight('1200');
    setAltText(`"${trimmed}" via Picsum`);
  }

  function handleImport() {
    if (!selection) return;
    const widthNum = Number(width);
    const heightNum = Number(height);
    if (!widthNum || !heightNum) return;

    importMedia.mutate(
      {
        source: 'picsum',
        width: widthNum,
        height: heightNum,
        pictureId: selection.kind === 'catalog' ? selection.photo.id : undefined,
        seed: selection.kind === 'seed' ? selection.seed : undefined,
        grayscale: grayscale || undefined,
        blur: blur > 0 ? blur : undefined,
        altText: altText.trim() || undefined,
        folderId: folderId || undefined,
      },
      {
        onSuccess: (media) => {
          toast.success('Image imported from Picsum');
          onImported(media.id, { filename: media.filename, altText: media.altText });
        },
        onError: (err) => toast.error(err instanceof ApiError ? err.message : 'Failed to import image'),
      },
    );
  }

  if (selection) {
    const previewUrl =
      selection.kind === 'catalog' ? picsumThumbnailUrl(selection.photo.id, 700) : picsumSeedUrl(selection.seed, 700, 700);
    // The live preview reflects grayscale/blur too, not just size — what you see is what gets
    // imported, not a plain thumbnail that then silently gets a filter applied server-side.
    const previewParams = new URLSearchParams();
    if (grayscale) previewParams.set('grayscale', '');
    if (blur > 0) previewParams.set('blur', String(blur));
    const previewSrc = previewParams.toString() ? `${previewUrl}?${previewParams}` : previewUrl;

    return (
      <div className="flex flex-col gap-4 py-2">
        <button
          type="button"
          onClick={() => setSelection(null)}
          className="inline-flex w-fit items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
        >
          <ChevronLeft className="size-4" /> Back
        </button>
        <div className="overflow-hidden rounded-md bg-muted">
          <img key={previewSrc} src={previewSrc} alt="Selected preview" className="mx-auto max-h-72 w-full object-contain" />
        </div>
        <p className="text-sm text-muted-foreground">
          {selection.kind === 'catalog'
            ? `Photo by ${selection.photo.author} — original ${selection.photo.width}×${selection.photo.height}px`
            : `Seed "${selection.seed}"`}
        </p>
        <div className="grid grid-cols-2 gap-4">
          <div className="flex flex-col gap-2">
            <Label htmlFor="picsum-width">Import width</Label>
            <Input id="picsum-width" type="number" min={1} max={5000} value={width} onChange={(e) => setWidth(e.target.value)} />
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="picsum-height">Import height</Label>
            <Input id="picsum-height" type="number" min={1} max={5000} value={height} onChange={(e) => setHeight(e.target.value)} />
          </div>
        </div>
        {selection.kind === 'catalog' ? (
          <button
            type="button"
            className="self-start text-xs text-primary hover:underline"
            onClick={() => {
              setWidth(String(Math.min(5000, selection.photo.width)));
              setHeight(String(Math.min(5000, selection.photo.height)));
            }}
          >
            Reset to original resolution
          </button>
        ) : null}
        <div className="flex flex-wrap items-center gap-4">
          <label className="flex items-center gap-2 text-sm">
            <Checkbox checked={grayscale} onCheckedChange={(checked) => setGrayscale(checked === true)} />
            Grayscale
          </label>
          <div className="flex flex-1 items-center gap-2">
            <Label htmlFor="picsum-blur" className="shrink-0 text-sm font-normal">
              Blur
            </Label>
            <input
              id="picsum-blur"
              type="range"
              min={0}
              max={10}
              value={blur}
              onChange={(e) => setBlur(Number(e.target.value))}
              className="flex-1"
            />
            <span className="w-6 text-right text-xs text-muted-foreground">{blur}</span>
          </div>
        </div>
        {folders && folders.length > 0 ? (
          <div className="flex flex-col gap-2">
            <Label htmlFor="picsum-folder">Folder</Label>
            <Select value={folderId || 'unfiled'} onValueChange={(v) => setFolderId(v === 'unfiled' ? '' : v)}>
              <SelectTrigger id="picsum-folder">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="unfiled">Unfiled</SelectItem>
                {folders.map((folder) => (
                  <SelectItem key={folder.id} value={folder.id}>
                    {folder.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ) : null}
        <div className="flex flex-col gap-2">
          <Label htmlFor="picsum-alt">Alt text</Label>
          <Input id="picsum-alt" value={altText} onChange={(e) => setAltText(e.target.value)} />
        </div>
        <Button type="button" onClick={handleImport} disabled={importMedia.isPending} className="self-start">
          {importMedia.isPending ? 'Importing…' : 'Import this photo'}
        </Button>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3 py-2">
      <p className="text-sm text-muted-foreground">
        Browse free stock photos from{' '}
        <a href="https://picsum.photos" target="_blank" rel="noreferrer" className="underline">
          Picsum
        </a>{' '}
        — pick one to preview, then import it into your own Media Library (downloaded and stored, not hot-linked).
      </p>
      <div className="flex gap-2">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={seedQuery}
            onChange={(e) => setSeedQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                searchSeed();
              }
            }}
            placeholder="Search by seed word (e.g. mountains) for a specific, repeatable photo…"
            aria-label="Search Picsum by seed"
            className="pl-8"
          />
        </div>
        <Button type="button" variant="outline" onClick={searchSeed} disabled={!seedQuery.trim()}>
          Search
        </Button>
      </div>
      <p className="-mt-1 text-xs text-muted-foreground">
        Picsum has no keyword search over its catalog — a seed always generates the exact same photo for that word,
        so this is a repeatable way to reach a specific image rather than a real content search.
      </p>
      {isError ? (
        <p className="text-sm text-destructive">Couldn't reach Picsum. Check your connection and try again.</p>
      ) : isLoading ? (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
          {Array.from({ length: 12 }).map((_, i) => (
            <Skeleton key={i} className="aspect-square w-full rounded-md" />
          ))}
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
          {(photos ?? []).map((photo) => (
            <button
              key={photo.id}
              type="button"
              title={`Photo by ${photo.author}`}
              onClick={() => chooseCatalogPhoto(photo)}
              className="group relative block aspect-square w-full overflow-hidden rounded-md bg-muted ring-2 ring-transparent outline-none focus-visible:ring-primary group-hover:ring-primary"
            >
              <img
                src={picsumThumbnailUrl(photo.id, 300)}
                alt={`Photo by ${photo.author}`}
                loading="lazy"
                className="absolute inset-0 h-full w-full object-cover transition-transform group-hover:scale-105"
              />
              <span className="absolute inset-x-0 bottom-0 truncate bg-black/60 px-1.5 py-0.5 text-[11px] text-white opacity-0 group-hover:opacity-100">
                {photo.author}
              </span>
            </button>
          ))}
        </div>
      )}
      <div className="flex items-center justify-between pt-1">
        <Button type="button" variant="outline" size="sm" onClick={() => setPage((p) => Math.max(1, p - 1))} disabled={page === 1}>
          <ChevronLeft className="size-4" /> Previous
        </Button>
        <span className="text-sm text-muted-foreground">Page {page}</span>
        <Button type="button" variant="outline" size="sm" onClick={() => setPage((p) => p + 1)}>
          Next <ChevronRight className="size-4" />
        </Button>
      </div>
    </div>
  );
}

// Shared by every "choose from the Media Library" picker (media-type fields, product images,
// the rich-text editor's Insert image). A roomy dialog with its own scrolling grid and a filename
// search, so a large library stays usable. Tiles are squares built with the padding-top trick
// (not aspect-ratio + percentage heights), which sizes them from their width alone — the thing
// that used to make thumbnails collapse onto each other inside a scroll container.
export function MediaPickerDialog({
  open,
  onOpenChange,
  selectedId,
  onSelect,
  trigger,
  title = 'Choose media',
  kind = 'image',
}: MediaPickerDialogProps) {
  const [folderId, setFolderId] = useState('all');
  const [search, setSearch] = useState('');
  const { data: folders } = useMediaFolders();
  const { data: mediaItems } = useMediaList({ folderId: folderId === 'all' ? undefined : folderId });

  const query = search.trim().toLowerCase();
  const choices = (mediaItems ?? []).filter(
    (item) => kind === 'any' || isVideoContentType(item.contentType) === (kind === 'video'),
  );
  const visible = choices.filter((item) => !query || item.filename.toLowerCase().includes(query));
  const libraryPage = usePagination(visible, 20);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <DialogContent size="xl" className="flex h-[85vh] flex-col sm:max-w-5xl">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <Tabs defaultValue="library" className="flex min-h-0 flex-1 flex-col gap-3">
          {kind === 'video' ? null : (
            <TabsList>
              <TabsTrigger value="library">Library</TabsTrigger>
              <TabsTrigger value="pixabay">From Pixabay</TabsTrigger>
              <TabsTrigger value="picsum">From Picsum</TabsTrigger>
            </TabsList>
          )}
          <TabsContent value="library" className="flex min-h-0 flex-1 flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-48 flex-1">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder="Search by file name…"
                  aria-label="Search media"
                  className="pl-8"
                />
              </div>
              {folders && folders.length > 0 ? (
                <Select value={folderId} onValueChange={setFolderId}>
                  <SelectTrigger className="w-44" aria-label="Folder">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All folders</SelectItem>
                    <SelectItem value="unfiled">Unfiled</SelectItem>
                    {folders.map((folder) => (
                      <SelectItem key={folder.id} value={folder.id}>
                        {folder.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : null}
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto pr-1">
              {visible.length > 0 ? (
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
                  {libraryPage.paged.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      title={item.filename}
                      onClick={() => {
                        onSelect(item.id, { filename: item.filename, altText: item.altText ?? null, media: item });
                        onOpenChange(false);
                      }}
                      className="group flex flex-col gap-1 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <span
                        className={cn(
                          'relative block w-full overflow-hidden rounded-md bg-muted pt-[100%] ring-2 ring-transparent group-hover:ring-primary',
                          item.id === selectedId && 'ring-primary',
                        )}
                      >
                        <MediaThumbnail item={item} className="absolute inset-0 h-full w-full object-cover" />
                      </span>
                      <span className="truncate text-xs text-muted-foreground">{item.filename}</span>
                    </button>
                  ))}
                </div>
              ) : (
                <p className="text-sm text-muted-foreground">
                  {choices.length > 0
                    ? 'No media matches your search.'
                    : kind === 'video'
                      ? 'No videos here yet. Upload one in Media first, then choose it here.'
                      : 'No media uploaded yet.'}
                </p>
              )}
            </div>
            <PaginationControls
              page={libraryPage.page}
              pageCount={libraryPage.pageCount}
              total={libraryPage.total}
              pageSize={20}
              onPageChange={libraryPage.setPage}
            />
          </TabsContent>
          <TabsContent value="pixabay" className="min-h-0 flex-1 overflow-y-auto pr-1">
            <PixabayImportTab
              defaultFolderId={folderId === 'all' || folderId === 'unfiled' ? undefined : folderId}
              onImported={(mediaId, item) => {
                onSelect(mediaId, item);
                onOpenChange(false);
              }}
            />
          </TabsContent>
          <TabsContent value="picsum" className="min-h-0 flex-1 overflow-y-auto pr-1">
            <PicsumImportTab
              defaultFolderId={folderId === 'all' || folderId === 'unfiled' ? undefined : folderId}
              onImported={(mediaId, item) => {
                onSelect(mediaId, item);
                onOpenChange(false);
              }}
            />
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
