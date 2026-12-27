const EventEmitter = require('events');

class WatcherManager extends EventEmitter {
  /**
   * Create watcher manager
   * @param {Object} options Options
   * @param {number} [options.maxWatchers=1000] Maximum number of watchers
   */
  constructor(options = {}) {
    super();
    this.watchers = new Map();
    this.watcherId = 0;
    this.maxWatchers = options.maxWatchers || 1000;
    this.watcherErrors = new Map();
    this.maxErrorsBeforeDisable = options.maxErrorsBeforeDisable || 10;
    this.watcherCallCounts = new Map();
    this.rateLimitWindow = options.rateLimitWindow || 1000;
    this.maxCallsPerWindow = options.maxCallsPerWindow || 1000;
    this.droppedEvents = 0;

    this.on('error', (errorInfo) => {
      const { defaultLogger } = require('../utils/logger');
      const message = errorInfo && errorInfo.error && errorInfo.error.message
        ? errorInfo.error.message
        : String(errorInfo && errorInfo.error);
      defaultLogger.error('Watcher error:', message, 'for key:', errorInfo && errorInfo.key);
    });
  }

  /**
   * Add watcher for key pattern
   * @param {string|RegExp} pattern Key pattern to watch
   * @param {Function} callback Callback function
   * @returns {number} Watcher ID
   */
  watch(pattern, callback) {
    if (typeof callback !== 'function') {
      throw new TypeError('Callback must be a function');
    }

    if (pattern === null || pattern === undefined) {
      throw new TypeError('Pattern cannot be null or undefined');
    }

    if (typeof pattern !== 'string' && !(pattern instanceof RegExp)) {
      throw new TypeError('Pattern must be a string or RegExp');
    }

    if (this.watchers.size >= this.maxWatchers) {
      throw new Error(`Maximum number of watchers (${this.maxWatchers}) reached`);
    }

    const id = ++this.watcherId;
    const matcher = this.createMatcher(pattern);

    this.watchers.set(id, {
      pattern: pattern,
      matcher: matcher,
      callback: callback
    });

    return id;
  }

  /**
   * Remove watcher
   * @param {number} id Watcher ID
   * @returns {boolean} True if watcher was removed
   */
  unwatch(id) {
    const removed = this.watchers.delete(id);
    // Bookkeeping for a watcher that no longer exists would grow without bound
    // as watchers are added and removed over the life of the process.
    this.watcherErrors.delete(id);
    this.watcherCallCounts.delete(id);
    return removed;
  }

  /**
   * Clear all watchers
   */
  clearWatchers() {
    this.watchers.clear();
    this.watcherErrors.clear();
    this.watcherCallCounts.clear();
  }

  /**
   * Emit a global event without letting a listener's exception escape into the
   * database operation that triggered it.
   * @private
   */
  safeEmit(event, payload) {
    try {
      this.emit(event, payload);
    } catch (error) {
      const { defaultLogger } = require('../utils/logger');
      defaultLogger.error(`Event listener for "${event}" threw:`, error && error.message);
    }
  }

  notify(event, key, value, oldValue = undefined, options = {}) {
    const now = Date.now();

    for (const [id, watcher] of this.watchers) {
      let matched = false;
      try {
        matched = watcher.matcher(key);
      } catch (error) {
        matched = false;
      }

      if (matched) {
        const errorCount = this.watcherErrors.get(id) || 0;
        if (errorCount >= this.maxErrorsBeforeDisable) {
          continue;
        }

        if (!this.watcherCallCounts.has(id)) {
          this.watcherCallCounts.set(id, {
            calls: [],
            windowStart: now
          });
        }

        if (!options.unlimited) {
          const callInfo = this.watcherCallCounts.get(id);

          callInfo.calls = callInfo.calls.filter(
            timestamp => now - timestamp < this.rateLimitWindow
          );

          if (callInfo.calls.length >= this.maxCallsPerWindow) {
            this.droppedEvents++;
            continue;
          }

          callInfo.calls.push(now);
        }

        try {
          watcher.callback({
            event: event,
            key: key,
            value: value,
            oldValue: oldValue,
            timestamp: now
          });
        } catch (error) {
          const newErrorCount = errorCount + 1;
          this.watcherErrors.set(id, newErrorCount);

          this.safeEmit('error', {
            watcherId: id,
            error: error,
            key: key,
            errorCount: newErrorCount,
            disabled: newErrorCount >= this.maxErrorsBeforeDisable
          });

          if (newErrorCount >= this.maxErrorsBeforeDisable) {
            const { defaultLogger } = require('../utils/logger');
            defaultLogger.warn(`Watcher ${id} disabled after ${newErrorCount} errors`);
          }
        }
      }
    }

    this.safeEmit(event, { event, key, value, oldValue, timestamp: now });
  }

  /**
   * Create matcher function for pattern
   * @private
   * @param {string|RegExp} pattern Pattern to match
   * @returns {Function} Matcher function
   */
  createMatcher(pattern) {
    if (pattern instanceof RegExp) {
      // A global or sticky pattern keeps lastIndex between calls and would
      // silently skip every other key.
      const regex = (pattern.global || pattern.sticky)
        ? new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ''))
        : pattern;
      return (key) => regex.test(key);
    }

    if (typeof pattern === 'string') {
      if (pattern.includes('*')) {
        const regexPattern = pattern
          .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
          .replace(/\*/g, '.*');
        const regex = new RegExp(`^${regexPattern}$`);
        return (key) => regex.test(key);
      }
      return (key) => key === pattern;
    }

    return () => false;
  }

  /**
   * Get all active watchers
   * @returns {Array} List of watcher info
   */
  getWatchers() {
    return Array.from(this.watchers.entries()).map(([id, watcher]) => ({
      id: id,
      pattern: watcher.pattern.toString()
    }));
  }

  /**
   * Get watcher count
   * @returns {number} Number of active watchers
   */
  getWatcherCount() {
    return this.watchers.size;
  }

  hasWatchers() {
    if (this.watchers.size > 0) {
      return true;
    }

    return ['set', 'delete', 'push', 'pull', 'add', 'subtract', 'clear'].some(name => this.listenerCount(name) > 0);
  }
}

module.exports = WatcherManager;
