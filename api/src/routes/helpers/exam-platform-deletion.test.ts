import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import {
  defaultUserId,
  devLogin,
  setupServer,
  superRequest
} from '../../../vitest.utils.js';
import { retryExamPlatformDeletions } from './exam-platform-deletion.js';

vi.mock('../../utils/env.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../utils/env.js')>()),
  EXAM_PLATFORM: {
    endpoint: 'https://auth-api.example.org/auth/fcc/candidate',
    token: 'a'.repeat(64)
  }
}));

describe('Exam Platform account deletion', () => {
  setupServer();
  const send = vi.fn<typeof fetch>();
  let setCookies: string[];

  beforeEach(async () => {
    setCookies = await devLogin();
    vi.stubGlobal('fetch', send);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    send.mockReset();
    await fastifyTestInstance.prisma.examPlatformDeletion.deleteMany();
  });

  test.each([
    ['POST', '/account/delete', 200],
    ['DELETE', `/users/${defaultUserId}`, 204]
  ] as const)(
    '%s notifies only after committing deletion',
    async (method, path, status) => {
      const prisma = fastifyTestInstance.prisma;
      send.mockImplementationOnce(async () => {
        expect(
          await prisma.user.findUnique({ where: { id: defaultUserId } })
        ).toBeNull();
        expect(await prisma.examPlatformDeletion.count()).toBe(1);
        return new Response(null, { status: 204 });
      });
      const response = await superRequest(path, { method, setCookies });
      expect(response.status).toBe(status);
      expect(send).toHaveBeenCalledExactlyOnceWith(
        'https://auth-api.example.org/auth/fcc/candidate',
        {
          method: 'DELETE',
          headers: {
            Authorization: `Bearer ${'a'.repeat(64)}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ userId: defaultUserId }),
          redirect: 'error',
          signal: expect.any(AbortSignal) as unknown
        }
      );
      expect(await prisma.examPlatformDeletion.count()).toBe(0);
    }
  );

  test('concurrent requests deliver one deletion', async () => {
    send.mockResolvedValue(new Response(null, { status: 204 }));
    const results = await Promise.all([
      superRequest('/account/delete', { method: 'POST', setCookies }),
      superRequest(`/users/${defaultUserId}`, { method: 'DELETE', setCookies })
    ]);
    expect([200, 401]).toContain(results[0].status);
    expect([204, 401, 404]).toContain(results[1].status);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await fastifyTestInstance.prisma.examPlatformDeletion.count()).toBe(
      0
    );
  });

  test('only retries pending deliveries and removes them after acknowledgement', async () => {
    const queue = fastifyTestInstance.prisma.examPlatformDeletion;
    send
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const response = await superRequest('/account/delete', {
      method: 'POST',
      setCookies
    });
    expect(response.status).toBe(200);
    expect(await queue.count()).toBe(1);
    await retryExamPlatformDeletions(fastifyTestInstance);
    expect(send).toHaveBeenCalledTimes(1);
    for (const remaining of [1, 0]) {
      await queue.updateMany({ data: { nextAttemptAt: new Date(0) } });
      await retryExamPlatformDeletions(fastifyTestInstance);
      expect(await queue.count()).toBe(remaining);
    }
    expect(send).toHaveBeenCalledTimes(3);
  });

  test('rolls back account deletion if queueing fails', async () => {
    const prisma = fastifyTestInstance.prisma;
    await prisma.examPlatformDeletion.create({
      data: { userId: defaultUserId }
    });
    const response = await superRequest('/account/delete', {
      method: 'POST',
      setCookies
    });
    expect(response.status).toBe(500);
    expect(
      await prisma.user.findUnique({ where: { id: defaultUserId } })
    ).not.toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  test('never enqueues a different user or a progress reset', async () => {
    const denied = await superRequest('/users/5bd30e0f1caf6ac3ddddddb6', {
      method: 'DELETE',
      setCookies
    });
    expect(denied.status).toBe(403);
    const reset = await superRequest('/account/reset-progress', {
      method: 'POST',
      setCookies
    });
    expect(reset.status).toBe(200);
    expect(send).not.toHaveBeenCalled();
    expect(await fastifyTestInstance.prisma.examPlatformDeletion.count()).toBe(
      0
    );
  });
});
