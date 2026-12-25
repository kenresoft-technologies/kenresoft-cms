import { useState, type ReactElement } from 'react';
import { Check, ChevronsUpDown, X } from 'lucide-react';

import { useContentType } from '@/lib/queries/content-types';
import { useEntries } from '@/lib/queries/entries';
import { mediaFileUrl, mediaPictureUrl, publicMediaFileUrl, useMediaList } from '@/lib/queries/media';
import { cn } from '@/lib/utils';
import { isVideoContentType, type FieldDefinition } from '@/lib/types';
import { MediaPickerDialog, type MediaKind, type PickedMedia } from '@/components/media-picker-dialog';
import { MediaPreview } from '@/components/media-preview';
import { RichTextEditor } from '@/components/rich-text-editor';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';

interface FieldInputProps {
  field: FieldDefinition;
  value: unknown;
  onChange: (value: unknown) => void;
}

function optionsFromConfig(config: Record<string, unknown> | null): string[] {
  const options = config?.options;
  return Array.isArray(options) ? options.filter((option): option is string => typeof option === 'string') : [];
}

function targetContentTypeIdFromConfig(config: Record<string, unknown> | null): string | undefined {
  const target = config?.targetContentTypeId;
  return typeof target === 'string' ? target : undefined;
}

function BooleanField({ field, value, onChange }: FieldInputProps) {
  const id = `field-${field.name}`;
  return (
    <div className="flex items-center gap-2">
      <Checkbox id={id} checked={Boolean(value)} onCheckedChange={(checked) => onChange(checked === true)} />
      <Label htmlFor={id}>{field.label}</Label>
    </div>
  );
}

function TextAreaField({ field, value, onChange }: FieldInputProps) {
  const id = `field-${field.name}`;
  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={id}>{field.label}</Label>
      <Textarea
        id={id}
        required={field.required}
        rows={4}
        value={typeof value === 'string' ? value : ''}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  );
}

function RichTextField({ field, value, onChange }: FieldInputProps) {
  return (
    <div className="flex flex-col gap-2">
      <Label>{field.label}</Label>
      <RichTextEditor value={typeof value === 'string' ? value : ''} onChange={onChange} />
    </div>
  );
}

function PlainInputField({ field, value, onChange }: FieldInputProps) {
  const id = `field-${field.name}`;
  const inputType =
    field.fieldType === 'number'
      ? 'number'
      : field.fieldType === 'date'
        ? 'date'
        : field.fieldType === 'datetime'
          ? 'datetime-local'
          : field.fieldType === 'email'
            ? 'email'
            : field.fieldType === 'url'
              ? 'url'
              : 'text';

  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={id}>{field.label}</Label>
      <Input
        id={id}
        type={inputType}
        required={field.required}
        value={typeof value === 'string' || typeof value === 'number' ? value : ''}
        onChange={(event) =>
          onChange(inputType === 'number' && event.target.value !== '' ? Number(event.target.value) : event.target.value)
        }
      />
    </div>
  );
}

