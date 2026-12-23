import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { createElection } from '../create-election.mjs';
import { addVotes } from '../add-votes.mjs';
import { closeElection } from '../close-election.mjs';
import { ApiError, client, readJson } from '../election-api.mjs';

const electionId = 'election / one';
const keyName = 'ceremony-one';
const context = { number_of_guardians: 2, quorum: 1 };
const guardians = [
  { guardian_id: 'g1', url: 'http://guardian-one.test' },
  { guardian_id: 'g2', url: 'http://guardian-two.test' },
];
const ceremony = {
  key_name: keyName,
  guardian_ids: ['g1', 'g2'],
  number_of_guardians: 2,
  quorum: 1,
  elgamal_public_key: 'PUBLIC-KEY-STRING',
  commitment_hash: 'COMMITMENT-STRING',
};
const ballot = { object_id: 'ballot-1', style_id: 'style-1', contests: [] };
const voteInput = { seed_hash: 'SEED-STRING', ballots: [ballot] };

async function fixture(t, name, data) {
  const directory = await mkdtemp(join(tmpdir(), 'election-cli-test-'));
  t.after(() => rm(directory, { recursive: true }));
  const path = join(directory, name);
  await writeFile(path, JSON.stringify(data));
  return path;
}

function electionResponse(state) {
  return { elections: [{ election_id: electionId, key_name: keyName, state, context }] };
}

function sequence(t, steps) {
  let index = 0;
  t.after(() => assert.equal(index, steps.length, 'All expected requests must be made'));
  return async (method, path, body, query) => {
    const step = steps[index++];
    assert.ok(step, `Unexpected request ${method} ${path}`);
    assert.equal(method, step.method);
    assert.equal(path, step.path);
    if ('body' in step) assert.deepEqual(body, step.body);
    if ('query' in step) assert.deepEqual(query, step.query);
    if (step.error) throw step.error;
    return step.result || {};
  };
}

test('create stores manifest, builds context, submits, opens and confirms', async (t) => {
  const manifest = { election_scope_id: 'test-manifest' };
  const path = await fixture(t, 'manifest.json', manifest);
  const api = sequence(t, [
    { method: 'GET', path: '/election', error: new ApiError('Not found', 404) },
    { method: 'GET', path: '/key/ceremony', result: { key_ceremonies: [ceremony] } },
    { method: 'PUT', path: '/manifest', body: { manifest } },
    {
      method: 'POST', path: '/election/context',
      body: {
        manifest, elgamal_public_key: ceremony.elgamal_public_key,
        commitment_hash: ceremony.commitment_hash, number_of_guardians: 2, quorum: 1,
      },
      result: { context },
    },
    {
      method: 'PUT', path: '/election',
      body: { election_id: electionId, key_name: keyName, manifest, context },
    },
    { method: 'POST', path: '/election/open', query: { election_id: electionId } },
    { method: 'GET', path: '/election', result: electionResponse('OPEN') },
  ]);
  assert.deepEqual(await createElection([electionId, keyName, path], api), {
    election_id: electionId, state: 'OPEN',
  });
});

test('create refuses existing elections and does not treat authorization failures as missing', async (t) => {
  const path = await fixture(t, 'manifest.json', {});
  await assert.rejects(createElection([electionId, keyName, path], sequence(t, [
    { method: 'GET', path: '/election', result: electionResponse('OPEN') },
  ])), /already exists/);
  await assert.rejects(createElection([electionId, keyName, path], sequence(t, [
    { method: 'GET', path: '/election', error: new ApiError('Unauthorized', 401) },
  ])), /Unauthorized/);
});

test('create rejects an unpublished ceremony before mutating data', async (t) => {
  const path = await fixture(t, 'manifest.json', {});
  const api = sequence(t, [
    { method: 'GET', path: '/election', error: new ApiError('Not found', 404) },
    {
      method: 'GET', path: '/key/ceremony',
      result: { key_ceremonies: [{ ...ceremony, elgamal_public_key: null }] },
    },
  ]);
  await assert.rejects(createElection([electionId, keyName, path], api), /publish its joint key/);
});

