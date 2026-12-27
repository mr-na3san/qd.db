class InvalidKey extends Error {
  constructor(message = 'Key must be a non-empty string', options) {
    super(message);
    this.name = 'InvalidKey';
    if (options && options.cause !== undefined) {
      this.cause = options.cause;
    }
  }
}

class InvalidValue extends Error {
  constructor(message = 'Invalid value provided', options) {
    super(message);
    this.name = 'InvalidValue';
    if (options && options.cause !== undefined) {
      this.cause = options.cause;
    }
  }
}

class ReadError extends Error {
  constructor(message = 'Failed to read from database', options) {
    super(message);
    this.name = 'ReadError';
    if (options && options.cause !== undefined) {
      this.cause = options.cause;
    }
  }
}

class WriteError extends Error {
  constructor(message = 'Failed to write to database', options) {
    super(message);
    this.name = 'WriteError';
    if (options && options.cause !== undefined) {
      this.cause = options.cause;
    }
  }
}

class NotArrayError extends Error {
  constructor(message = 'Target is not an array', options) {
    super(message);
    this.name = 'NotArrayError';
    if (options && options.cause !== undefined) {
      this.cause = options.cause;
    }
  }
}

class InvalidNumberError extends Error {
  constructor(message = 'Value must be a number', options) {
    super(message);
    this.name = 'InvalidNumberError';
    if (options && options.cause !== undefined) {
      this.cause = options.cause;
    }
  }
}

class TransactionError extends Error {
  constructor(message = 'Transaction failed', options) {
    super(message);
    this.name = 'TransactionError';
    if (options && options.cause !== undefined) {
      this.cause = options.cause;
    }
  }
}

class TimeoutError extends Error {
  constructor(message = 'Operation timed out', options) {
    super(message);
    this.name = 'TimeoutError';
    if (options && options.cause !== undefined) {
      this.cause = options.cause;
    }
  }
}

module.exports = {
  InvalidKey,
  InvalidValue,
  ReadError,
  WriteError,
  NotArrayError,
  InvalidNumberError,
  TransactionError,
  TimeoutError
};
