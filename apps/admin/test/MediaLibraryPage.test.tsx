import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MediaLibraryPage } from '@/pages/MediaLibraryPage';

const { getMock, uploadMock, sendFileMock, captureFrameMock, deleteMock } = vi.hoisted(() => ({
  getMock: vi.fn(),
  uploadMock: vi.fn(),
  sendFileMock: vi.fn(),
  captureFrameMock: vi.fn(),
  deleteMock: vi.fn(),
}));

vi.mock('@/lib/api-client', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api-client')>('@/lib/api-client');
  return {
    ...actual,
    apiClient: { ...actual.apiClient, get: getMock, upload: uploadMock, sendFile: sendFileMock, delete: deleteMock },
  };
});

// jsdom can't play or draw a video.
vi.mock('@/lib/video-frame', () => ({ captureFrame: captureFrameMock, goodOpeningMoment: () => 0 }));

// Without this, MediaLibraryPage's real developer-mode.ts hook mounts better-auth's actual
// authClient.useSession() — a real nanostores-backed subscription whose store teardown is
// deferred by nanostores' own STORE_UNMOUNT_DELAY (1000ms), well past this test's own
// completion. That deferred cleanup (better-auth's cleanupBroadcastSetup) then fires during a
// later, unrelated test file after this one's jsdom environment is gone, throwing
// "ReferenceError: window is not defined" as an unhandled exception that fails the whole run —
// intermittent and file-order-dependent, exactly matching every other page's test file, which
// all already mock this for the same reason.
vi.mock('@/lib/auth-client', () => ({
  authClient: { useSession: () => ({ data: { user: { role: 'admin' } } }) },
}));

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <MediaLibraryPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('MediaLibraryPage', () => {
  beforeEach(() => {
    getMock.mockReset();
    uploadMock.mockReset();
    sendFileMock.mockReset();
    captureFrameMock.mockReset();
    URL.createObjectURL = vi.fn(() => 'blob:chosen');
    URL.revokeObjectURL = vi.fn();
    deleteMock.mockReset();
  });

  it('lists uploaded media with dimensions and size', async () => {
    getMock.mockResolvedValue([
      {
        id: 'm-1',
        filename: 'photo.png',
        contentType: 'image/png',
        size: 2048,
        width: 256,
        height: 128,
        altText: null,
      },
    ]);

    renderPage();

    await waitFor(() => expect(screen.getByText('photo.png')).toBeInTheDocument());
    expect(screen.getByText('256×128 · 2 KB')).toBeInTheDocument();
  });

  it('shows an empty state when there is no media', async () => {
    getMock.mockResolvedValue([]);

    renderPage();

    await waitFor(() => expect(screen.getByText('No unfiled media')).toBeInTheDocument());
  });

  it('uploads a file through the dialog and refetches the list', async () => {
    let uploaded = false;
    getMock.mockImplementation((path: string) => {
      if (path === '/api/v1/admin/settings') return Promise.resolve(null);
      if (path.startsWith('/api/v1/admin/media-folders')) return Promise.resolve([]);
      if (!uploaded) return Promise.resolve([]);
      return Promise.resolve([
        {
          id: 'm-1',
          filename: 'photo.png',
          contentType: 'image/png',
          size: 1024,
          width: 10,
          height: 10,
          altText: null,
        },
      ]);
    });
    uploadMock.mockImplementation(() => {
      uploaded = true;
      return Promise.resolve({ id: 'm-1' });
    });

    renderPage();
    await waitFor(() => expect(screen.getByText('No unfiled media')).toBeInTheDocument());

    await userEvent.click(screen.getByRole('button', { name: 'Upload media' }));
    const dialog = screen.getByRole('dialog');
    const file = new File(['x'], 'photo.png', { type: 'image/png' });
    await userEvent.upload(screen.getByLabelText('File'), file);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Upload' }));

    await waitFor(() => expect(uploadMock).toHaveBeenCalledTimes(1));
    const [path, formData] = uploadMock.mock.calls[0] as [string, FormData];
    expect(path).toBe('/api/v1/admin/media');
    expect(formData.get('file')).toBe(file);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  describe('videos', () => {
    const video = {
      id: 'v-1',
      filename: 'story.mp4',
      contentType: 'video/mp4',
      size: 5 * 1024 * 1024,
      width: 720,
      height: 1280,
      duration: 62.4,
      hasPoster: true,
      altText: null,
      updatedAt: '2026-12-25T10:00:00.000Z',
    };

    async function chooseVideo(file: File) {
      renderPage();
      await waitFor(() => expect(screen.getByText('No unfiled media')).toBeInTheDocument());
      await userEvent.click(screen.getByRole('button', { name: 'Upload media' }));
      await userEvent.upload(screen.getByLabelText('File'), file);
      return screen.getByRole('dialog');
    }

    it('uploads the file as it is and saves the chosen moment as its cover', async () => {
      getMock.mockResolvedValue([]);
      sendFileMock.mockResolvedValue({ id: 'v-1' });
      const picture = new Blob(['jpeg']);
      captureFrameMock.mockResolvedValue(picture);

      const file = new File(['x'], 'my story.mov', { type: 'video/quicktime' });
      const dialog = await chooseVideo(file);
      const player = dialog.querySelector('video')!;
      expect(player).toHaveAttribute('src', 'blob:chosen');
      fireEvent.loadedData(player);
      await userEvent.click(within(dialog).getByRole('button', { name: 'Upload' }));

      await waitFor(() => expect(sendFileMock).toHaveBeenCalledTimes(2));
      expect(sendFileMock.mock.calls[0]!.slice(0, 3)).toEqual([
        'POST',
        '/api/v1/admin/media/videos?filename=my+story.mov',
        file,
      ]);
      expect(sendFileMock.mock.calls[1]).toEqual(['PUT', '/api/v1/admin/media/v-1/poster', picture]);
      expect(uploadMock).not.toHaveBeenCalled();
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    });

    it('still uploads a video this browser cannot show, without a cover', async () => {
      getMock.mockResolvedValue([]);
      sendFileMock.mockResolvedValue({ id: 'v-1' });
      const dialog = await chooseVideo(new File(['x'], 'story.mp4', { type: 'video/mp4' }));
      fireEvent.error(dialog.querySelector('video')!);
      expect(within(dialog).getByText(/will have no cover picture/)).toBeInTheDocument();
      await userEvent.click(within(dialog).getByRole('button', { name: 'Upload' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      expect(sendFileMock).toHaveBeenCalledTimes(1);
    });

    it('refuses one over the limit before sending any of it, and shows what the server says is wrong', async () => {
      getMock.mockResolvedValue([]);
      const tooBig = new File(['x'], 'long.mp4', { type: 'video/mp4' });
      Object.defineProperty(tooBig, 'size', { value: 96 * 1024 * 1024 });
      const dialog = await chooseVideo(tooBig);
      expect(within(dialog).getByRole('alert')).toHaveTextContent('This video is 96.0 MB. The limit is 95 MB.');
      await userEvent.click(within(dialog).getByRole('button', { name: 'Upload' }));
      expect(sendFileMock).not.toHaveBeenCalled();

      const { ApiError } = await import('@/lib/api-client');
      sendFileMock.mockRejectedValue(new ApiError(400, "This video is in the iPhone's HEVC format"));
      await userEvent.upload(screen.getByLabelText('File'), new File(['x'], 'b.mp4', { type: 'video/mp4' }));
      expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();
      await userEvent.click(within(dialog).getByRole('button', { name: 'Upload' }));
      await waitFor(() => expect(within(dialog).getByRole('alert')).toHaveTextContent('HEVC'));
    });

    it('shows its cover, length and size, plays in the preview, and can take a new cover', async () => {
      getMock.mockImplementation((path: string) =>
        Promise.resolve(path === '/api/v1/admin/settings' ? null : path.includes('media-folders') ? [] : [video]),
      );
      renderPage();
      await waitFor(() => expect(screen.getByText('720×1280 · 1:02 · 5.0 MB')).toBeInTheDocument());
      expect(screen.getByAltText('story.mp4')).toHaveAttribute(
        'src',
        expect.stringContaining('/api/v1/admin/media/v-1/poster?v=2026-12-25T10%3A00%3A00.000Z'),
      );

      await userEvent.click(screen.getByRole('button', { name: 'View story.mp4 full size' }));
      const preview = await screen.findByRole('dialog');
      expect(preview.querySelector('video')).toHaveAttribute('src', expect.stringContaining('/api/v1/admin/media/v-1/file'));
      await userEvent.keyboard('{Escape}');

      captureFrameMock.mockResolvedValue(new Blob(['jpeg']));
      sendFileMock.mockResolvedValue(video);
      await userEvent.click(screen.getByRole('button', { name: 'Manage story.mp4' }));
      await userEvent.click(screen.getByRole('menuitem', { name: /Edit details/ }));
      const details = await screen.findByRole('dialog');
      const save = within(details).getByRole('button', { name: 'Use this moment as the cover' });
      expect(save).toBeDisabled();
      fireEvent.loadedData(details.querySelector('video')!);
      await userEvent.click(save);
      await waitFor(() =>
        expect(sendFileMock).toHaveBeenCalledWith('PUT', '/api/v1/admin/media/v-1/poster', expect.any(Blob)),
      );
    });
  });

  it('deletes a media item after confirming in the alert dialog', async () => {
    getMock.mockResolvedValue([
      {
        id: 'm-1',
        filename: 'photo.png',
        contentType: 'image/png',
        size: 1024,
        width: 10,
        height: 10,
        altText: null,
      },
    ]);
    deleteMock.mockResolvedValue(undefined);

    renderPage();
    await waitFor(() => expect(screen.getByText('photo.png')).toBeInTheDocument());

    await userEvent.click(screen.getByRole('button', { name: 'Manage photo.png' }));
    await userEvent.click(screen.getByRole('menuitem', { name: /Delete/ }));
    const alert = await screen.findByRole('alertdialog');
    expect(within(alert).getByText('Delete "photo.png"?')).toBeInTheDocument();
    await userEvent.click(within(alert).getByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(deleteMock).toHaveBeenCalledWith('/api/v1/admin/media/m-1'));
  });

  it('filters the grid by filename search', async () => {
    getMock.mockResolvedValue([
      { id: 'm-1', filename: 'photo.png', contentType: 'image/png', size: 1024, width: 10, height: 10, altText: null },
      { id: 'm-2', filename: 'banner.jpg', contentType: 'image/jpeg', size: 2048, width: 20, height: 20, altText: null },
    ]);

    renderPage();
    await waitFor(() => expect(screen.getByText('photo.png')).toBeInTheDocument());
    expect(screen.getByText('banner.jpg')).toBeInTheDocument();

    await userEvent.type(screen.getByPlaceholderText('Search media…'), 'photo');

    expect(screen.getByText('photo.png')).toBeInTheDocument();
    expect(screen.queryByText('banner.jpg')).not.toBeInTheDocument();
  });

  it('switches to list view and shows the same items in a table', async () => {
    getMock.mockResolvedValue([
      { id: 'm-1', filename: 'photo.png', contentType: 'image/png', size: 1024, width: 10, height: 10, altText: null },
    ]);

    renderPage();
    await waitFor(() => expect(screen.getByText('photo.png')).toBeInTheDocument());

    await userEvent.click(screen.getByRole('button', { name: 'List view' }));

    expect(screen.getByRole('table')).toBeInTheDocument();
    expect(screen.getByText('photo.png')).toBeInTheDocument();
  });

  it('opens a full-size preview dialog when a grid thumbnail is clicked', async () => {
    getMock.mockResolvedValue([
      {
        id: 'm-1',
        filename: 'photo.png',
        contentType: 'image/png',
        size: 1024,
        width: 100,
        height: 50,
        altText: 'A nice photo',
      },
    ]);

    renderPage();
    await waitFor(() => expect(screen.getByText('photo.png')).toBeInTheDocument());

    await userEvent.click(screen.getByRole('button', { name: 'View photo.png full size' }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('photo.png')).toBeInTheDocument();
    const image = within(dialog).getByAltText('A nice photo');
    expect(image).toHaveAttribute('src', expect.stringContaining('/api/v1/admin/media/m-1/file'));
  });

  it('opens the same preview dialog from the list view filename', async () => {
    getMock.mockResolvedValue([
      { id: 'm-1', filename: 'photo.png', contentType: 'image/png', size: 1024, width: 100, height: 50, altText: null },
    ]);

    renderPage();
    await waitFor(() => expect(screen.getByText('photo.png')).toBeInTheDocument());
    await userEvent.click(screen.getByRole('button', { name: 'List view' }));

    await userEvent.click(screen.getByRole('button', { name: 'View photo.png full size' }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByAltText('photo.png')).toBeInTheDocument();
  });

  it('does not delete when the alert dialog is cancelled', async () => {
    getMock.mockResolvedValue([
      {
        id: 'm-1',
        filename: 'photo.png',
        contentType: 'image/png',
        size: 1024,
        width: 10,
        height: 10,
        altText: null,
      },
    ]);

    renderPage();
    await waitFor(() => expect(screen.getByText('photo.png')).toBeInTheDocument());

    await userEvent.click(screen.getByRole('button', { name: 'Manage photo.png' }));
    await userEvent.click(screen.getByRole('menuitem', { name: /Delete/ }));
    const alert = await screen.findByRole('alertdialog');
    await userEvent.click(within(alert).getByRole('button', { name: 'Cancel' }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(deleteMock).not.toHaveBeenCalled();
  });

  it('"View all media" shows every item regardless of folder, not just the current one', async () => {
    getMock.mockImplementation((path: string) => {
      if (path.includes('folderId=unfiled')) {
        return Promise.resolve([
          { id: 'm-unfiled', filename: 'unfiled.png', contentType: 'image/png', size: 1024, width: 10, height: 10, altText: null },
        ]);
      }
      // No folderId param at all = every item, across every folder.
      return Promise.resolve([
        { id: 'm-unfiled', filename: 'unfiled.png', contentType: 'image/png', size: 1024, width: 10, height: 10, altText: null },
        { id: 'm-foldered', filename: 'in-folder.png', contentType: 'image/png', size: 1024, width: 10, height: 10, altText: null },
      ]);
    });

    renderPage();
    await waitFor(() => expect(screen.getByText('unfiled.png')).toBeInTheDocument());
    expect(screen.queryByText('in-folder.png')).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'View all media' }));
    await waitFor(() => expect(screen.getByText('in-folder.png')).toBeInTheDocument());
    expect(screen.getByText('unfiled.png')).toBeInTheDocument();
  });

  it('paginates a large media grid instead of rendering everything at once', async () => {
    getMock.mockResolvedValue(
      Array.from({ length: 30 }, (_, i) => ({
        id: `m-${i}`,
        filename: `photo-${String(i).padStart(2, '0')}.png`,
        contentType: 'image/png',
        size: 1024,
        width: 10,
        height: 10,
        altText: null,
      })),
    );

    renderPage();
    await waitFor(() => expect(screen.getByText('photo-00.png')).toBeInTheDocument());

    expect(screen.getByText('Showing 1–24 of 30')).toBeInTheDocument();
    expect(screen.queryByText('photo-25.png')).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(screen.getByText('photo-25.png')).toBeInTheDocument());
    expect(screen.queryByText('photo-00.png')).not.toBeInTheDocument();
  });
});
