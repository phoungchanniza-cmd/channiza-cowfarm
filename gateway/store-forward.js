/**
 * gateway/store-forward.js — GATEWAY ROLE 3: store-and-forward
 * ------------------------------------------------------------
 * Sends JSON messages to the cloud. When the cloud link is down, messages are
 * written to a local SQLite table instead (so they survive even a gateway
 * restart). When the link comes back, the backlog is uploaded
 * OLDEST FIRST (ordered by the original measured_at), one message at a time,
 * and a row is deleted only after the cloud broker acknowledged it (MQTT
 * QoS 1 PUBACK). While the backlog is draining, new messages are queued
 * behind it, so the cloud always receives the data in time order.
 *
 * Delivery guarantee: "at least once". If the link dies just after a send,
 * we cannot know whether the cloud got it, so the last few messages are
 * queued again. The cloud therefore de-duplicates on (device_id, seq).
 *
 * The original measured_at is never changed; buffered messages are only
 * marked with flags.buffered = true (alerts: buffered = true).
 */
const RESEND_ON_LINK_LOSS = 3; // last N sends whose delivery we cannot be sure about

class StoreForward {
  /**
   * @param {object} o
   * @param {Database} o.db       gateway SQLite (buffer table)
   * @param {(topic, obj) => Promise} o.publish  resolves when the cloud acknowledged
   * @param {() => number} o.now  clock (ms)
   * @param {object} [o.log]
   */
  constructor({ db, publish, now, log }) {
    this.db = db;
    this.publish = publish;
    this.now = now;
    this.log = log || { info() {}, warn() {} };
    this.online = false;
    this.flushing = false;
    this.recent = []; // ring of last sent messages (for at-least-once resend)
    this.stats = { sent_direct: 0, buffered: 0, uploaded_from_buffer: 0, requeued: 0 };
    this.qInsert = db.prepare('INSERT INTO buffer (topic, sort_ts, payload, queued_at) VALUES (?, ?, ?, ?)');
    this.qBatch = db.prepare('SELECT * FROM buffer ORDER BY sort_ts, id LIMIT 100');
    this.qDelete = db.prepare('DELETE FROM buffer WHERE id = ?');
    this.qCount = db.prepare('SELECT COUNT(*) AS n FROM buffer');
  }

  count() {
    return this.qCount.get().n;
  }

  /**
   * Send a message now if possible, otherwise buffer it.
   * @param {string} topic
   * @param {object} msg
   * @param {number} sortTs  measured_at (ms) — the upload order key
   * @returns {Promise<'sent'|'buffered'>}
   */
  async send(topic, msg, sortTs) {
    // Only send directly if nothing older is waiting, to keep time order.
    if (this.online && !this.flushing && this.count() === 0) {
      try {
        await this.publish(topic, msg);
        this.remember(topic, msg, sortTs);
        this.stats.sent_direct += 1;
        return 'sent';
      } catch {
        // link failed during send -> fall through and buffer it
      }
    }
    this.enqueue(topic, msg, sortTs);
    return 'buffered';
  }

  enqueue(topic, msg, sortTs) {
    const copy = structuredClone(msg);
    if (copy.flags) copy.flags.buffered = true; // telemetry: mark as back-filled
    else copy.buffered = true; // alerts / events
    this.qInsert.run(topic, sortTs, JSON.stringify(copy), this.now());
    this.stats.buffered += 1;
  }

  remember(topic, msg, sortTs) {
    this.recent.push({ topic, msg, sortTs });
    if (this.recent.length > RESEND_ON_LINK_LOSS) this.recent.shift();
  }

  /** Called by the cloud link when it connects / disconnects. */
  setOnline(online) {
    if (online === this.online) return;
    this.online = online;
    if (!online) {
      // We can't be sure the last messages reached the cloud: queue them again.
      for (const r of this.recent) this.enqueue(r.topic, r.msg, r.sortTs);
      this.stats.requeued += this.recent.length;
      if (this.recent.length) this.log.info(`link lost: re-queued last ${this.recent.length} messages (at-least-once delivery)`);
      this.recent = [];
    } else {
      this.flush();
    }
  }

  /**
   * Upload the backlog in measured_at order. Safe to call repeatedly: if an
   * upload is already running, the caller gets that same promise.
   */
  flush() {
    if (!this.online) return Promise.resolve();
    if (!this.flushPromise) this.flushPromise = this.drain().finally(() => { this.flushPromise = null; });
    return this.flushPromise;
  }

  async drain() {
    this.flushing = true;
    let uploaded = 0;
    let failed = false;
    try {
      const total = this.count();
      if (total) this.log.info(`link up: uploading backlog of ${total} messages (oldest first)`);
      for (;;) {
        const rows = this.qBatch.all();
        if (!rows.length || !this.online) break;
        for (const row of rows) {
          if (!this.online) break;
          await this.publish(row.topic, JSON.parse(row.payload)); // throws if the link fails
          this.qDelete.run(row.id); // delete only after PUBACK
          uploaded += 1;
          this.stats.uploaded_from_buffer += 1;
        }
      }
    } catch (e) {
      failed = true;
      this.log.warn(`backlog upload interrupted: ${e.message}`);
    } finally {
      this.flushing = false;
      if (uploaded) this.log.info(`backlog upload finished: ${uploaded} messages sent, ${this.count()} left`);
    }
    // Messages may have been queued while we were finishing: go again
    // (after a pause if the upload failed, so we don't hammer a broken link).
    if (this.online && this.count() > 0) setTimeout(() => this.flush(), failed ? 2000 : 20);
  }
}

module.exports = { StoreForward };
