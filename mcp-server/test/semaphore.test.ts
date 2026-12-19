import test from "node:test";
import assert from "node:assert/strict";
import { Semaphore } from "../src/semaphore.ts";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("Semaphore validates max", () => {
  assert.throws(() => new Semaphore(0), /positive integer/);
  assert.throws(() => new Semaphore(-1), /positive integer/);
  assert.throws(() => new Semaphore(1.5), /positive integer/);
  const sem = new Semaphore(3);
  assert.equal(sem.max, 3);
  assert.equal(sem.active, 0);
  assert.equal(sem.pending, 0);
});

test("Semaphore bounds concurrency and resolves waiters in FIFO order", async () => {
  const sem = new Semaphore(2);
  const order: number[] = [];

  const r1 = await sem.acquire();
  const r2 = await sem.acquire();
  assert.equal(sem.active, 2);
  assert.equal(sem.pending, 0);

  const p3 = sem.acquire().then((release) => {
    order.push(3);
    return release;
  });
  const p4 = sem.acquire().then((release) => {
    order.push(4);
    return release;
  });
  assert.equal(sem.pending, 2);

  r1();
  assert.equal(sem.active, 2);
  assert.equal(sem.pending, 1);
  const r3 = await p3;
  assert.deepEqual(order, [3]);

  r2();
  const r4 = await p4;
  assert.deepEqual(order, [3, 4]);
  assert.equal(sem.active, 2);
  assert.equal(sem.pending, 0);

  r3();
  r4();
  assert.equal(sem.active, 0);
});

test("Semaphore release is idempotent", async () => {
  const sem = new Semaphore(1);
  const release = await sem.acquire();
  release();
  release();
  assert.equal(sem.active, 0);
  const second = await sem.acquire();
  assert.equal(sem.active, 1);
  second();
  assert.equal(sem.active, 0);
});

test("Semaphore caps concurrent async tasks at max", async () => {
  const sem = new Semaphore(3);
  let active = 0;
  let peak = 0;
  const completed: number[] = [];

  const tasks = Array.from({ length: 10 }, (_, index) =>
    (async () => {
      const release = await sem.acquire();
      active += 1;
      peak = Math.max(peak, active);
      await delay(5 + (index % 3) * 2);
      active -= 1;
      completed.push(index);
      release();
    })(),
  );

  await Promise.all(tasks);
  assert.equal(peak, 3);
  assert.equal(active, 0);
  assert.equal(sem.active, 0);
  assert.equal(sem.pending, 0);
  assert.equal(completed.length, 10);
  assert.deepEqual([...completed].sort((a, b) => a - b), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
});
