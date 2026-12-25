import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ExternalLink } from 'lucide-react';
import { useBlocker, useNavigate, useParams } from 'react-router';
import { toast } from 'sonner';

import { ContentTypeBadge } from '@/components/content-type-badge';
import { EntryDeveloperPanel } from '@/components/developer-panel/entry-developer-panel';
import { EntryRevisionHistory } from '@/components/entry-revision-history';
import { FieldInput } from '@/components/field-input';
import { ApiError } from '@/lib/api-client';
import { buildPreviewUrl } from '@/lib/preview-url';
import { useContentType } from '@/lib/queries/content-types';
import { useCreateEntry, useDeleteEntry, useEntry, useUpdateEntry, fetchPreviewToken } from '@/lib/queries/entries';
import { useFieldDefinitions } from '@/lib/queries/field-definitions';
import { mediaFileUrl, useMediaList } from '@/lib/queries/media';
import { useSettings } from '@/lib/queries/settings';
import { useDeveloperMode } from '@/lib/developer-mode';
import { slugify } from '@/lib/slugify';
import {
  ENTRY_STATUSES,
  isVideoContentType,
  type Entry,
  type EntryStatus,
  type FieldDefinition,
  type FieldType,
} from '@/lib/types';
import { MediaThumbnail } from '@/components/media-thumbnail';
import { cn } from '@/lib/utils';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { PageBreadcrumb } from '@/components/page-breadcrumb';
import { PageHeader } from '@/components/page-header';
import { StatusBadge } from '@/components/status-badge';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';

function defaultValueForType(fieldType: FieldType): unknown {
  return fieldType === 'boolean' ? false : '';
}

function formatPreviewValue(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (Array.isArray(value)) return value.length ? value.join(', ') : '—';
  return String(value);
}

// A long rich_text/text/textarea value would otherwise turn this compact overview into a wall
// of text. Clamps visually (CSS line-clamp, not string truncation) so rich_text's real HTML
// never gets cut mid-tag — safe for both the raw-text and dangerouslySetInnerHTML cases below.
const LONG_VALUE_THRESHOLD = 200;

function TruncatedValue({ html, text }: { html?: string; text?: string }) {
  const [expanded, setExpanded] = useState(false);
  const raw = html ?? text ?? '';
  const isLong = raw.length > LONG_VALUE_THRESHOLD;

  return (
    <div className="flex max-w-[70%] flex-col items-end gap-1">
      {html ? (
        <div
          className={cn('ProseMirror w-full text-left text-sm break-words', !expanded && isLong && 'line-clamp-3')}
          dangerouslySetInnerHTML={{ __html: html }}
        />
      ) : (
        <span className={cn('text-right text-sm break-words', !expanded && isLong && 'line-clamp-3')}>{text}</span>
      )}
      {isLong ? (
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          className="text-xs text-primary hover:underline"
        >
          {expanded ? 'Show less' : 'Show more'}
        </button>
      ) : null}
    </div>
  );
}

// The Preview tab previously showed a media field's raw stored id as plain text — useless for
// confirming the right image was actually picked. Renders the real file directly (mediaFileUrl
// serves it regardless of whether the item's metadata happens to be in a cached list), falling
// back to a plain notice if the id no longer resolves to anything (e.g. the file was deleted).
function MediaPreviewThumbnail({ mediaId }: { mediaId: string }) {
  const [failed, setFailed] = useState(false);
  const { data: mediaItems } = useMediaList();
  const item = mediaItems?.find((media) => media.id === mediaId);
  if (item && isVideoContentType(item.contentType)) {
    return <MediaThumbnail item={item} className="h-24 w-16 rounded-md border" />;
  }
  if (failed) {
    return <span className="text-right text-sm text-muted-foreground">Media not found ({mediaId})</span>;
  }
  return (
    <img
      src={mediaFileUrl(mediaId)}
      alt="Field preview"
      onError={() => setFailed(true)}
      className="max-h-24 max-w-40 rounded-md border object-contain"
    />
  );
}

