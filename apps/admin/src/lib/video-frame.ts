// Takes a still picture from a video in the browser, so nobody has to make a cover image by hand.

const MAX_EDGE = 1280;

// Rejects if the video hasn't loaded a frame, or came from another site without CORS.
export async function captureFrame(video: HTMLVideoElement): Promise<Blob> {
  const { videoWidth, videoHeight } = video;
  if (!videoWidth || !videoHeight) throw new Error('The video has no picture to capture yet');

  const scale = Math.min(1, MAX_EDGE / Math.max(videoWidth, videoHeight));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(videoWidth * scale);
  canvas.height = Math.round(videoHeight * scale);
  canvas.getContext('2d')!.drawImage(video, 0, 0, canvas.width, canvas.height);

  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Could not capture a picture'))), 'image/jpeg', 0.82);
  });
}

// The very first frame is often black or someone reaching for the button.
export function goodOpeningMoment(duration: number): number {
  return Number.isFinite(duration) ? Math.min(1.5, duration / 3) : 0;
}
