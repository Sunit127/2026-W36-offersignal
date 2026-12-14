const NETWORK_TIMEOUT_MS = 10_000;
const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function checksEndpoint(apiBase) {
  return `${apiBase.replace(/\/$/, '')}/api/v1/checks`;
}

async function fetchWithTimeout(input, init = {}, fetchImpl = globalThis.fetch) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), NETWORK_TIMEOUT_MS);

  try {
    return await fetchImpl(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timeoutId);
  }
}

export function teamCheckUrl(apiBase, id) {
  if (!ID_PATTERN.test(id)) {
    throw new TypeError('Invalid team result ID');
  }

  return `${checksEndpoint(apiBase)}/${encodeURIComponent(id)}`;
}

export async function createTeamCheck(apiBase, result, fetchImpl = globalThis.fetch) {
  const {
    label,
    channel,
    score,
    level,
    matches,
    actions,
  } = result;
  const privacySafe = { label, channel, score, level, matches, actions };
  const response = await fetchWithTimeout(
    checksEndpoint(apiBase),
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(privacySafe),
    },
    fetchImpl,
  );

  if (!response.ok) {
    throw new Error('Server rejected the result');
  }

  const data = await response.json();
  const expiresAt = Date.parse(data?.expiresAt);
  if (
    typeof data?.id !== 'string'
    || !ID_PATTERN.test(data.id)
    || typeof data.expiresAt !== 'string'
    || !Number.isFinite(expiresAt)
    || expiresAt <= Date.now()
  ) {
    throw new Error('Server returned an invalid result capability');
  }

  return { id: data.id, expiresAt: data.expiresAt };
}

export async function getTeamCheck(apiBase, id, fetchImpl = globalThis.fetch) {
  const response = await fetchWithTimeout(
    teamCheckUrl(apiBase, id),
    {},
    fetchImpl,
  );
  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw new Error('Could not retrieve the team result');
  }
  return response.json();
}

export async function deleteTeamCheck(apiBase, id, fetchImpl = globalThis.fetch) {
  const response = await fetchWithTimeout(
    teamCheckUrl(apiBase, id),
    { method: 'DELETE' },
    fetchImpl,
  );
  if (response.status !== 204 && response.status !== 404) {
    throw new Error('Server rejected deletion');
  }
  return response.status;
}
