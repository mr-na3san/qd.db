const defaultMaxBatchSize = 100;
const defaultMaxWaitTimeMs = 50;
const defaultOperationTimeoutMs = 30000;
const queueSizeMultiplier = 100;
const defaultRetryAttempts = 3;
const initialRetryDelayMs = 100;
const maxRetryDelayMs = 5000;

class BatchQueueFullError extends Error {
  constructor(message = 'Batch queue is full. Too many pending operations.') {
    super(message);
    this.name = 'BatchQueueFullError';
  }
}

class BatchManager {
  constructor(executeCallback, maxBatchSize = defaultMaxBatchSize, maxWaitTime = defaultMaxWaitTimeMs, operationTimeout = defaultOperationTimeoutMs, maxQueueSize = null) {
    this.executeCallback = executeCallback;
    this.maxBatchSize = maxBatchSize;
    this.maxWaitTime = maxWaitTime;
    this.operationTimeout = operationTimeout;
    this.maxQueueSize = maxQueueSize || (maxBatchSize * queueSizeMultiplier);
    this.queue = [];
    this.inFlight = 0;
    this.timer = null;
    this.isProcessing = false;
    this.processingPromise = null;
    this.retryAttempts = defaultRetryAttempts;
    this.retryDelay = initialRetryDelayMs;
    this.closed = false;
  }

  async add(operation) {
    if (this.closed) {
      throw new BatchQueueFullError('Batch manager is closed');
    }

    let currentDelay = initialRetryDelayMs;
    let attempts = 0;

    while (attempts < this.retryAttempts) {
      if (this.closed) {
        throw new BatchQueueFullError('Batch manager is closed');
      }

      if (this.queue.length < this.maxQueueSize) {
        return new Promise((resolve, reject) => {
          this.queue.push({ operation, resolve, reject });

          if (this.queue.length >= this.maxBatchSize) {
            this.scheduleFlush();
          } else if (!this.timer && !this.isProcessing) {
            this.timer = setTimeout(() => this.scheduleFlush(), this.maxWaitTime);
          }
        });
      }

      attempts++;
      if (attempts < this.retryAttempts) {
        await new Promise(resolve => setTimeout(resolve, currentDelay));
        currentDelay = Math.min(currentDelay * 2, maxRetryDelayMs);
      }
    }

    throw new BatchQueueFullError();
  }

  async scheduleFlush() {
    if (this.isProcessing) {
      if (this.processingPromise) {
        try {
          await this.processingPromise;
        } catch {
          // The failure belongs to the batch that was already in flight; the
          // caller that scheduled this flush still needs its own queue drained.
        }
      }
      if (this.queue.length > 0) {
        return this.flush();
      }
      return;
    }
    return this.flush();
  }

  async flush() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }

    if (this.queue.length === 0) {
      return;
    }

    if (this.isProcessing && this.processingPromise) {
      try {
        await this.processingPromise;
      } catch {
        // The previous batch failed; the items queued for this flush are
        // independent of it and still need to be written.
      }
      if (this.queue.length === 0) {
        return;
      }
    }

    this.isProcessing = true;

    const batchSize = Math.min(this.queue.length, this.maxBatchSize);
    const batch = this.queue.slice(0, batchSize);
    this.queue = this.queue.slice(batchSize);
    this.inFlight = batch.length;

    // Assign processingPromise synchronously so a concurrent flush() sees the
    // in-flight batch instead of starting a second one.
    this.processingPromise = (async () => {
      let timeoutId = null;
      let isTimedOut = false;

      try {
        const timeoutPromise = new Promise((_, reject) => {
          timeoutId = setTimeout(() => {
            isTimedOut = true;
            reject(new Error('Batch operation timeout'));
          }, this.operationTimeout);
        });

        const operationPromise = Promise.resolve(this.executeCallback(batch.map(item => item.operation)));

        await Promise.race([operationPromise, timeoutPromise]);

        if (!isTimedOut) {
          batch.forEach(item => item.resolve());
        }
      } catch (error) {
        batch.forEach(item => item.reject(error));
      } finally {
        if (timeoutId) {
          clearTimeout(timeoutId);
        }
        this.isProcessing = false;
        this.processingPromise = null;
        this.inFlight = 0;

        if (this.queue.length > 0) {
          setImmediate(() => {
            this.flush().catch(() => {});
          });
        }
      }
    })();

    await this.processingPromise;
  }

  /**
   * Get queue size, including the batch currently being written
   * @returns {number} Current queue size
   */
  size() {
    return this.queue.length + this.inFlight;
  }

  /**
   * Clear queue without executing, rejecting every pending operation so no
   * caller is left waiting on a promise that will never settle.
   * @param {Error} [reason] Rejection reason for pending operations
   */
  clear(reason) {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }

    const error = reason instanceof Error
      ? reason
      : new Error('Batch queue cleared before the operation was written');

    const pending = this.queue;
    this.queue = [];
    pending.forEach(item => item.reject(error));
  }

  /**
   * Refuse new operations and reject anything still queued.
   * @param {Error} [reason] Rejection reason
   */
  close(reason) {
    this.closed = true;
    this.clear(reason);
  }
}

module.exports = BatchManager;
module.exports.BatchQueueFullError = BatchQueueFullError;