// The datetime-local input works in the viewer's local time and has no timezone info, so
// converting to/from it has to go through the local offset by hand rather than a plain
// toISOString/new Date round-trip (which would silently shift the displayed time to UTC).
function toDatetimeLocalValue(iso: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

interface EntryFormProps {
  contentTypeId: string;
  contentTypeSlug: string;
  singleFeatured: boolean;
  entryId: string;
  fields: FieldDefinition[];
  entry: Entry | undefined;
}

// Builds the live URL from Settings → API's configured template (previewUrl) and a freshly
// generated, entry-scoped token, then opens it in a new tab — a new tab rather than an inline
// split-screen so the editor sees the real frontend at real size, with its own responsive
// behavior and browser chrome, not a cramped iframe (also sidesteps whatever the target site's
// own X-Frame-Options/CSP frame-ancestors might otherwise block). Deliberately built from the
// *saved* entry, not the form's in-progress edits — Live Preview shows what will actually
// render through the real templates right now, which is only true of what's already persisted.
function LivePreviewButton({
  contentTypeSlug,
  entry,
  isDirty,
}: {
  contentTypeSlug: string;
  entry: Entry;
  isDirty: boolean;
}) {
  const { data: settings } = useSettings();
  const navigate = useNavigate();
  const [loading, setLoading] = useState(false);

  async function handlePreview() {
    if (isDirty) {
      toast.error('Save your changes first. Live Preview shows the saved version.');
      return;
    }
    if (!settings?.previewUrl) {
      toast.error('Live Preview needs a Preview URL template first', {
        description: 'Set one in Settings → API → Live Preview.',
        action: { label: 'Open Settings', onClick: () => navigate('/settings?section=api') },
      });
      return;
    }

    setLoading(true);
    try {
      const { token } = await fetchPreviewToken(entry.id);
      const url = buildPreviewUrl(settings.previewUrl, {
        contentType: encodeURIComponent(contentTypeSlug),
        slug: encodeURIComponent(entry.slug),
      });
      const separator = url.includes('?') ? '&' : '?';
      window.open(`${url}${separator}preview_token=${encodeURIComponent(token)}`, '_blank', 'noopener,noreferrer');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : 'Failed to generate a preview link');
    } finally {
      setLoading(false);
    }
  }

  return (
    <Button type="button" variant="outline" disabled={loading} onClick={() => void handlePreview()}>
      <ExternalLink />
      {loading ? 'Generating…' : 'Live Preview'}
    </Button>
  );
}

function DeleteEntryAlert({ contentTypeId, entryId, slug }: { contentTypeId: string; entryId: string; slug: string }) {
  const navigate = useNavigate();
  const deleteEntry = useDeleteEntry(contentTypeId, entryId);

  async function handleDelete() {
    try {
      await deleteEntry.mutateAsync();
      toast.success('Entry deleted');
      void navigate(`/content-types/${contentTypeId}/entries`);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : 'Failed to delete entry');
    }
  }

  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button variant="destructive" className="w-full" disabled={deleteEntry.isPending}>
          Delete entry
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete "{slug}"?</AlertDialogTitle>
          <AlertDialogDescription>
            This permanently removes the entry and its revision history. This cannot be undone.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={handleDelete}>
            Delete
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