test('add votes encrypts then casts the returned ciphertext and confirms inventory', async (t) => {
  const path = await fixture(t, 'votes.json', voteInput);
  const ciphertext = { object_id: ballot.object_id, contests: ['ciphertext'] };
  const api = sequence(t, [
    { method: 'GET', path: '/election', result: electionResponse('OPEN') },
    {
      method: 'GET', path: '/ballot/inventory',
      result: { inventory: { cast_ballots: {}, spoiled_ballots: {} } },
    },
    {
      method: 'POST', path: '/ballot/encrypt',
      body: { ...voteInput, election_id: electionId },
      result: { encrypted_ballots: [ciphertext], next_seed_hash: 'NEXT-SEED' },
    },
    {
      method: 'POST', path: '/ballot/cast',
      body: { election_id: electionId, ballots: [ciphertext] },
    },
    {
      method: 'GET', path: '/ballot/inventory',
      result: { inventory: { cast_ballots: { code: ballot.object_id } } },
    },
  ]);
  assert.deepEqual(await addVotes([electionId, path], api), {
    election_id: electionId, cast_count: 1, next_seed_hash: 'NEXT-SEED',
  });
});

test('add votes rejects closed elections, recorded IDs and incomplete encryption', async (t) => {
  const path = await fixture(t, 'votes.json', voteInput);
  await assert.rejects(addVotes([electionId, path], sequence(t, [
    { method: 'GET', path: '/election', result: electionResponse('CLOSED') },
  ])), /OPEN election/);
  await assert.rejects(addVotes([electionId, path], sequence(t, [
    { method: 'GET', path: '/election', result: electionResponse('OPEN') },
    {
      method: 'GET', path: '/ballot/inventory',
      result: { inventory: { cast_ballots: {}, spoiled_ballots: { code: ballot.object_id } } },
    },
  ])), /already recorded/);
  await assert.rejects(addVotes([electionId, path], sequence(t, [
    { method: 'GET', path: '/election', result: electionResponse('OPEN') },
    {
      method: 'GET', path: '/ballot/inventory',
      result: { inventory: { cast_ballots: {}, spoiled_ballots: {} } },
    },
    { method: 'POST', path: '/ballot/encrypt', result: { encrypted_ballots: [] } },
  ])), /no ballots were cast/);
});

test('add votes rejects empty, duplicate and wrong-election input before API calls', async (t) => {
  for (const input of [
    { ...voteInput, ballots: [] },
    { ...voteInput, ballots: [ballot, ballot] },
    { ...voteInput, election_id: 'wrong-election' },
  ]) {
    const path = await fixture(t, 'invalid.json', input);
    await assert.rejects(addVotes([electionId, path], sequence(t, [])));
  }
});

test('invalid input JSON does not expose plaintext in errors', async (t) => {
  const path = await fixture(t, 'votes.json', {});
  await writeFile(path, '{"ballots": sensitive voter choices');
  await assert.rejects(readJson(path), { message: 'Input file is not valid JSON.' });
});

test('close obtains all guardian shares, not just quorum, and prints completed results', async (t) => {
  const path = await fixture(t, 'guardians.json', guardians);
  const tallyName = 'globally-unique-tally';
  const tally = { election_id: electionId, tally_name: tallyName, tally: { contests: {} } };
  const shares = guardians.map((guardian) => ({
    election_id: electionId, tally_name: tallyName, guardian_id: guardian.guardian_id,
    tally_share: { contests: {} },
  }));
  const plaintext = { ...tally, state: 'COMPLETE' };
  const api = sequence(t, [
    { method: 'GET', path: '/election', result: electionResponse('OPEN') },
    { method: 'GET', path: '/key/ceremony', result: { key_ceremonies: [ceremony] } },
    { method: 'POST', path: '/election/close' },
    { method: 'GET', path: '/election', result: electionResponse('CLOSED') },
    {
      method: 'POST', path: '/tally',
      query: { election_id: electionId, tally_name: tallyName }, result: tally,
    },
    ...shares.map((share) => ({
      method: 'POST', path: '/tally/decrypt/submit-share', body: { share },
    })),
    {
      method: 'POST', path: '/tally/decrypt',
      body: { election_id: electionId, tally_name: tallyName },
      result: { tallies: [plaintext] },
    },
  ]);
  const guardianClient = (url, token) => {
    assert.equal(token, undefined, 'Never forward mediator token to guardian');
    const index = guardians.findIndex((guardian) => guardian.url === url);
    return sequence(t, [{
      method: 'POST', path: '/tally/decrypt-share',
      body: { guardian_id: guardians[index].guardian_id, encrypted_tally: tally, context },
      result: { shares: [shares[index]] },
    }]);
  };
  assert.deepEqual(await closeElection([electionId, path, tallyName], api, guardianClient), plaintext);
});

