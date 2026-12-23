interface Schedulable {
  status?: string | undefined;
  publishAt?: Date | null | undefined;
}

// Moving something from published back to draft must stick. Its publishAt is kept when it publishes
// (it is the publish date the public API reports), so without this the next sweep would find a
// draft whose date has already passed and publish it again. A date still in the future is a new
// schedule and is left alone, as is a draft that was never published.
export function dropElapsedSchedule<T extends Schedulable>(current: Schedulable, input: T): T {
  if (current.status !== 'published' || input.status !== 'draft') return input;
  const publishAt = input.publishAt === undefined ? current.publishAt : input.publishAt;
  return publishAt && publishAt.getTime() <= Date.now() ? { ...input, publishAt: null } : input;
}
