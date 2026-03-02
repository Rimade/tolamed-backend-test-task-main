import { Op } from 'sequelize';
import { Transaction } from 'sequelize';

import { sequelize } from '../db';
import { BonusTransaction } from '../models/BonusTransaction';

type AppError = Error & { status?: number };

export function createAppError(message: string, status: number): AppError {
  const error = new Error(message) as AppError;
  error.status = status;
  return error;
}

/**
 * Доступный баланс: сумма не просроченных начислений минус сумма списаний.
 * Просроченные начисления (expires_at < NOW()) не учитываются.
 */
export async function getUserBalance(userId: string): Promise<number> {
  const now = new Date();

  const accruals = await BonusTransaction.findAll({
    where: {
      user_id: userId,
      type: 'accrual',
      [Op.or]: [
        { expires_at: null },
        { expires_at: { [Op.gt]: now } },
      ],
    },
  });

  const spends = await BonusTransaction.findAll({
    where: {
      user_id: userId,
      type: 'spend',
    },
  });

  const accrualSum = accruals.reduce((sum, tx) => sum + tx.amount, 0);
  const spendSum = spends.reduce((sum, tx) => sum + tx.amount, 0);
  return accrualSum - spendSum;
}

export type SpendResult = { duplicated: false } | { duplicated: true };

/**
 * Списание бонусов с учётом идемпотентности (user_id + requestId) и блокировки строк.
 * При повторном запросе с тем же payload возвращает { duplicated: true }.
 * При том же requestId и другом payload бросает 409.
 */
export async function spendBonus(
  userId: string,
  amount: number,
  requestId: string,
): Promise<SpendResult> {
  return sequelize.transaction(
    {
      isolationLevel: Transaction.ISOLATION_LEVELS.REPEATABLE_READ,
    },
    async (transaction) => {
      const existingSpend = await BonusTransaction.findOne({
        where: {
          user_id: userId,
          type: 'spend',
          request_id: requestId,
        },
        transaction,
      });

      if (existingSpend) {
        if (existingSpend.amount === amount) {
          return { duplicated: true };
        }
        throw createAppError(
          'Same requestId already used with different payload',
          409,
        );
      }

      await BonusTransaction.findAll({
        where: { user_id: userId },
        lock: transaction.LOCK.UPDATE,
        transaction,
      });

      const balance = await getUserBalanceInTx(userId, transaction);
      if (balance < amount) {
        throw createAppError('Not enough bonus', 400);
      }

      await BonusTransaction.create(
        {
          user_id: userId,
          type: 'spend',
          amount,
          expires_at: null,
          request_id: requestId,
        },
        { transaction },
      );

      return { duplicated: false };
    },
  );
}

async function getUserBalanceInTx(
  userId: string,
  transaction: import('sequelize').Transaction,
): Promise<number> {
  const now = new Date();
  const accruals = await BonusTransaction.findAll({
    where: {
      user_id: userId,
      type: 'accrual',
      [Op.or]: [
        { expires_at: null },
        { expires_at: { [Op.gt]: now } },
      ],
    },
    transaction,
  });
  const spends = await BonusTransaction.findAll({
    where: { user_id: userId, type: 'spend' },
    transaction,
  });
  const accrualSum = accruals.reduce((sum, tx) => sum + tx.amount, 0);
  const spendSum = spends.reduce((sum, tx) => sum + tx.amount, 0);
  return accrualSum - spendSum;
}

/**
 * Создаёт списание для истечения начисления (для очереди).
 * Идемпотентно по request_id = "expire:<accrual_id>".
 */
export async function spendExpireAccrual(
  userId: string,
  amount: number,
  requestId: string,
): Promise<boolean> {
  const existing = await BonusTransaction.findOne({
    where: {
      user_id: userId,
      type: 'spend',
      request_id: requestId,
    },
  });
  if (existing) {
    return false;
  }

  return sequelize.transaction(
    {
      isolationLevel: Transaction.ISOLATION_LEVELS.REPEATABLE_READ,
    },
    async (transaction) => {
      const again = await BonusTransaction.findOne({
        where: {
          user_id: userId,
          type: 'spend',
          request_id: requestId,
        },
        transaction,
      });
      if (again) {
        return false;
      }

      await BonusTransaction.findAll({
        where: { user_id: userId },
        lock: transaction.LOCK.UPDATE,
        transaction,
      });

      await BonusTransaction.create(
        {
          user_id: userId,
          type: 'spend',
          amount,
          expires_at: null,
          request_id: requestId,
        },
        { transaction },
      );
      return true;
    },
  );
}