test('close rejects missing or duplicate guardians before closing', async (t) => {
  for (const input of [[guardians[0]], [guardians[0], guardians[0]]]) {
    const path = await fixture(t, 'guardians.json', input);
    await assert.rejects(closeElection([electionId, path, 'unique-tally'], sequence(t, [
      { method: 'GET', path: '/election', result: electionResponse('OPEN') },
      { method: 'GET', path: '/key/ceremony', result: { key_ceremonies: [ceremony] } },
    ])), /exactly one endpoint/);
  }
});

test('close never treats incomplete or failed plaintext tallies as results', async (t) => {
  const path = await fixture(t, 'guardians.json', [guardians[0]]);
  const tally = { election_id: electionId, tally_name: 'unique', tally: {} };
  const share = { election_id: electionId, tally_name: 'unique', guardian_id: 'g1' };
  for (const state of ['CREATED', 'PROCESSING', 'ERROR']) {
    const closed = electionResponse('CLOSED');
    closed.elections[0].context = { number_of_guardians: 1, quorum: 1 };
    const api = sequence(t, [
      { method: 'GET', path: '/election', result: closed },
      {
        method: 'GET', path: '/key/ceremony',
        result: { key_ceremonies: [{ ...ceremony, guardian_ids: ['g1'] }] },
      },
      { method: 'GET', path: '/election', result: closed },
      { method: 'POST', path: '/tally', result: tally },
      { method: 'POST', path: '/tally/decrypt/submit-share', body: { share } },
      { method: 'POST', path: '/tally/decrypt', result: { tallies: [{ ...tally, state }] } },
    ]);
    const guardianClient = () => sequence(t, [{
      method: 'POST', path: '/tally/decrypt-share', result: { shares: [share] },
    }]);
    await assert.rejects(closeElection([electionId, path, 'unique'], api, guardianClient), /not COMPLETE/);
  }
});

test('HTTP client encodes query, handles 202 and fail bodies, and redacts HTTP errors', async (t) => {
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost');
    assert.equal(request.headers.authorization, 'Bearer test-token');
    if (url.pathname === '/api/v1/election') {
      assert.equal(url.searchParams.get('election_id'), electionId);
      response.writeHead(202, { 'Content-Type': 'application/json' });
      response.end('{"status":"success"}');
    } else if (url.pathname === '/api/v1/failure') {
      response.end('{"status":"fail"}');
    } else if (url.pathname === '/api/v1/invalid-json') {
      response.end('sensitive voter choices');
    } else {
      response.writeHead(422);
      response.end('sensitive voter choices');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve, reject) => {
    server.closeAllConnections();
    server.close((error) => error ? reject(error) : resolve());
  }));
  const api = client(`http://127.0.0.1:${server.address().port}`, 'test-token');
  assert.deepEqual(await api('GET', '/election', undefined, { election_id: electionId }), { status: 'success' });
  await assert.rejects(api('PUT', '/failure', {}), /reported failure/);
  await assert.rejects(api('GET', '/invalid-json'), {
    message: 'GET /invalid-json returned invalid JSON.',
  });
  await assert.rejects(api('POST', '/invalid', {}), (error) => {
    assert.equal(error.status, 422);
    assert.equal(error.message, 'POST /invalid failed (HTTP 422).');
    return true;
  });
});

test('CLI reports errors on stderr with nonzero status and no success output', () => {
  const result = spawnSync(process.execPath, ['scripts/add-votes.mjs'], {
    cwd: new URL('../..', import.meta.url),
    env: { ...process.env, ELECTION_ACCESS_TOKEN: '' },
    encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /ELECTION_ACCESS_TOKEN/);
});
