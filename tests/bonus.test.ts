import 'dotenv/config';

import crypto from 'crypto';
import request from 'supertest';
import { Op } from 'sequelize';

import app from '../src/app';
import { sequelize } from '../src/db';
import { BonusTransaction } from '../src/models/BonusTransaction';
import { User } from '../src/models/User';
import { processExpireAccruals } from '../src/queue';

const api = request(app);

function randomId(): string {
  return crypto.randomUUID();
}

async function createUser(id?: string) {
  const user = await User.create({
    id: id ?? randomId(),
    name: 'Test User',
  });
  return user;
}

describe('Bonus spend idempotency', () => {
  beforeAll(async () => {
    await sequelize.authenticate();
  });

  afterAll(async () => {
    await sequelize.close();
  });

  beforeEach(async () => {
    await BonusTransaction.destroy({ where: {} });
    await User.destroy({ where: {} });
  });

  it('1) same requestId does not create second spend', async () => {
    const user = await createUser();
    await BonusTransaction.create({
      user_id: user.id,
      type: 'accrual',
      amount: 100,
      expires_at: null,
      request_id: null,
    });

    const requestId = 'idem-' + Date.now();
    const res1 = await api
      .post(`/users/${user.id}/spend`)
      .send({ amount: 50, requestId })
      .expect(200);
    expect(res1.body).toEqual({ success: true, duplicated: false });

    const res2 = await api
      .post(`/users/${user.id}/spend`)
      .set('Idempotency-Key', requestId)
      .send({ amount: 50 })
      .expect(200);
    expect(res2.body).toEqual({ success: true, duplicated: true });

    const spends = await BonusTransaction.findAll({
      where: { user_id: user.id, type: 'spend', request_id: requestId },
    });
    expect(spends).toHaveLength(1);
    expect(spends[0].amount).toBe(50);
  });

  it('2) expired accrual is not included in balance', async () => {
    const user = await createUser();
    await BonusTransaction.create({
      user_id: user.id,
      type: 'accrual',
      amount: 100,
      expires_at: new Date(Date.now() - 86400000),
      request_id: null,
    });

    const res = await api
      .post(`/users/${user.id}/spend`)
      .send({ amount: 1, requestId: 'any-' + Date.now() })
      .expect(400);
    expect(res.body.message).toMatch(/not enough bonus/i);

    const spends = await BonusTransaction.count({
      where: { user_id: user.id, type: 'spend' },
    });
    expect(spends).toBe(0);
  });

  it('3) concurrent spends do not lead to negative balance or double spend', async () => {
    const user = await createUser();
    await BonusTransaction.create({
      user_id: user.id,
      type: 'accrual',
      amount: 100,
      expires_at: null,
      request_id: null,
    });

    const reqs = [
      api.post(`/users/${user.id}/spend`).send({ amount: 60, requestId: 'c1-' + Date.now() }),
      api.post(`/users/${user.id}/spend`).send({ amount: 60, requestId: 'c2-' + Date.now() }),
    ];
    const results = await Promise.allSettled(reqs);

    const succeeded = results.filter(
      (r) => r.status === 'fulfilled' && r.value.status === 200,
    );
    const failed = results.filter(
      (r) => r.status === 'fulfilled' && r.value.status === 400,
    );
    expect(succeeded).toHaveLength(1);
    expect(failed).toHaveLength(1);

    const totalSpent = await BonusTransaction.sum('amount', {
      where: { user_id: user.id, type: 'spend' },
    });
    expect(totalSpent).toBe(60);
  });

  it('same requestId with different amount returns 409', async () => {
    const user = await createUser();
    await BonusTransaction.create({
      user_id: user.id,
      type: 'accrual',
      amount: 100,
      expires_at: null,
      request_id: null,
    });
    const requestId = 'diff-' + Date.now();
    await api
      .post(`/users/${user.id}/spend`)
      .send({ amount: 50, requestId })
      .expect(200);
    const res = await api
      .post(`/users/${user.id}/spend`)
      .send({ amount: 70, requestId })
      .expect(409);
    expect(res.body.message).toMatch(/different payload/i);
  });

  it('4) queue: re-process does not create duplicate business effects', async () => {
    const user = await createUser();
    const past = new Date(Date.now() - 86400000);
    await BonusTransaction.create({
      user_id: user.id,
      type: 'accrual',
      amount: 50,
      expires_at: past,
      request_id: null,
    });
    await BonusTransaction.create({
      user_id: user.id,
      type: 'accrual',
      amount: 30,
      expires_at: past,
      request_id: null,
    });

    await processExpireAccruals();
    await processExpireAccruals();

    const expireSpends = await BonusTransaction.findAll({
      where: {
        user_id: user.id,
        type: 'spend',
        request_id: { [Op.like]: 'expire:%' },
      },
    });
    expect(expireSpends).toHaveLength(2);
    const total = expireSpends.reduce((s, t) => s + t.amount, 0);
    expect(total).toBe(80);
  });
});
