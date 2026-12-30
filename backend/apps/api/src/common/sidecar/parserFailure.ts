/** Only these bounded signals may cross from the conversion service into a file record. */
export function parserFailure(status: number, header: string | null): string {
  switch (status) {
    case 413:
      return header === 'archive_limit' || header === 'upload_limit' ? header : 'size_limit';
    case 415:
      return 'unsupported_type';
    case 422:
      return header === 'memory_limit' ||
        header === 'worker_exit' ||
        header === 'encoding' ||
        header === 'encrypted'
        ? header
        : 'conversion_failed';
    case 504:
      return 'timeout';
    default:
      return 'service_error';
  }
}

// Keep the stored representation independent of the HTTP status and safe
// to include in job output. Do not persist object keys or database errors.
const failureCodes = new Set([
  'archive_limit',
  'upload_limit',
  'size_limit',
  'unsupported_type',
  'memory_limit',
  'worker_exit',
  'encoding',
  'encrypted',
  'conversion_failed',
  'timeout',
  'service_error',
  'read_failed',
  'storage_failed',
  'index_queue_pending',
  'index_queue_failed',
]);

/** Older workers included provider messages and document fragments. Never relay the original text. */
export function storedFailureReason(error: string | null): string {
  const message = error?.slice(0, 2048) ?? '';
  if (failureCodes.has(message)) {
    return message;
  }

  const code = /^Parser service returned (\d{3}) \(([a-z_]+)\)$/.exec(message);

  if (code) {
    return parserFailure(Number(code[1]), code[2]);
  }

  if (/^File is \d+ bytes; the parser reads at most/.test(message)) {
    return 'upload_limit';
  }

  const legacy = /^Parser service returned (\d{3})\b/.exec(message);

  if (!legacy) {
    return 'failed';
  }

  const status = Number(legacy[1]);

  if (status === 413 && /archive inflates|archive limit/i.test(message)) {
    return 'archive_limit';
  }

  if (status === 422) {
    if (/parser process exited|worker exited/i.test(message)) {
      return 'worker_exit';
    }

    if (/MemoryError|memory limit|out of memory|needs more memory/i.test(message)) {
      return 'memory_limit';
    }

    if (/Unicode(?:Decode|Encode)Error/i.test(message)) {
      return 'encoding';
    }

    if (/password|encrypted/i.test(message)) {
      return 'encrypted';
    }
  }

  return parserFailure(status, null);
}
