import {
  client, getCeremony, getElection, mediator, readJson, requireValue, runCli,
} from './election-api.mjs';

export async function closeElection(args, api = mediator(), guardianClient = client) {
  requireValue(args.length === 3, 'Usage: node scripts/close-election.mjs <election-id> <guardians.json> <unique-tally-name>');
  const [electionId, guardiansPath, tallyName] = args;
  const guardians = await readJson(guardiansPath);
  const election = await getElection(api, electionId);
  requireValue(['OPEN', 'CLOSED'].includes(election.state), 'Election must be OPEN or CLOSED.');
  const ceremony = await getCeremony(api, election.key_name);
  requireValue(
    Array.isArray(guardians) && guardians.length === election.context.number_of_guardians
      && new Set(guardians.map((guardian) => guardian.guardian_id)).size === guardians.length
      && guardians.length === ceremony.guardian_ids.length
      && guardians.every((guardian) => ceremony.guardian_ids.includes(guardian.guardian_id)),
    'Configure exactly one endpoint for every guardian in the key ceremony; quorum alone is insufficient.',
  );
  const guardianApis = guardians.map((guardian) => guardianClient(guardian.url));
  const query = { election_id: electionId };
  if (election.state === 'OPEN') {
    await api('POST', '/election/close', undefined, query);
  }
  requireValue((await getElection(api, electionId)).state === 'CLOSED', 'Election closure could not be confirmed.');
  const tally = await api('POST', '/tally', undefined, { ...query, tally_name: tallyName });
  requireValue(tally.election_id === electionId && tally.tally_name === tallyName && tally.tally, 'API returned a mismatched ciphertext tally.');
  for (const [index, guardian] of guardians.entries()) {
    const { shares } = await guardianApis[index]('POST', '/tally/decrypt-share', {
      guardian_id: guardian.guardian_id, encrypted_tally: tally, context: election.context,
    });
    requireValue(
      shares?.length === 1 && shares[0].guardian_id === guardian.guardian_id
        && shares[0].election_id === electionId && shares[0].tally_name === tallyName,
      'Guardian returned a missing or mismatched share.',
    );
    await api('POST', '/tally/decrypt/submit-share', { share: shares[0] });
  }
  const result = await api('POST', '/tally/decrypt', {
    election_id: electionId, tally_name: tallyName,
  });
  const plaintext = result.tallies?.find(
    (item) => item.election_id === electionId && item.tally_name === tallyName,
  );
  requireValue(plaintext?.state === 'COMPLETE' && plaintext.tally, 'Tally is not COMPLETE; inspect server state before retrying.');
  return plaintext;
}

runCli(import.meta.url, closeElection);
