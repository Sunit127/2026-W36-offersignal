const NETWORK_TIMEOUT_MS = 10_000;
const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function checksEndpoint(apiBase) {
  return `${apiBase.replace(/\/$/, '')}/api/v1/checks`;
}

async function fetchWithTimeout(input, init, fetchImpl) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), NETWORK_TIMEOUT_MS);

  try {
    // Never replay an opt-in submission or a bearer request at a redirect target.
    const response = await fetchImpl(input, {
      ...init,
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
      signal: controller.signal,
    });
    // Fetch resolves at headers. Keep the deadline through the last body byte.
    const data = response.ok && init.method !== 'DELETE' ? await response.json() : null;
    return { status: response.status, ok: response.ok, data };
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

// Keep only an unconfirmed attempt in page memory. A new result, endpoint
// or projected body starts a separate opt-in save.
const pendingSaves = new WeakMap();

function retryKey(source, endpoint, body) {
  const pending = pendingSaves.get(source);
  if (pending?.endpoint === endpoint && pending.body === body) return pending.key;

  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const key = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  pendingSaves.set(source, { endpoint, body, key });
  return key;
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
  // Project nested summaries too, even when a future rule adds source metadata.
  const privacySafe = {
    label,
    channel,
    score,
    level,
    matches: matches?.map(({ id, title, why }) => ({ id, title, why })),
    actions,
  };
  const endpoint = checksEndpoint(apiBase);
  const body = JSON.stringify(privacySafe);
  const key = retryKey(result, endpoint, body);
  const response = await fetchWithTimeout(
    endpoint,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
      body,
    },
    fetchImpl,
  );

  if (!response.ok) {
    throw new Error('Server rejected the result');
  }

  const { data } = response;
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

  if (pendingSaves.get(result)?.key === key) pendingSaves.delete(result);
  return { id: data.id, expiresAt: data.expiresAt };
}

export async function getTeamCheck(apiBase, id, fetchImpl = globalThis.fetch) {
  const response = await fetchWithTimeout(
    teamCheckUrl(apiBase, id),
    { method: 'GET' },
    fetchImpl,
  );
  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw new Error('Could not retrieve the team result');
  }
  return response.data;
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
