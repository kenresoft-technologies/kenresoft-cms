import { useState, type RefObject } from 'react';

import { goodOpeningMoment } from '@/lib/video-frame';

// Plays a video and lets staff stop on the picture visitors will see before they press play. The
// caller reads that picture from `videoRef` with captureFrame() when it saves.
export function VideoCoverPicker({
  src,
  videoRef,
  onReadyChange,
}: {
  src: string;
  videoRef: RefObject<HTMLVideoElement | null>;
  onReadyChange: (ready: boolean) => void;
}) {
  const [failed, setFailed] = useState(false);

  return (
    <div className="flex flex-col gap-2">
      <video
        ref={videoRef}
        src={src}
        controls
        muted
        playsInline
        preload="auto"
        // A video from the API is on another origin; without this the browser won't let it be drawn
        // to a canvas. It has no effect on a file that was just chosen.
        crossOrigin="use-credentials"
        className="max-h-64 w-full rounded-md bg-black object-contain"
        onLoadedMetadata={(event) => {
          event.currentTarget.currentTime = goodOpeningMoment(event.currentTarget.duration);
        }}
        onLoadedData={() => onReadyChange(true)}
        onError={() => {
          setFailed(true);
          onReadyChange(false);
        }}
      />
      <p className="text-xs text-muted-foreground">
        {failed
          ? "This browser can't show the video, so it will have no cover picture."
          : 'Cover picture: stop on the moment visitors should see before they press play.'}
      </p>
    </div>
  );
}
