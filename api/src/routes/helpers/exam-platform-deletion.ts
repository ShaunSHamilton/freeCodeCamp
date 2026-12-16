import type { FastifyInstance } from 'fastify';

import { retryIfWriteConflict } from '../../utils/common-challenge-functions.js';
import { EXAM_PLATFORM } from '../../utils/env.js';

const retryDelay = 60_000;

async function deliver(
  fastify: FastifyInstance,
  userId: string,
  config: NonNullable<typeof EXAM_PLATFORM>
) {
  try {
    const response = await fetch(config.endpoint, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${config.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ userId }),
      redirect: 'error',
      signal: AbortSignal.timeout(3000)
    });
    if (response.status !== 204) {
      throw new Error(`Exam Platform deletion returned ${response.status}`);
    }
    await fastify.prisma.examPlatformDeletion.deleteMany({ where: { userId } });
  } catch (err) {
    fastify.log.error(err, 'Exam Platform deletion pending retry');
  }
}

export async function deleteUser(fastify: FastifyInstance, userId: string) {
  const { prisma } = fastify;
  const removeUser = () =>
    prisma.user.delete({
      where: { id: userId },
      select: { isDonating: true }
    });
  const removeRelated = () =>
    [
      prisma.userToken.deleteMany({ where: { userId } }),
      prisma.msUsername.deleteMany({ where: { userId } }),
      prisma.survey.deleteMany({ where: { userId } })
    ] as const;
  if (!EXAM_PLATFORM) {
    await Promise.all(removeRelated());
    return removeUser();
  }
  const [deleted] = await retryIfWriteConflict(() =>
    prisma.$transaction([
      removeUser(),
      ...removeRelated(),
      prisma.examPlatformDeletion.create({
        data: { userId, nextAttemptAt: new Date(Date.now() + retryDelay) }
      })
    ])
  );
  await deliver(fastify, userId, EXAM_PLATFORM);
  return deleted;
}

export async function retryExamPlatformDeletions(fastify: FastifyInstance) {
  const config = EXAM_PLATFORM;
  if (!config) return;
  const queue = fastify.prisma.examPlatformDeletion;
  const due = { lte: new Date() };
  const pending = await queue.findMany({
    where: { nextAttemptAt: due },
    orderBy: { nextAttemptAt: 'asc' },
    take: 10
  });
  await Promise.all(
    pending.map(async ({ userId }) => {
      const { count } = await queue.updateMany({
        where: { userId, nextAttemptAt: due },
        data: { nextAttemptAt: new Date(Date.now() + retryDelay) }
      });
      if (count) await deliver(fastify, userId, config);
    })
  );
}

export function startDeletionRetries(fastify: FastifyInstance) {
  if (!EXAM_PLATFORM) return;
  let running: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (running) return;
    running = retryExamPlatformDeletions(fastify)
      .catch((err: unknown) => {
        fastify.log.error(err, 'Could not retry Exam Platform deletions');
      })
      .finally(() => {
        running = undefined;
      });
  }, retryDelay);
  timer.unref();
  fastify.addHook('onClose', async () => {
    clearInterval(timer);
    await running;
  });
}
