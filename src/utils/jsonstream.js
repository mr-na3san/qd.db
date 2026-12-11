/**
 * Incremental reader for backup files.
 *
 * A backup is a single JSON object:
 *   { "version": "...", "timestamp": "...", "data": { key: value, ... }, "entries": N }
 *
 * Restoring a large backup with JSON.parse() needs the whole file in memory.
 * This reader walks the same format chunk by chunk and hands back one entry at
 * a time, so memory stays proportional to the largest single value instead of
 * the whole file. Anything malformed is rejected instead of being skipped.
 */
class BackupStreamReader {
  constructor(readable) {
    this.iterator = readable[Symbol.asyncIterator]();
    this.buffer = '';
    this.pos = 0;
    this.eof = false;
    this.consumed = 0;
  }

  async pull() {
    if (this.eof) return false;
    const next = await this.iterator.next();
    if (next.done) {
      this.eof = true;
      return false;
    }
    this.buffer += typeof next.value === 'string' ? next.value : next.value.toString('utf8');
    return true;
  }

  compact() {
    if (this.pos > 65536) {
      this.consumed += this.pos;
      this.buffer = this.buffer.slice(this.pos);
      this.pos = 0;
    }
  }

  async skipWhitespace() {
    for (;;) {
      while (this.pos < this.buffer.length) {
        const code = this.buffer.charCodeAt(this.pos);
        if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
          this.pos++;
        } else {
          return;
        }
      }
      if (!(await this.pull())) return;
    }
  }

  async peek() {
    await this.skipWhitespace();
    if (this.pos >= this.buffer.length) return null;
    return this.buffer[this.pos];
  }

  async expect(char) {
    const found = await this.peek();
    if (found !== char) {
      throw new Error(`Expected "${char}" but found ${found === null ? 'end of file' : `"${found}"`}`);
    }
    this.pos++;
  }

  async readString() {
    const first = await this.peek();
    if (first !== '"') {
      throw new Error(`Expected a JSON string but found ${first === null ? 'end of file' : `"${first}"`}`);
    }
    this.pos++;

    for (;;) {
      let start = this.pos;
      while (this.pos < this.buffer.length) {
        const code = this.buffer.charCodeAt(this.pos);
        if (code === 0x5c) {
          // escape: skip the next char, pulling if it has not arrived yet
          this.pos += 2;
          if (this.pos > this.buffer.length) {
            this.pos = this.buffer.length;
            break;
          }
          continue;
        }
        if (code === 0x22) {
          const raw = this.buffer.slice(start, this.pos);
          this.pos++;
          this.compact();
          try {
            return JSON.parse(`"${raw}"`);
          } catch (error) {
            throw new Error('Invalid JSON string in backup file');
          }
        }
        this.pos++;
      }

      // Ran out of buffer in the middle of a string: pull more and rescan from
      // the start of this string.
      this.pos = start;
      if (!(await this.pull())) {
        throw new Error('Unexpected end of file inside a string');
      }
      // Guard against a runaway string that never terminates.
      if (this.buffer.length - this.pos > 512 * 1024 * 1024) {
        throw new Error('Backup file contains an unterminated string');
      }
    }
  }

  /**
   * Read one complete JSON value and return its raw text.
   * @returns {Promise<string>} Raw JSON text
   */
  async readValueRaw() {
    await this.skipWhitespace();

    for (;;) {
      const start = this.pos;
      let depth = 0;
      let inString = false;
      let escaped = false;
      let i = this.pos;

      for (; i < this.buffer.length; i++) {
        const char = this.buffer[i];

        if (inString) {
          if (escaped) {
            escaped = false;
          } else if (char === '\\') {
            escaped = true;
          } else if (char === '"') {
            inString = false;
          }
          continue;
        }

        if (char === '"') {
          inString = true;
          continue;
        }

        if (char === '{' || char === '[') {
          depth++;
          continue;
        }

        if (char === '}' || char === ']') {
          if (depth === 0) {
            // A container closed while we are at the top level: the value ended
            // before this character.
            break;
          }
          depth--;
          if (depth === 0) {
            i++;
            break;
          }
          continue;
        }

        if (char === ',' && depth === 0) {
          break;
        }

        if ((char === ' ' || char === '\n' || char === '\r' || char === '\t') && depth === 0) {
          break;
        }
      }

      if (i >= this.buffer.length && !this.eof) {
        this.pos = start;
        if (!(await this.pull())) {
          // fall through to the final check below
        }
        continue;
      }

      const raw = this.buffer.slice(start, i).trim();
      this.pos = i;

      if (raw === '') {
        throw new Error('Expected a JSON value but found nothing');
      }

      try {
        JSON.parse(raw);
      } catch (error) {
        throw new Error(`Invalid JSON value in backup file: ${error.message}`);
      }

      this.compact();
      return raw;
    }
  }
}

/**
 * Stream a backup file, calling onEntry for each entry inside "data".
 * @param {import('stream').Readable} readable Source stream
 * @param {(key: string, rawValue: string) => Promise<void>|void} onEntry Entry handler
 * @returns {Promise<{version: string, timestamp: string, entries: number|null, count: number}>}
 */
async function readBackupStream(readable, onEntry) {
  const reader = new BackupStreamReader(readable);
  const header = { version: undefined, timestamp: undefined, entries: null };
  let count = 0;
  let sawData = false;

  try {
    await reader.expect('{');

    let first = true;
    for (;;) {
      const next = await reader.peek();
      if (next === '}') {
        reader.pos++;
        break;
      }
      if (next === null) {
        throw new Error('Unexpected end of file inside the backup object');
      }
      if (!first) {
        await reader.expect(',');
      }
      first = false;

      const key = await reader.readString();
      await reader.expect(':');

      if (key === 'data') {
        if (sawData) {
          throw new Error('Backup file has more than one "data" section');
        }
        sawData = true;
        await reader.expect('{');

        let firstEntry = true;
        for (;;) {
          const entryNext = await reader.peek();
          if (entryNext === '}') {
            reader.pos++;
            break;
          }
          if (entryNext === null) {
            throw new Error('Unexpected end of file inside the backup data');
          }
          if (!firstEntry) {
            await reader.expect(',');
          }
          firstEntry = false;

          const entryKey = await reader.readString();
          await reader.expect(':');
          const rawValue = await reader.readValueRaw();
          count++;
          await onEntry(entryKey, rawValue);
        }
        continue;
      }

      const rawValue = await reader.readValueRaw();
      if (key === 'version' || key === 'timestamp' || key === 'entries') {
        let parsed;
        try {
          parsed = JSON.parse(rawValue);
        } catch (error) {
          throw new Error(`Backup field "${key}" is not valid JSON`);
        }
        if (key === 'entries') {
          if (typeof parsed !== 'number' || !Number.isInteger(parsed) || parsed < 0) {
            throw new Error('Backup field "entries" must be a non-negative integer');
          }
          header.entries = parsed;
        } else {
          header[key] = parsed;
        }
      }
    }

    // Reject trailing garbage so a truncated-then-appended file cannot pass.
    if ((await reader.peek()) !== null) {
      throw new Error('Backup file has trailing content after the top-level object');
    }
  } finally {
    if (typeof readable.destroy === 'function' && !readable.destroyed) {
      readable.destroy();
    }
  }

  if (!sawData) {
    throw new Error('Backup file is missing its "data" section');
  }

  return { version: header.version, timestamp: header.timestamp, entries: header.entries, count };
}

module.exports = { readBackupStream, BackupStreamReader };
