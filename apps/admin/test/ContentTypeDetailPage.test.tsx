import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { toast } from 'sonner';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '@/lib/api-client';
import { ContentTypeDetailPage } from '@/pages/ContentTypeDetailPage';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const { getMock, postMock, patchMock, deleteMock } = vi.hoisted(() => ({
  getMock: vi.fn(),
  postMock: vi.fn(),
  patchMock: vi.fn(),
  deleteMock: vi.fn(),
}));

vi.mock('@/lib/api-client', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api-client')>('@/lib/api-client');
  return {
    ...actual,
    apiClient: { ...actual.apiClient, get: getMock, post: postMock, patch: patchMock, delete: deleteMock },
  };
});

vi.mock('@/lib/auth-client', () => ({
  authClient: { useSession: () => ({ data: { user: { role: 'admin' } } }) },
}));

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={['/content-types/ct-1/schema']}>
        <Routes>
          <Route path="/content-types/:contentTypeId/schema" element={<ContentTypeDetailPage />} />
          <Route path="/content-types" element={<div>Content types list</div>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('ContentTypeDetailPage', () => {
  beforeEach(() => {
    getMock.mockReset();
    postMock.mockReset();
    patchMock.mockReset();
    deleteMock.mockReset();
  });

  it('fetches the content type and its fields scoped by contentTypeId', async () => {
    getMock.mockImplementation((path: string) => {
      if (path.endsWith('/fields')) {
        return Promise.resolve([
          { id: 'f-1', name: 'title', label: 'Title', fieldType: 'text', required: true },
        ]);
      }
      return Promise.resolve({ id: 'ct-1', name: 'Blog Post', slug: 'blog-post' });
    });

    renderPage();

    // The "Schema" heading is static, not data-dependent, so waiting on it alone would resolve
    // before the fields have actually loaded — wait on the field data itself instead.
    await waitFor(() => expect(screen.getByText('title')).toBeInTheDocument());
    expect(screen.getByRole('heading', { name: 'Schema' })).toBeInTheDocument();
    expect(screen.getByText('Title')).toBeInTheDocument();
    expect(getMock).toHaveBeenCalledWith('/api/v1/admin/content-types/ct-1/fields');
    expect(getMock).toHaveBeenCalledWith('/api/v1/admin/content-types/ct-1');
  });

  it('adds a field through the dialog, defaulting to type=text and required=false', async () => {
    getMock.mockImplementation((path: string) => {
      if (path.endsWith('/fields')) return Promise.resolve([]);
      return Promise.resolve({ id: 'ct-1', name: 'Blog Post', slug: 'blog-post' });
    });
    postMock.mockResolvedValue({
      id: 'f-1',
      name: 'title',
      label: 'Title',
      fieldType: 'text',
      required: false,
    });

    renderPage();
    await waitFor(() => expect(screen.getByText('No fields yet')).toBeInTheDocument());

    await userEvent.click(screen.getByRole('button', { name: 'Add field' }));
    const dialog = screen.getByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText('Name'), 'title');
    await userEvent.type(within(dialog).getByLabelText('Label'), 'Title');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Add field' }));

    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith('/api/v1/admin/content-types/ct-1/fields', {
        name: 'title',
        label: 'Title',
        fieldType: 'text',
        required: false,
        config: null,
      }),
    );
  });

  it('adds a select field with configured options', async () => {
    getMock.mockImplementation((path: string) => {
      if (path.endsWith('/fields')) return Promise.resolve([]);
      if (path === '/api/v1/admin/content-types') return Promise.resolve([]);
      return Promise.resolve({ id: 'ct-1', name: 'Blog Post', slug: 'blog-post' });
    });
    postMock.mockResolvedValue({
      id: 'f-1',
      name: 'status',
      label: 'Status',
      fieldType: 'select',
      required: false,
      config: { options: ['open', 'closed'] },
    });

    renderPage();
    await waitFor(() => expect(screen.getByText('No fields yet')).toBeInTheDocument());

    await userEvent.click(screen.getByRole('button', { name: 'Add field' }));
    const dialog = screen.getByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText('Name'), 'status');
    await userEvent.type(within(dialog).getByLabelText('Label'), 'Status');

    await userEvent.click(within(dialog).getByLabelText('Type'));
    await userEvent.click(screen.getByRole('option', { name: 'select' }));

    await userEvent.type(within(dialog).getByPlaceholderText('option value'), 'open');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Add' }));
    await userEvent.type(within(dialog).getByPlaceholderText('option value'), 'closed');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Add' }));

    await userEvent.click(within(dialog).getByRole('button', { name: 'Add field' }));

    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith('/api/v1/admin/content-types/ct-1/fields', {
        name: 'status',
        label: 'Status',
        fieldType: 'select',
        required: false,
        config: { options: ['open', 'closed'] },
      }),
    );
  });

  it('adds a url field with the Media Library picker off, and turns it on only when asked', async () => {
    getMock.mockImplementation((path: string) => {
      if (path.endsWith('/fields')) return Promise.resolve([]);
      if (path === '/api/v1/admin/content-types') return Promise.resolve([]);
      return Promise.resolve({ id: 'ct-1', name: 'Blog Post', slug: 'blog-post' });
    });
    postMock.mockResolvedValue({ id: 'f-1' });
    renderPage();
    await waitFor(() => expect(screen.getByText('No fields yet')).toBeInTheDocument());

    const addUrlField = async (name: string, allowMedia: boolean) => {
      await userEvent.click(screen.getByRole('button', { name: 'Add field' }));
      const dialog = screen.getByRole('dialog');
      await userEvent.type(within(dialog).getByLabelText('Name'), name);
      await userEvent.type(within(dialog).getByLabelText('Label'), name);
      await userEvent.click(within(dialog).getByLabelText('Type'));
      await userEvent.click(screen.getByRole('option', { name: 'url' }));
      const checkbox = within(dialog).getByRole('checkbox', { name: /Allow choosing a file from the Media Library/ });
      expect(checkbox).not.toBeChecked();
      if (allowMedia) await userEvent.click(checkbox);
      await userEvent.click(within(dialog).getByRole('button', { name: 'Add field' }));
    };

    await addUrlField('link', false);
    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith('/api/v1/admin/content-types/ct-1/fields', {
        name: 'link', label: 'link', fieldType: 'url', required: false, config: null,
      }),
    );
    await addUrlField('banner', true);
    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith('/api/v1/admin/content-types/ct-1/fields', {
        name: 'banner', label: 'banner', fieldType: 'url', required: false, config: { allowMedia: true },
      }),
    );
  });

  it('lets a media field take videos, and leaves an ordinary one as images only', async () => {
    getMock.mockImplementation((path: string) => {
      if (path.endsWith('/fields')) return Promise.resolve([]);
      return Promise.resolve({ id: 'ct-1', name: 'Blog Post', slug: 'blog-post' });
    });
    postMock.mockResolvedValue({ id: 'f-1' });
    renderPage();
    await waitFor(() => expect(screen.getByText('No fields yet')).toBeInTheDocument());

    const addMediaField = async (name: string, choice: string | null) => {
      await userEvent.click(screen.getByRole('button', { name: 'Add field' }));
      const dialog = screen.getByRole('dialog');
      await userEvent.type(within(dialog).getByLabelText('Name'), name);
      await userEvent.type(within(dialog).getByLabelText('Label'), name);
      await userEvent.click(within(dialog).getByLabelText('Type'));
      await userEvent.click(screen.getByRole('option', { name: 'media' }));
      if (choice) {
        await userEvent.click(within(dialog).getByLabelText('What can be chosen'));
        await userEvent.click(screen.getByRole('option', { name: choice }));
      }
      await userEvent.click(within(dialog).getByRole('button', { name: 'Add field' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    };

    await addMediaField('photo', null);
    await addMediaField('clip', 'Videos');
    expect(postMock.mock.calls.map(([, body]) => (body as { config: unknown }).config)).toEqual([null, { mediaKind: 'video' }]);
  });

  it('edits a content type, including its route pattern, through the edit dialog', async () => {
    getMock.mockImplementation((path: string) => {
      if (path.endsWith('/fields')) return Promise.resolve([]);
      return Promise.resolve({ id: 'ct-1', name: 'Blog Post', slug: 'blog-post', routePattern: null, singleFeatured: false });
    });
    patchMock.mockResolvedValue({
      id: 'ct-1',
      name: 'Blog Post',
      slug: 'blog-post',
      routePattern: '/blog/{slug}',
    });

    renderPage();
    // Wait for the content type to actually load — the "Schema" heading is static and would
    // resolve immediately, before the Edit button (which needs contentType data) exists.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument());

    await userEvent.click(screen.getByRole('button', { name: 'Edit' }));
    const dialog = screen.getByRole('dialog');
    // userEvent.type interprets a bare "{" as special-key syntax (closing "}" alone is
    // literal), so a real "{slug}" is typed as "{{slug}" — see testing-library/user-event's
    // own docs on escaping curly braces.
    await userEvent.type(within(dialog).getByLabelText('Route pattern'), '/blog/{{slug}');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save changes' }));

    await waitFor(() =>
      expect(patchMock).toHaveBeenCalledWith('/api/v1/admin/content-types/ct-1', {
        name: 'Blog Post',
        slug: 'blog-post',
        description: null,
        routePattern: '/blog/{slug}',
        singleFeatured: false,
      }),
    );
  });

  it('turns on "Only one featured entry", explaining what happens to entries already featured', async () => {
    getMock.mockImplementation((path: string) => {
      if (path.endsWith('/fields')) return Promise.resolve([]);
      return Promise.resolve({ id: 'ct-1', name: 'Hero', slug: 'hero', routePattern: null, singleFeatured: false });
    });
    patchMock.mockResolvedValue({ id: 'ct-1', name: 'Hero', slug: 'hero', routePattern: null, singleFeatured: true });

    renderPage();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument());
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }));
    const dialog = screen.getByRole('dialog');
    await userEvent.click(within(dialog).getByRole('switch', { name: 'Only one featured entry' }));
    expect(within(dialog).getByText(/only the most recently updated featured entry stays featured/)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save changes' }));

    await waitFor(() =>
      expect(patchMock).toHaveBeenCalledWith(
        '/api/v1/admin/content-types/ct-1',
        expect.objectContaining({ singleFeatured: true }),
      ),
    );
  });

  it('surfaces the server-side collision error when saving a duplicate route pattern', async () => {
    getMock.mockImplementation((path: string) => {
      if (path.endsWith('/fields')) return Promise.resolve([]);
      return Promise.resolve({ id: 'ct-1', name: 'Blog Post', slug: 'blog-post', routePattern: null });
    });
    patchMock.mockRejectedValue(
      new ApiError(400, 'That route pattern is already used by another content type.'),
    );

    renderPage();
    // Wait for the content type to actually load — the "Schema" heading is static and would
    // resolve immediately, before the Edit button (which needs contentType data) exists.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument());

    await userEvent.click(screen.getByRole('button', { name: 'Edit' }));
    const dialog = screen.getByRole('dialog');
    // userEvent.type interprets a bare "{" as special-key syntax (closing "}" alone is
    // literal), so a real "{slug}" is typed as "{{slug}" — see testing-library/user-event's
    // own docs on escaping curly braces.
    await userEvent.type(within(dialog).getByLabelText('Route pattern'), '/blog/{{slug}');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save changes' }));

    await waitFor(() =>
      expect(screen.getByText('That route pattern is already used by another content type.')).toBeInTheDocument(),
    );
  });

  it('deletes the content type after confirming, and navigates back to the list', async () => {
    getMock.mockImplementation((path: string) => {
      if (path.endsWith('/fields')) return Promise.resolve([]);
      return Promise.resolve({ id: 'ct-1', name: 'Blog Post', slug: 'blog-post', routePattern: null });
    });
    deleteMock.mockResolvedValue(undefined);

    renderPage();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Delete content type' })).toBeInTheDocument(),
    );

    await userEvent.click(screen.getByRole('button', { name: 'Delete content type' }));
    const alert = await screen.findByRole('alertdialog');
    expect(within(alert).getByText('Delete "Blog Post"?')).toBeInTheDocument();
    await userEvent.click(within(alert).getByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(deleteMock).toHaveBeenCalledWith('/api/v1/admin/content-types/ct-1'));
    await waitFor(() => expect(screen.getByText('Content types list')).toBeInTheDocument());
  });

  it('surfaces the 409 reference-conflict error instead of deleting', async () => {
    getMock.mockImplementation((path: string) => {
      if (path.endsWith('/fields')) return Promise.resolve([]);
      return Promise.resolve({ id: 'ct-1', name: 'Author', slug: 'author', routePattern: null });
    });
    deleteMock.mockRejectedValue(
      new ApiError(409, 'Another content type has a reference field targeting this one. Repoint or remove it first.'),
    );

    renderPage();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Delete content type' })).toBeInTheDocument(),
    );

    await userEvent.click(screen.getByRole('button', { name: 'Delete content type' }));
    const alert = await screen.findByRole('alertdialog');
    await userEvent.click(within(alert).getByRole('button', { name: 'Delete' }));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'Another content type has a reference field targeting this one. Repoint or remove it first.',
      ),
    );
    // The page itself is unaffected — no navigation away, still showing the content type's schema.
    expect(screen.getByRole('heading', { name: 'Schema' })).toBeInTheDocument();
  });
});
