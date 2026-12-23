import {
  ApiError, getCeremony, getElection, mediator, readJson, requireValue, runCli,
} from './election-api.mjs';

export async function createElection(args, api = mediator()) {
  requireValue(args.length === 3, 'Usage: node scripts/create-election.mjs <election-id> <key-name> <manifest.json>');
  const [electionId, keyName, manifestPath] = args;
  const manifest = await readJson(manifestPath);
  let exists = true;
  try {
    await getElection(api, electionId);
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 404) throw error;
    exists = false;
  }
  requireValue(!exists, 'Election already exists; refusing to overwrite it or reset its ballot inventory.');
  const ceremony = await getCeremony(api, keyName);
  requireValue(
    ceremony.elgamal_public_key && ceremony.commitment_hash,
    'Complete the key ceremony and publish its joint key before creating an election.',
  );
  await api('PUT', '/manifest', { manifest });
  const { context } = await api('POST', '/election/context', {
    manifest,
    elgamal_public_key: ceremony.elgamal_public_key,
    commitment_hash: ceremony.commitment_hash,
    number_of_guardians: ceremony.number_of_guardians,
    quorum: ceremony.quorum,
  });
  requireValue(context, 'API did not return an election context.');
  await api('PUT', '/election', {
    election_id: electionId, key_name: keyName, manifest, context,
  });
  await api('POST', '/election/open', undefined, { election_id: electionId });
  const election = await getElection(api, electionId);
  requireValue(election.state === 'OPEN', 'Election was created but is not OPEN; inspect server state before retrying.');
  return { election_id: electionId, state: election.state };
}

runCli(import.meta.url, createElection);
