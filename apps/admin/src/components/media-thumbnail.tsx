import { ImageOff, Play } from 'lucide-react';

import { mediaPictureUrl } from '@/lib/queries/media';
import type { Media } from '@/lib/types';
import { cn } from '@/lib/utils';

// The small picture for any Media Library item. A video shows its cover with a play mark, or just
// the mark when it has none.
export function MediaThumbnail({
  item,
  className,
}: {
  item: Pick<Media, 'id' | 'filename' | 'altText' | 'contentType' | 'width' | 'height' | 'hasPoster' | 'updatedAt'>;
  className?: string;
}) {
  const picture = mediaPictureUrl(item);
  const isVideo = item.contentType.startsWith('video/');
  const image = picture ? (
    <img
      src={picture}
      alt={item.altText ?? item.filename}
      loading="lazy"
      className={isVideo ? 'size-full object-cover' : className}
    />
  ) : null;

  if (!isVideo) {
    return (
      image ?? (
        <div className={cn('flex items-center justify-center bg-muted', className)}>
          <ImageOff className="size-5 text-muted-foreground" />
        </div>
      )
    );
  }

  return (
    <div className={cn('relative overflow-hidden bg-muted', className)}>
      {image}
      <span className="absolute inset-0 flex items-center justify-center">
        <span className="flex aspect-square w-2/5 max-w-9 items-center justify-center rounded-full bg-black/60 text-white">
          <Play className="size-1/2 fill-current" />
        </span>
      </span>
    </div>
  );
}
