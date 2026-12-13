export class BridgeError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'BridgeError';
    this.code = code;
    this.details = details;
  }

  toJSON() {
    return {
      ok: false,
      error: {
        code: this.code,
        message: this.message,
        ...(this.details === undefined ? {} : { details: this.details })
      }
    };
  }
}

export function fail(code, message, details) {
  throw new BridgeError(code, message, details);
}

export function isSqliteBusy(error) {
  const message = String(error?.message ?? error);
  return /SQLITE_BUSY|database is locked|database table is locked/i.test(message);
}