function SelectField({ field, value, onChange }: FieldInputProps) {
  const id = `field-${field.name}`;
  const options = optionsFromConfig(field.config);

  if (options.length === 0) {
    return <PlainInputField field={field} value={value} onChange={onChange} />;
  }

  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={id}>{field.label}</Label>
      <Select value={typeof value === 'string' ? value : ''} onValueChange={onChange}>
        <SelectTrigger id={id}>
          <SelectValue placeholder="Select…" />
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => (
            <SelectItem key={option} value={option}>
              {option}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

function MultiSelectField({ field, value, onChange }: FieldInputProps) {
  const options = optionsFromConfig(field.config);
  const selected = Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];

  if (options.length === 0) {
    return <PlainInputField field={field} value={value} onChange={onChange} />;
  }

  return (
    <div className="flex flex-col gap-2">
      <Label>{field.label}</Label>
      <div className="flex flex-col gap-2 rounded-lg border p-3">
        {options.map((option) => {
          const optionId = `field-${field.name}-${option}`;
          return (
            <div key={option} className="flex items-center gap-2">
              <Checkbox
                id={optionId}
                checked={selected.includes(option)}
                onCheckedChange={(checked) =>
                  onChange(checked === true ? [...selected, option] : selected.filter((entry) => entry !== option))
                }
              />
              <Label htmlFor={optionId} className="font-normal">
                {option}
              </Label>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function MediaField({ field, value, onChange }: FieldInputProps) {
  const [open, setOpen] = useState(false);
  const { data: mediaItems } = useMediaList();
  const selectedId = typeof value === 'string' ? value : undefined;
  const cached = mediaItems?.find((item) => item.id === selectedId);
  // A freshly picked-or-imported item can briefly be missing from the `useMediaList()` cache —
  // its list-invalidation refetch hasn't resolved yet by the time the picker dialog closes and
  // this field re-renders — which made the preview silently disappear (fell back to "None") for
  // exactly the case someone most wants to see it: right after choosing something. Tracking the
  // picker's own onSelect payload locally means the preview never depends on that race at all;
  // the cache lookup above only matters for the very first render of an already-saved entry.
  const [justPicked, setJustPicked] = useState<PickedMedia | null>(null);
  const filename = justPicked?.filename ?? cached?.filename;
  const altText = justPicked?.altText ?? cached?.altText ?? null;
  const item = cached ?? justPicked?.media;
  // Set in Content types → the field → "What can be chosen". Fields made before videos existed have
  // nothing set and stay images only, which is what the websites reading them expect.
  const kind = (field.config?.mediaKind as MediaKind | undefined) ?? 'image';
  const noun = kind === 'any' ? 'media' : kind;

  return (
    <div className="flex flex-col gap-2">
      <Label>{field.label}</Label>
      <div className="flex items-center gap-3">
        {selectedId ? (
          <MediaPreview
            // The item can arrive after the first render, and decides whether this is a video.
            key={`${selectedId}-${item?.contentType}`}
            src={mediaFileUrl(selectedId)}
            name={altText || filename || 'Selected media'}
            video={item && isVideoContentType(item.contentType) ? { poster: mediaPictureUrl(item) } : undefined}
          />
        ) : (
          <div className="flex size-16 items-center justify-center rounded-md border border-dashed text-xs text-muted-foreground">
            None
          </div>
        )}
        <div className="flex flex-col gap-2">
          {selectedId && filename ? <p className="text-sm text-muted-foreground">{filename}</p> : null}
          <div className="flex gap-2">
            <MediaPickerDialog
              open={open}
              onOpenChange={setOpen}
              selectedId={selectedId}
              kind={kind}
              title={`Choose ${noun}`}
              onSelect={(id, item) => {
                setJustPicked(item);
                onChange(id);
              }}
              trigger={
                <Button type="button" variant="outline" size="sm">
                  {`${selectedId ? 'Change' : 'Choose'} ${kind === 'video' ? 'video' : 'media'}`}
                </Button>
              }
            />
            {selectedId ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  setJustPicked(null);
                  onChange(null);
                }}
              >
                <X />
                Remove
              </Button>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}

// A url field is still a plain string underneath (never a media id) — public consumers of an
// entry expect a directly usable URL with no second lookup, unlike the `media` field type above,
// which stores an id precisely because it needs the entry's own contentType lookup semantics.
// Picking a file here fills the text input with that file's *public* URL (publicMediaFileUrl,
// not the admin-gated mediaFileUrl the thumbnail below uses) — this value is meant to be usable
// by an unauthenticated visitor of the real site, exactly like @kenresoft-cms/astro's own
// media.url().
//
// The Media picker is off unless the field turns it on (Content types → the field → "Allow
// choosing a file from the Media Library"): most url fields hold a web page (a store listing, a
// repository), and a picker there invites picking a file by mistake. A plain field that already
// holds a Media file link says so instead of showing it as if it were a normal link.
const MEDIA_FILE_URL = new RegExp('/api/v1/public/media/[^/]+/file([?#].*)?$');

function UrlField({ field, value, onChange }: FieldInputProps) {
  const id = `field-${field.name}`;
  const [pickerOpen, setPickerOpen] = useState(false);
  const { data: mediaItems } = useMediaList();
  const stringValue = typeof value === 'string' ? value : '';
  const allowMedia = field.config?.allowMedia === true;
  const selectedMedia = mediaItems?.find((item) => publicMediaFileUrl(item.id) === stringValue);
  const holdsMediaLink = !allowMedia && MEDIA_FILE_URL.test(stringValue);

  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={id}>{field.label}</Label>
      <div className="flex gap-2">
        <Input
          id={id}
          type="url"
          required={field.required}
          value={stringValue}
          onChange={(event) => onChange(event.target.value)}
          className="flex-1"
          aria-invalid={holdsMediaLink || undefined}
        />
        {allowMedia ? (
          <MediaPickerDialog
            open={pickerOpen}
            onOpenChange={setPickerOpen}
            selectedId={selectedMedia?.id}
            onSelect={(mediaId) => onChange(publicMediaFileUrl(mediaId))}
            trigger={
              <Button type="button" variant="outline" size="sm">
                Choose from Media
              </Button>
            }
          />
        ) : null}
      </div>
      {holdsMediaLink ? (
        <p className="text-xs text-destructive" role="alert">
          This is a link to a file in your Media Library, not a web address. Replace it with the link this field expects.
        </p>
      ) : null}
      {allowMedia && selectedMedia?.width && selectedMedia.height ? (
        <MediaPreview src={mediaFileUrl(selectedMedia.id)} name={selectedMedia.altText ?? selectedMedia.filename} />
      ) : null}
    </div>
  );
}

function ReferenceField({ field, value, onChange }: FieldInputProps) {
  const [open, setOpen] = useState(false);
  const targetContentTypeId = targetContentTypeIdFromConfig(field.config);
  const { data: targetContentType } = useContentType(targetContentTypeId ?? '');
  const { data: entries } = useEntries(targetContentTypeId ?? '');
  const selectedId = typeof value === 'string' ? value : undefined;
  const selected = entries?.find((entry) => entry.id === selectedId);

  if (!targetContentTypeId) {
    return (
      <div className="flex flex-col gap-2">
        <Label>{field.label}</Label>
        <p className="text-sm text-muted-foreground">
          This field has no target content type configured yet.
        </p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <Label>{field.label}</Label>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button type="button" variant="outline" role="combobox" aria-expanded={open} className="justify-between font-normal">
            {selected ? selected.slug : `Select a ${targetContentType?.name ?? 'reference'}…`}
            <ChevronsUpDown className="text-muted-foreground" />
          </Button>
        </PopoverTrigger>
        <PopoverContent className="p-0">
          <Command>
            <CommandInput placeholder="Search entries…" />
            <CommandList>
              <CommandEmpty>No entries found.</CommandEmpty>
              <CommandGroup>
                {entries?.map((entry) => (
                  <CommandItem
                    key={entry.id}
                    value={entry.slug}
                    onSelect={() => {
                      onChange(entry.id);
                      setOpen(false);
                    }}
                  >
                    <Check className={cn('size-4', entry.id === selectedId ? 'opacity-100' : 'opacity-0')} />
                    {entry.slug}
                  </CommandItem>
                ))}
              </CommandGroup>
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
    </div>
  );
}

// A field-type-keyed editing-widget registry — the same "registry keyed by type" shape the
// read-only renderer registry in integrations/astro/src/render/field-renderers.ts uses for
// display, kept as two separate registries (not one shared one) since editing and display
// are different concerns with different component models (React inputs vs. plain data).
// This is a pure refactor of the previous if/else-if chain — every field type resolves to
// exactly the same component it did before; no behavior change.
type FieldInputComponent = (props: FieldInputProps) => ReactElement;

const FIELD_INPUT_REGISTRY: Partial<Record<FieldInputProps['field']['fieldType'], FieldInputComponent>> = {
  boolean: BooleanField,
  rich_text: RichTextField,
  textarea: TextAreaField,
  select: SelectField,
  multi_select: MultiSelectField,
  media: MediaField,
  reference: ReferenceField,
  url: UrlField,
};

export function FieldInput(props: FieldInputProps) {
  const Component = FIELD_INPUT_REGISTRY[props.field.fieldType] ?? PlainInputField;
  return <Component {...props} />;
}
