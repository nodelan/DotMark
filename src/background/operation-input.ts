export function operationError(error: unknown): 'NO_WEB_PAGE' | 'STALE_PAGE' | 'CAPTURE_FAILED' {
  return error instanceof Error && (error.message === 'NO_WEB_PAGE' || error.message === 'STALE_PAGE')
    ? error.message : 'CAPTURE_FAILED';
}

export function parseNonNegativeId(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}