// Mounted only once its data (fields, and the entry when editing) has loaded — see the
// loading gate below — so local state can be initialized once via useState's lazy
// initializer instead of syncing it in from a query with useEffect + setState (which
// eslint-plugin-react-hooks flags: react.dev/learn/you-might-not-need-an-effect).
function EntryForm({ contentTypeId, contentTypeSlug, singleFeatured, entryId, fields, entry }: EntryFormProps) {
  const isNew = entry === undefined;
  const navigate = useNavigate();
  const createEntry = useCreateEntry(contentTypeId);
  const updateEntry = useUpdateEntry(contentTypeId, entryId);

  const [initialData] = useState<Record<string, unknown>>(() => {
    if (entry) return entry.data;
    const defaults: Record<string, unknown> = {};
    for (const field of fields) {
      defaults[field.name] = defaultValueForType(field.fieldType);
    }
    return defaults;
  });
  const [initialSlug] = useState(entry?.slug ?? '');
  const [initialStatus] = useState<EntryStatus>(entry?.status ?? 'draft');
  const [initialPublishAt] = useState(() => toDatetimeLocalValue(entry?.publishAt ?? null));

  const [slug, setSlug] = useState(initialSlug);
  // Only a brand-new, still-empty entry gets auto-slugging — editing an existing entry's slug
  // (or one already typed for a new entry) never gets silently overwritten by a later field edit.
  const [slugAutoGenerated, setSlugAutoGenerated] = useState(isNew && !initialSlug);
  const titleField =
    fields.find((field) => field.fieldType === 'text' && /title|name|heading/i.test(field.name)) ??
    fields.find((field) => field.fieldType === 'text');
  const [status, setStatus] = useState<EntryStatus>(initialStatus);
  const [publishAt, setPublishAt] = useState(initialPublishAt);
  const [initialFeatured] = useState(entry?.featured ?? false);
  const [featured, setFeatured] = useState(initialFeatured);
  const [data, setData] = useState<Record<string, unknown>>(initialData);
  const [error, setError] = useState<string | null>(null);

  function handleFieldChange(fieldName: string, value: unknown) {
    setData((prev) => ({ ...prev, [fieldName]: value }));
    if (slugAutoGenerated && titleField && fieldName === titleField.name && typeof value === 'string') {
      setSlug(slugify(value));
    }
  }

  const isDirty =
    slug !== initialSlug ||
    status !== initialStatus ||
    publishAt !== initialPublishAt ||
    featured !== initialFeatured ||
    JSON.stringify(data) !== JSON.stringify(initialData);

  // Navigating away programmatically right after a successful save would otherwise trip the
  // in-app blocker below too (isDirty can still read true for the render where navigate() is
  // called) — this ref lets that one navigation bypass it without waiting for state to settle.
  const justSavedRef = useRef(false);

  const blocker = useBlocker(() => isDirty && !justSavedRef.current);

  useEffect(() => {
    if (!isDirty) return;
    function handleBeforeUnload(event: BeforeUnloadEvent) {
      event.preventDefault();
    }
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [isDirty]);

  async function save(statusOverride?: EntryStatus) {
    setError(null);
    const publishAtIso = publishAt ? new Date(publishAt).toISOString() : null;
    const payload = { slug, status: statusOverride ?? status, data, publishAt: publishAtIso, featured };

    try {
      if (isNew) {
        const created = await createEntry.mutateAsync(payload);
        toast.success('Entry created');
        // Land on the new entry's own editor rather than the list, so it behaves exactly like
        // an update from here on (stays on the page, can keep editing/see revision history).
        justSavedRef.current = true;
        void navigate(`/content-types/${contentTypeId}/entries/${created.id}`, { replace: true });
      } else {
        // Deliberately stay on the page instead of navigating back to the list — bouncing an
        // editor away from what they're working on every time they hit Save is bad UX. The
        // update invalidates the entry query, which changes EntryForm's `key` (entryId +
        // updatedAt) and remounts it with the freshly saved values as the new initial state,
        // resetting isDirty without any manual bookkeeping here.
        await updateEntry.mutateAsync(payload);
        toast.success('Entry saved');
        justSavedRef.current = true;
      }
    } catch (err) {
      const message = err instanceof ApiError ? err.message : 'Failed to save entry';
      setError(message);
      toast.error(message);
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void save();
  }

  const isSaving = createEntry.isPending || updateEntry.isPending;

  return (
    <form className="flex flex-col gap-6" onSubmit={handleSubmit}>
      <div className="grid gap-6 lg:grid-cols-[1fr_320px]">
        <Card className="h-fit min-w-0 gap-0 py-0">
          <Tabs defaultValue="edit">
            <CardHeader className="flex-row items-center justify-between border-b py-4">
              <CardTitle>Content</CardTitle>
              <TabsList>
                <TabsTrigger value="edit">Edit</TabsTrigger>
                <TabsTrigger value="preview">Preview</TabsTrigger>
              </TabsList>
            </CardHeader>
            <CardContent className="py-4">
              <TabsContent value="edit" className="flex flex-col gap-4">
                <div className="flex flex-col gap-2">
                  <div className="flex items-center justify-between">
                    <Label htmlFor="entry-slug">Slug</Label>
                    {isNew && titleField ? (
                      <label className="flex items-center gap-2 text-xs text-muted-foreground">
                        Auto-generate from {titleField.label}
                        <Switch
                          checked={slugAutoGenerated}
                          onCheckedChange={(checked) => {
                            setSlugAutoGenerated(checked);
                            // Turning it back on re-syncs immediately from the current title —
                            // it shouldn't take a second keystroke in the title field before the
                            // slug catches up to what's already there.
                            if (checked) {
                              const titleValue = data[titleField.name];
                              if (typeof titleValue === 'string') setSlug(slugify(titleValue));
                            }
                          }}
                        />
                      </label>
                    ) : null}
                  </div>
                  <Input
                    id="entry-slug"
                    required
                    className="text-base"
                    value={slug}
                    onChange={(event) => {
                      // Typing directly only ever turns auto-generation off, same as flipping
                      // the switch off — it never turns back on by itself, so one accidental
                      // keystroke can't silently and permanently kill it: the switch above is
                      // always right there to flip back on, pre-filled from the current title.
                      setSlugAutoGenerated(false);
                      setSlug(event.target.value);
                    }}
                  />
                  {slugAutoGenerated && titleField ? (
                    <p className="text-muted-foreground text-xs">
                      Auto-generated from {titleField.label}. Edit directly, or toggle off above, to override.
                    </p>
                  ) : isNew && titleField ? (
                    <p className="text-muted-foreground text-xs">
                      Auto-generation is off — toggle it back on above to resync from {titleField.label}.
                    </p>
                  ) : !isNew ? (
                    <p className="text-muted-foreground text-xs">
                      Changing the slug on a published entry changes its public URL — links and search
                      rankings pointing at the old slug will break. Edit with caution.
                    </p>
                  ) : null}
                </div>

                {fields.map((field) => (
                  <FieldInput
                    key={field.id}
                    field={field}
                    value={data[field.name]}
                    onChange={(value) => handleFieldChange(field.name, value)}
                  />
                ))}
              </TabsContent>

              <TabsContent value="preview" className="flex flex-col">
                <div className="flex items-center justify-between gap-4 border-b py-2">
                  <span className="text-sm font-medium text-muted-foreground">Slug</span>
                  <span className="text-right text-sm break-words">{slug || '—'}</span>
                </div>
                {fields.map((field) => (
                  <div key={field.id} className="flex items-start justify-between gap-4 border-b py-2 last:border-0">
                    <span className="shrink-0 text-sm font-medium text-muted-foreground">{field.label}</span>
                    {field.fieldType === 'rich_text' && typeof data[field.name] === 'string' && data[field.name] ? (
                      // Same trust boundary as examples/astro-site's set:html use of this same
                      // field: only an authenticated editor/owner can reach this value, and it
                      // was produced by Tiptap's schema-constrained editor (rich-text-editor.tsx),
                      // never arbitrary visitor input.
                      <TruncatedValue html={data[field.name] as string} />
                    ) : field.fieldType === 'media' && typeof data[field.name] === 'string' && data[field.name] ? (
                      <MediaPreviewThumbnail mediaId={data[field.name] as string} />
                    ) : (
                      <TruncatedValue text={formatPreviewValue(data[field.name])} />
                    )}
                  </div>
                ))}
              </TabsContent>
            </CardContent>
          </Tabs>
        </Card>

        <div className="flex min-w-0 flex-col gap-4">
          <Card>
            <CardHeader>
              <CardTitle className="text-sm">Status</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              <div className="flex items-center justify-between">
                <span className="text-sm text-muted-foreground">Current</span>
                <StatusBadge status={status} />
              </div>
              {isDirty ? (
                <Badge variant="outline" className="w-fit gap-1.5 border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400">
                  <span className="size-1.5 rounded-full bg-amber-500" />
                  Unsaved changes
                </Badge>
              ) : null}
              <Select value={status} onValueChange={(value) => setStatus(value as EntryStatus)}>
                <SelectTrigger id="entry-status" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {ENTRY_STATUSES.map((value) => (
                    <SelectItem key={value} value={value}>
                      {value}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <div className="flex items-center justify-between gap-2 border-t pt-3">
                {/* "Featured entry", not "Featured" — a content type's own field can itself be
                    named/labeled "Featured" (a boolean field is a common way to do this before
                    this built-in flag existed), and this label must stay unambiguous for
                    getByLabelText even when both are on the page at once. */}
                <Label htmlFor="entry-featured" className="font-normal text-muted-foreground">
                  Featured entry
                </Label>
                <Switch id="entry-featured" checked={featured} onCheckedChange={setFeatured} />
              </div>
              {singleFeatured && featured && !initialFeatured ? (
                <p className="-mt-1 text-xs text-muted-foreground">
                  Only one entry of this type can be featured. Saving un-features the current one.
                </p>
              ) : null}
              <div className="flex flex-col gap-2">
                <Button type="submit" disabled={isSaving}>
                  {isSaving ? 'Saving…' : 'Save entry'}
                </Button>
                {status === 'draft' ? (
                  <Button type="button" variant="outline" disabled={isSaving} onClick={() => void save('published')}>
                    Save &amp; publish
                  </Button>
                ) : null}
                {!isNew && entry ? (
                  <LivePreviewButton contentTypeSlug={contentTypeSlug} entry={entry} isDirty={isDirty} />
                ) : null}
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-sm">Publishing</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-2">
              <Label htmlFor="entry-publish-at" className="font-normal text-muted-foreground">
                Schedule publish (optional)
              </Label>
              <Input
                id="entry-publish-at"
                type="datetime-local"
                value={publishAt}
                onChange={(event) => setPublishAt(event.target.value)}
              />
              <p className="text-xs text-muted-foreground">
                Leave blank to publish only on manual save. If set, a draft entry is
                automatically published once this time passes (checked about every minute
                while the site is in use, and at least every 5 minutes).
              </p>
              {publishAt && status === 'draft' ? (
                <p className="text-xs font-medium text-foreground">
                  Scheduled: goes live {new Date(publishAt) <= new Date() ? 'on the next check' : `around ${new Date(publishAt).toLocaleString()}`}.
                </p>
              ) : publishAt ? (
                <p className="text-xs text-muted-foreground">Only draft entries are published on a schedule.</p>
              ) : null}
            </CardContent>
          </Card>

          {!isNew && entry ? (
            <Card>
              <CardHeader>
                <CardTitle className="text-sm">Metadata</CardTitle>
              </CardHeader>
              <CardContent className="flex flex-col gap-2 text-sm">
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">Created</span>
                  <span>{new Date(entry.createdAt).toLocaleString()}</span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">Updated</span>
                  <span>{new Date(entry.updatedAt).toLocaleString()}</span>
                </div>
              </CardContent>
            </Card>
          ) : null}

          {!isNew ? (
            <EntryRevisionHistory contentTypeId={contentTypeId} entryId={entryId} className="w-full" />
          ) : null}

          {!isNew ? (
            <Card className="border-destructive/30">
              <CardHeader>
                <CardTitle className="text-sm">Danger zone</CardTitle>
              </CardHeader>
              <CardContent>
                <DeleteEntryAlert contentTypeId={contentTypeId} entryId={entryId} slug={entry?.slug ?? ''} />
              </CardContent>
            </Card>
          ) : null}
        </div>
      </div>

      {error ? <p className="text-sm text-destructive">{error}</p> : null}

      <AlertDialog open={blocker.state === 'blocked'} onOpenChange={(open) => !open && blocker.reset?.()}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Leave without saving?</AlertDialogTitle>
            <AlertDialogDescription>
              You have unsaved changes to this entry. If you leave now, they'll be lost.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => blocker.reset?.()}>Keep editing</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => blocker.proceed?.()}>
              Leave
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </form>
  );
}

export function EntryEditorPage() {
  const { contentTypeId, entryId } = useParams<{
    contentTypeId: string;
    entryId: string;
  }>();
  const isNew = entryId === 'new';

  const { data: contentType } = useContentType(contentTypeId ?? '');
  const { data: fields } = useFieldDefinitions(contentTypeId ?? '');
  const { data: entry } = useEntry(isNew ? '' : (entryId ?? ''));
  const developerMode = useDeveloperMode();
  const ready = Boolean(fields) && Boolean(contentType) && (isNew || Boolean(entry));

  return (
    <div className="flex flex-col gap-6">
      <PageBreadcrumb
        items={[
          { label: 'Content types', to: '/content-types' },
          {
            label: contentType?.name ?? '…',
            to: `/content-types/${contentTypeId}`,
          },
          {
            label: 'Entries',
            to: `/content-types/${contentTypeId}/entries`,
          },
          { label: isNew ? 'New' : (entry?.slug ?? '…') },
        ]}
      />

      <PageHeader
        title={isNew ? 'New entry' : (entry?.slug ?? 'Edit entry')}
        description={
          contentType && contentTypeId ? (
            <span className="flex items-center gap-1.5">
              {isNew ? 'Creating a new instance of' : 'Editing an instance of'}
              <ContentTypeBadge id={contentTypeId} name={contentType.name} />
            </span>
          ) : isNew ? (
            'Creating a new entry.'
          ) : (
            'Editing an entry.'
          )
        }
        actions={
          developerMode && !isNew && contentType && entry ? (
            <EntryDeveloperPanel contentType={contentType} entry={entry} />
          ) : undefined
        }
      />

      {!ready ? (
        <div className="grid gap-6 lg:grid-cols-[1fr_320px]">
          <Card className="h-fit">
            <CardContent className="flex flex-col gap-4">
              <Skeleton className="h-9 w-full" />
              <Skeleton className="h-9 w-full" />
              <Skeleton className="h-9 w-full" />
            </CardContent>
          </Card>
          <Skeleton className="h-48 w-full" />
        </div>
      ) : null}

      {ready && contentTypeId && entryId && contentType ? (
        <EntryForm
          // `featured` too: featuring another entry of a "single featured" type un-features this
          // one without changing its updatedAt, and a form still holding `featured: true` would
          // take the spot back on its next save.
          key={`${entryId}-${entry?.updatedAt ?? 'new'}-${entry?.featured ?? ''}`}
          contentTypeId={contentTypeId}
          contentTypeSlug={contentType.slug}
          singleFeatured={contentType.singleFeatured}
          entryId={entryId}
          fields={fields!}
          entry={isNew ? undefined : entry}
        />
      ) : null}
    </div>
  );
}
