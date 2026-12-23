/* eslint-disable no-unused-vars -- `using` declarations have side effects */
import { restartableTask, task, timeout } from 'ember-concurrency';
import { module, test } from 'qunit';
import { defer } from 'rsvp';

// Not all supported browsers have these symbols yet. These are the same
// fallbacks that Babel's helper uses.
const asyncDispose: typeof Symbol.asyncDispose =
  Symbol.asyncDispose ?? Symbol.for('Symbol.asyncDispose');
const dispose: typeof Symbol.dispose =
  Symbol.dispose ?? Symbol.for('Symbol.dispose');

module('Unit: await using', function (hooks) {
  let log: string[];

  hooks.beforeEach(function () {
    log = [];
  });

  function asyncResource(name: string) {
    log.push(`${name} acquired`);
    return {
      name,
      async [asyncDispose]() {
        log.push(`${name} disposing`);
        await timeout(1);
        log.push(`${name} disposed`);
      },
    };
  }

  function syncResource(name: string) {
    log.push(`${name} acquired`);
    return {
      name,
      [dispose]() {
        log.push(`${name} disposed`);
      },
    };
  }

  test('waits for disposal before the task completes', async function (assert) {
    class TestObj {
      doStuff = task(async () => {
        await using a = await Promise.resolve(asyncResource('a'));
        await timeout(1);
        log.push(`using ${a.name}`);
        return a.name;
      });
    }

    let instance = new TestObj().doStuff.perform();
    assert.strictEqual(await instance, 'a');
    assert.true(instance.isSuccessful);
    assert.deepEqual(log, [
      'a acquired',
      'using a',
      'a disposing',
      'a disposed',
    ]);
  });

  test('disposes in reverse order, including sync `using` in the same block', async function (assert) {
    class TestObj {
      doStuff = task(async () => {
        await using _a = asyncResource('a');
        using _b = syncResource('b');
        await using _c = asyncResource('c');
        log.push('body');
      });
    }

    await new TestObj().doStuff.perform();
    assert.deepEqual(log, [
      'a acquired',
      'b acquired',
      'c acquired',
      'body',
      'c disposing',
      'c disposed',
      'b disposed',
      'a disposing',
      'a disposed',
    ]);
  });

  test('disposes at the end of the enclosing block', async function (assert) {
    class TestObj {
      doStuff = task(async () => {
        {
          await using _a = asyncResource('a');
        }
        log.push('after block');
      });
    }

    await new TestObj().doStuff.perform();
    assert.deepEqual(log, [
      'a acquired',
      'a disposing',
      'a disposed',
      'after block',
    ]);
  });

  test('disposes when the task is canceled', async function (assert) {
    class TestObj {
      doStuff = task(async () => {
        await using _a = asyncResource('a');
        {
          await using _b = asyncResource('b');
          await timeout(10000);
        }
        log.push('should not get here');
      });
    }

    let instance = new TestObj().doStuff.perform();
    instance.cancel();
    await assert.rejects(instance, /was canceled/);

    assert.true(instance.isCanceled);
    assert.deepEqual(log, [
      'a acquired',
      'b acquired',
      'b disposing',
      'b disposed',
      'a disposing',
      'a disposed',
    ]);
  });

  test('disposes everything when the task is canceled during disposal', async function (assert) {
    let disposing = defer<void>();
    let finishDisposing = defer<void>();
    let disposedA = defer<void>();

    class TestObj {
      doStuff = task(async () => {
        await using _a = {
          async [asyncDispose]() {
            log.push('a disposed');
            disposedA.resolve();
          },
        };
        await using _b = {
          async [asyncDispose]() {
            disposing.resolve();
            await finishDisposing.promise;
            log.push('b disposed');
          },
        };
      });
    }

    let instance = new TestObj().doStuff.perform();
    await disposing.promise;
    instance.cancel();
    await assert.rejects(instance, /was canceled/);
    assert.true(instance.isCanceled);

    finishDisposing.resolve();
    await disposedA.promise;
    assert.deepEqual(log, ['b disposed', 'a disposed']);
  });

  test('disposes when a restartable task is restarted', async function (assert) {
    class TestObj {
      doStuff = restartableTask(async (name: string) => {
        await using _a = asyncResource(name);
        await timeout(5);
        log.push(`${name} finished`);
      });
    }

    let obj = new TestObj();
    let first = obj.doStuff.perform('first');
    await obj.doStuff.perform('second');

    assert.true(first.isCanceled);
    assert.true(log.includes('first disposed'));
    assert.false(log.includes('first finished'));
    assert.true(log.includes('second finished'));
    assert.true(log.includes('second disposed'));
  });

  test('disposes when the task body throws', async function (assert) {
    class TestObj {
      doStuff = task(async () => {
        await using _a = asyncResource('a');
        throw new Error('body');
      });
    }

    await assert.rejects(new TestObj().doStuff.perform(), /body/);
    assert.deepEqual(log, ['a acquired', 'a disposing', 'a disposed']);
  });

  test('errors in both the body and disposal become a SuppressedError', async function (assert) {
    assert.expect(3);

    class TestObj {
      doStuff = task(async () => {
        await using _a = {
          async [asyncDispose]() {
            throw new Error('disposal');
          },
        };
        throw new Error('body');
      });
    }

    try {
      await new TestObj().doStuff.perform();
    } catch (e: any) {
      assert.strictEqual(e.name, 'SuppressedError');
      assert.strictEqual(e.error.message, 'disposal');
      assert.strictEqual(e.suppressed.message, 'body');
    }
  });

  test('`for (await using ... of ...)` disposes after every iteration', async function (assert) {
    class TestObj {
      doStuff = task(async () => {
        for (await using r of [syncResource('a'), syncResource('b')]) {
          log.push(`using ${r.name}`);
        }
      });
    }

    await new TestObj().doStuff.perform();
    assert.deepEqual(log, [
      'a acquired',
      'b acquired',
      'using a',
      'a disposed',
      'using b',
      'b disposed',
    ]);
  });

  test('works inside modifier functions', async function (assert) {
    let modifier = <T>(taskFn: T) => taskFn;

    class TestObj {
      doStuff = task(
        modifier(async () => {
          await using _a = asyncResource('a');
        }),
      );
    }

    await new TestObj().doStuff.perform();
    assert.deepEqual(log, ['a acquired', 'a disposing', 'a disposed']);
  });

  test('leaves nested async functions and generators alone', async function (assert) {
    class TestObj {
      doStuff = task(async () => {
        let asyncFn = async () => {
          await using _a = asyncResource('a');
        };
        let asyncGenerator = async function* () {
          await using b = asyncResource('b');
          yield await Promise.resolve(b.name);
        };

        await asyncFn();
        let iterator = asyncGenerator();
        let { value } = await iterator.next();
        log.push(`got ${value}`);
        await iterator.return();
      });
    }

    await new TestObj().doStuff.perform();
    assert.deepEqual(log, [
      'a acquired',
      'a disposing',
      'a disposed',
      'b acquired',
      'got b',
      'b disposing',
      'b disposed',
    ]);
  });
});
