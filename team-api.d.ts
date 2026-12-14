export interface TeamCheckCapability {
  id: string;
  expiresAt: string;
}

export function teamCheckUrl(apiBase: string, id: string): string;

export function createTeamCheck(
  apiBase: string,
  result: Record<string, unknown>,
  fetchImpl?: typeof fetch,
): Promise<TeamCheckCapability>;

export function getTeamCheck(
  apiBase: string,
  id: string,
  fetchImpl?: typeof fetch,
): Promise<any | null>;

export function deleteTeamCheck(
  apiBase: string,
  id: string,
  fetchImpl?: typeof fetch,
): Promise<204 | 404>;
