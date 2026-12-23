import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export async function readJson(path) {
  const contents = await readFile(path, 'utf8');
  try {
    return JSON.parse(contents);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new Error('Input file is not valid JSON.');
  }
}

export function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

export function client(baseUrl, token) {
  const base = new URL(baseUrl);
  requireValue(
    ['http:', 'https:'].includes(base.protocol) && !base.username && !base.password,
    'API URL must use HTTP(S) without embedded credentials.',
  );
  return async (method, path, body, query = {}) => {
    const url = new URL(`${base.href.replace(/\/$/, '')}/api/v1${path}`);
    url.search = new URLSearchParams(query).toString();
    const response = await fetch(url, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(300_000),
      headers: {
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    // Do not echo response bodies: validation errors may contain voter choices.
    if (!response.ok) {
      throw new ApiError(`${method} ${path} failed (HTTP ${response.status}).`, response.status);
    }
    let data;
    try {
      data = await response.json();
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      throw new Error(`${method} ${path} returned invalid JSON.`);
    }
    requireValue(data && typeof data === 'object', `${method} ${path} returned an invalid response.`);
    requireValue(data.status !== 'fail', `${method} ${path} reported failure.`);
    return data;
  };
}

export function mediator() {
  requireValue(process.env.ELECTION_ACCESS_TOKEN, 'Set ELECTION_ACCESS_TOKEN to an admin bearer token.');
  return client(process.env.MEDIATOR_URL || 'http://127.0.0.1:8000', process.env.ELECTION_ACCESS_TOKEN);
}

export async function getElection(api, electionId) {
  const data = await api('GET', '/election', undefined, { election_id: electionId });
  const election = data.elections?.find((item) => item.election_id === electionId);
  requireValue(election, 'Election was not returned by the API.');
  return election;
}

export async function getCeremony(api, keyName) {
  const data = await api('GET', '/key/ceremony', undefined, { key_name: keyName });
  const ceremony = data.key_ceremonies?.find((item) => item.key_name === keyName);
  requireValue(ceremony, 'Key ceremony was not returned by the API.');
  return ceremony;
}

export function runCli(moduleUrl, main) {
  if (process.argv[1] && moduleUrl === pathToFileURL(process.argv[1]).href) {
    main(process.argv.slice(2))
      .then((result) => console.log(JSON.stringify(result, null, 2)))
      .catch((error) => {
        console.error(error.message);
        process.exitCode = 1;
      });
  }
}
