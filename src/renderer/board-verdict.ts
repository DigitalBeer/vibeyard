export interface VerdictData {
  verdict: 'PASS' | 'FAIL';
  reason?: string;
}

const verdicts = new Map<string, VerdictData>();

export function setVerdict(sessionId: string, data: VerdictData): void {
  verdicts.set(sessionId, data);
}

export function getVerdict(sessionId: string): VerdictData | undefined {
  return verdicts.get(sessionId);
}

export function clearVerdict(sessionId: string): void {
  verdicts.delete(sessionId);
}
