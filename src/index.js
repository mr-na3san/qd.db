const QuantumDB = require('./quantum');
const {
  InvalidKey,
  InvalidValue,
  ReadError,
  WriteError,
  NotArrayError,
  InvalidNumberError,
  TransactionError,
  TimeoutError
} = require('./utils/errors');

// The error classes are part of the published type definitions
// (types/index.d.ts), so they are exported here as well. Without this, code
// that imports them by name received undefined at runtime.
module.exports = {
  QuantumDB,
  InvalidKey,
  InvalidValue,
  ReadError,
  WriteError,
  NotArrayError,
  InvalidNumberError,
  TransactionError,
  TimeoutError,
  Errors: {
    InvalidKey,
    InvalidValue,
    ReadError,
    WriteError,
    NotArrayError,
    InvalidNumberError,
    TransactionError,
    TimeoutError
  }
};
