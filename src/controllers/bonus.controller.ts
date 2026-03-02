import { NextFunction, Request, Response } from 'express';

import { bonusQueue } from '../queue';
import {
  createAppError,
  spendBonus,
} from '../services/bonus.service';

export async function spendUserBonus(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const amount = Number(req.body?.amount);
    if (!Number.isInteger(amount) || amount <= 0) {
      throw createAppError('amount must be a positive integer', 400);
    }

    const requestId =
      (req.headers['idempotency-key'] as string)?.trim() ||
      (req.body?.requestId != null ? String(req.body.requestId).trim() : null);

    if (!requestId) {
      throw createAppError(
        'requestId (body.requestId or Idempotency-Key header) is required',
        400,
      );
    }

    const result = await spendBonus(req.params.id, amount, requestId);

    res.json({
      success: true,
      duplicated: result.duplicated,
    });
  } catch (error) {
    next(error);
  }
}

const EXPIRE_ACCRUALS_JOB_ID = 'expire-accruals';

export async function enqueueExpireAccrualsJob(
  _req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    await bonusQueue.add(
      'expireAccruals',
      { createdAt: new Date().toISOString() },
      {
        jobId: EXPIRE_ACCRUALS_JOB_ID,
        attempts: 3,
        backoff: { type: 'exponential', delay: 1000 },
      },
    );

    res.json({ queued: true });
  } catch (error) {
    next(error);
  }
}
