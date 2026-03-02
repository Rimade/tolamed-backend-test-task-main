import { Op } from 'sequelize';
import { Queue, Worker } from 'bullmq';

import { BonusTransaction } from './models/BonusTransaction';
import { redis } from './redis';
import { spendExpireAccrual } from './services/bonus.service';

const queueConnection = redis.duplicate();

export const bonusQueue = new Queue('bonusQueue', {
  connection: queueConnection,
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: 'exponential', delay: 1000 },
  },
});

/** Выполняет бизнес-логику истечения начислений (для worker и тестов). */
export async function processExpireAccruals(): Promise<void> {
  const now = new Date();
  const expiredAccruals = await BonusTransaction.findAll({
    where: {
      type: 'accrual',
      expires_at: { [Op.lt]: now },
    },
  });

  for (const accrual of expiredAccruals) {
    const requestId = `expire:${accrual.id}`;
    await spendExpireAccrual(
      accrual.user_id,
      accrual.amount,
      requestId,
    );
  }
}

let expireAccrualsWorker: Worker | null = null;

export function startExpireAccrualsWorker(): Worker {
  if (expireAccrualsWorker) {
    return expireAccrualsWorker;
  }

  expireAccrualsWorker = new Worker(
    'bonusQueue',
    async (job) => {
      if (job.name === 'expireAccruals') {
        await processExpireAccruals();
      }
    },
    {
      connection: redis.duplicate(),
    },
  );

  expireAccrualsWorker.on('failed', (job, err) => {
    console.error(`[worker] failed, jobId=${job?.id}`, err);
  });

  return expireAccrualsWorker;
}
