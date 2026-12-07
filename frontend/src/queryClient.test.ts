import { describe, it, expect, vi, afterEach } from 'vitest';
import { queryClient } from './queryClient';
import { flushPending } from './test/render';

const notAMember = {
  isAxiosError: true,
  response: {
    status: 403,
    data: { detail: 'Not a member of this organization', code: 'not_member' },
  },
};

/** Fails a query with an Error that has these fields, as axios's errors do. */
async function failWith(key: unknown[], fields: object) {
  const error = Object.assign(new Error('Request failed'), fields);
  await queryClient
    .fetchQuery({ queryKey: key, queryFn: () => Promise.reject(error), retry: false })
    .catch(() => {});
}

describe('queryClient', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    queryClient.clear();
  });

  // Without the refetch, a removed member keeps the organization's cached pages,
  // and a page not visited yet shows the refusal as an empty result.
  it('refetches the organizations on a "not a member" error, at most every ten seconds', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-10T10:00:00Z'));
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');

    await failWith(['labels', 'w1'], notAMember);
    expect(invalidate.mock.calls.map((c) => c[0]?.queryKey)).toEqual([
      ['organizations'],
      ['organization'],
      ['workspaces'],
      ['workspace'],
      ['datasets'],
      ['dataset'],
    ]);

    // The refusals that the refetch brings back do not start another refetch
    // straight away.
    invalidate.mockClear();
    await failWith(['organization', 'lab'], notAMember);
    expect(invalidate).not.toHaveBeenCalled();

    // Later, the organization's own refusal refreshes everything but itself.
    vi.setSystemTime(new Date('2026-10-10T10:00:30Z'));
    await failWith(['organization', 'lab'], notAMember);
    expect(invalidate.mock.calls.map((c) => c[0]?.queryKey)).toEqual([
      ['organizations'],
      ['workspaces'],
      ['workspace'],
      ['datasets'],
      ['dataset'],
    ]);
  });

  // An organization deleted elsewhere: without the refetch its pages keep their
  // data, and every action fails with "Workspace not found".
  it('refetches the organizations after a "Workspace not found" error', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-10T12:00:00Z'));
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    await failWith(['datasets', 'w1'], {
      isAxiosError: true,
      response: {
        status: 404,
        data: { detail: 'Workspace not found', code: 'workspace_not_found' },
      },
    });
    // The failed query was a dataset list, so it is not asked again at once.
    expect(invalidate.mock.calls.map((c) => c[0]?.queryKey)).toEqual([
      ['organizations'],
      ['organization'],
      ['workspaces'],
      ['workspace'],
      ['dataset'],
    ]);
  });

  it('does not refetch the organizations after other errors', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    // Later than the refetches above, so that the ten-second limit does not
    // hide one here.
    vi.setSystemTime(new Date('2026-10-10T14:00:00Z'));
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    await failWith(['labels', 'w1'], { isAxiosError: true, response: { status: 404 } });
    // The code decides, not the words: a reworded message changes nothing, and
    // the same words without the code are another refusal.
    await failWith(['labels', 'w1'], {
      isAxiosError: true,
      response: { status: 403, data: { detail: 'Not a member of this organization' } },
    });
    await failWith(['labels', 'w1'], {
      isAxiosError: true,
      response: { status: 404, data: { detail: 'Label not found', code: 'model_not_found' } },
    });
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('reads the code, whatever the words', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-10T13:00:00Z'));
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    await failWith(['labels', 'w1'], {
      isAxiosError: true,
      response: { status: 403, data: { detail: 'You were removed.', code: 'not_member' } },
    });
    expect(invalidate.mock.calls.map((c) => c[0]?.queryKey)).toEqual([
      ['organizations'],
      ['organization'],
      ['workspaces'],
      ['workspace'],
      ['datasets'],
      ['dataset'],
    ]);
  });

  // By default an offline query pauses with no data and no error, which pages
  // would show as an empty or missing result.
  it('sends queries while offline, so that they fail instead of waiting unseen', () => {
    expect(queryClient.getDefaultOptions().queries?.networkMode).toBe('always');
  });

  // By default a mutation made offline is paused and sent when the network
  // returns, so an abandoned Delete would still happen later.
  it('sends a mutation made offline at once, and never replays it', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const { onlineManager } = await import('@tanstack/react-query');
    onlineManager.setOnline(false);
    const send = vi.fn().mockRejectedValue(new Error('Network Error'));
    const outcome = queryClient
      .getMutationCache()
      .build(queryClient, { mutationFn: send })
      .execute(undefined)
      .catch((err: Error) => err.message);
    expect(await outcome).toBe('Network Error');
    expect(send).toHaveBeenCalledTimes(1);
    onlineManager.setOnline(true);
    await flushPending();
    expect(send).toHaveBeenCalledTimes(1);
  });
});
