import { getElection, mediator, readJson, requireValue, runCli } from './election-api.mjs';

export async function addVotes(args, api = mediator()) {
  requireValue(args.length === 2, 'Usage: node scripts/add-votes.mjs <election-id> <encryption-request.json>');
  const [electionId, requestPath] = args;
  const input = await readJson(requestPath);
  requireValue(!input.election_id || input.election_id === electionId, 'Input election_id does not match.');
  requireValue(typeof input.seed_hash === 'string' && input.seed_hash.length > 0, 'Provide a seed_hash from the ElectionGuard SDK/device.');
  requireValue(Array.isArray(input.ballots) && input.ballots.length > 0, 'Provide a nonempty ballots array.');
  const ids = input.ballots.map((ballot) => ballot.object_id);
  requireValue(ids.every((id) => typeof id === 'string' && id.length > 0), 'Every ballot needs an object_id.');
  requireValue(new Set(ids).size === ids.length, 'Duplicate ballot IDs in input.');
  const election = await getElection(api, electionId);
  requireValue(election.state === 'OPEN', 'Votes can only be added to an OPEN election.');
  const query = { election_id: electionId };
  const { inventory } = await api('GET', '/ballot/inventory', undefined, query);
  requireValue(inventory?.cast_ballots && inventory.spoiled_ballots, 'API did not return a ballot inventory.');
  const existing = new Set([
    ...Object.values(inventory.cast_ballots), ...Object.values(inventory.spoiled_ballots),
  ]);
  requireValue(!ids.some((id) => existing.has(id)), 'A ballot ID is already recorded; refusing to submit duplicates.');
  const encrypted = await api('POST', '/ballot/encrypt', {
    election_id: electionId, seed_hash: input.seed_hash, ballots: input.ballots,
  });
  requireValue(
    encrypted.encrypted_ballots?.length === ids.length
      && encrypted.encrypted_ballots.every((ballot, index) => ballot.object_id === ids[index])
      && typeof encrypted.next_seed_hash === 'string',
    'API returned an incomplete or mismatched encryption response; no ballots were cast.',
  );
  await api('POST', '/ballot/cast', {
    election_id: electionId, ballots: encrypted.encrypted_ballots,
  });
  const recorded = await api('GET', '/ballot/inventory', undefined, query);
  const castIds = new Set(Object.values(recorded.inventory?.cast_ballots || {}));
  requireValue(ids.every((id) => castIds.has(id)), 'Cast could not be confirmed; inspect inventory before retrying.');
  return { election_id: electionId, cast_count: ids.length, next_seed_hash: encrypted.next_seed_hash };
}

runCli(import.meta.url, addVotes);
