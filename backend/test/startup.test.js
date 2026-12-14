import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import mongoose from 'mongoose';

const backend = new URL('../', import.meta.url);
const testMongo = process.env.SHARESPOON_TEST_MONGO;
const jobs = /Media cleanup job started|Rating reminder job started/;

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

function launch(t, uri, port, args = ['server.js']) {
  const child = spawn(process.execPath, args, {
    cwd: backend, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: { ...process.env, MONGODB_URI: uri, PORT: String(port), NODE_ENV: 'test' }
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const closed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  });
  return { child, closed, output: () => output };
}

async function fixture(t) {
  const dbName = 'sharespoon_startup_' + randomUUID().replaceAll('-', '');
  const uri = new URL(testMongo);
  uri.pathname = '/' + dbName;
  const client = new mongoose.mongo.MongoClient(testMongo);
  await client.connect();
  t.after(async () => {
    try { await client.db(dbName).dropDatabase(); } finally { await client.close(); }
  });
  return uri.toString();
}

it('keeps HTTP and jobs offline during server selection and exits on connection failure', { timeout: 20000 }, async t => {
  const stalled = createServer(socket => {
    socket.on('error', () => {});
    socket.resume();
  });
  const mongoPort = await listen(stalled);
  t.after(() => stalled.close());
  const reservation = createServer();
  const apiPort = await listen(reservation);
  await new Promise(resolve => reservation.close(resolve));
  const attempted = once(stalled, 'connection');
  const run = launch(t, `mongodb://127.0.0.1:${mongoPort}/test?serverSelectionTimeoutMS=1500`, apiPort);
  await attempted;
  await assert.rejects(fetch(`http://127.0.0.1:${apiPort}/`), error => error.cause?.code === 'ECONNREFUSED');
  assert.equal((await run.closed)[0], 1);
  assert.match(run.output(), /Backend startup failed/);
  assert.doesNotMatch(run.output(), jobs);
  assert.doesNotMatch(run.output(), /Server running on port/);
});

it('starts jobs once after connecting and reports a later disconnect as unready', { skip: !testMongo, timeout: 20000 }, async t => {
  const uri = await fixture(t);
  const run = launch(t, uri, 0, ['--input-type=module', '-e', `
    import mongoose from 'mongoose';
    await import('./server.js');
    process.once('message', async () => {
      await mongoose.disconnect();
      process.send('disconnected');
    });
    process.send('started');
  `]);
  assert.deepEqual(await once(run.child, 'message'), ['started', undefined]);
  for (let attempt = 0; attempt < 50 && !/Server running on port \d+/.test(run.output()); attempt++) {
    await delay(20);
  }
  const output = run.output();
  const [, port] = output.match(/Server running on port (\d+)/);
  assert.match(output, /MongoDB Connected[\s\S]*Media cleanup job started/);
  assert.match(output, /MongoDB Connected[\s\S]*Rating reminder job started/);
  assert.equal(output.match(/Media cleanup job started/g).length, 1);
  assert.equal(output.match(/Rating reminder job started/g).length, 1);
  const url = `http://127.0.0.1:${port}/`;
  const ready = await fetch(url);
  assert.equal(ready.status, 200);
  assert.equal((await ready.json()).success, true);

  const disconnected = once(run.child, 'message');
  run.child.send('disconnect fixture');
  await disconnected;
  const unavailable = await fetch(url);
  assert.equal(unavailable.status, 503);
  assert.equal((await unavailable.json()).success, false);
});

it('exits without starting jobs if the HTTP port is occupied', { skip: !testMongo, timeout: 20000 }, async t => {
  const uri = await fixture(t);
  const occupied = createServer();
  occupied.listen(0);
  await once(occupied, 'listening');
  const port = occupied.address().port;
  t.after(() => occupied.close());
  const run = launch(t, uri, port);
  assert.equal((await run.closed)[0], 1);
  assert.match(run.output(), /MongoDB Connected/);
  assert.match(run.output(), /EADDRINUSE/);
  assert.doesNotMatch(run.output(), jobs);
});
