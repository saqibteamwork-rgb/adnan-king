'use strict';

/**
 * ADNAN KING :: Channel Drip Scheduler & Rate/Duration Customizer
 * Spreads reactions, poll votes, and channel follows across a configurable
 * count and time window (e.g. 25 bots over 1h) with active job tracking.
 */

const MAX_DURATION_MS = 24 * 60 * 60 * 1000; // 24 hours max
const activeJobs = new Map();
const seenJobKeys = new Map(); // jobKey -> timestamp (dedup for .arc posts)
let jobSeq = 0;

function parseDurationMs(raw) {
    if (raw == null) return null;
    let tok = String(raw).trim().toLowerCase();
    if (!tok) return null;
    tok = tok.replace(/^(time|t|dur|duration)=/i, '');
    if (tok === 'instant' || tok === 'now' || tok === '0' || tok === '0s' || tok === '0m' || tok === '0h') {
        return 0;
    }
    const m = tok.match(/^(\d+(?:\.\d+)?)(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/i);
    if (!m) return null;
    const val = parseFloat(m[1]);
    if (!Number.isFinite(val) || val < 0) return null;
    const unit = m[2][0];
    let mult = 1000;
    if (unit === 'm') mult = 60 * 1000;
    else if (unit === 'h') mult = 60 * 60 * 1000;
    else if (unit === 'd') mult = 24 * 60 * 60 * 1000;
    return Math.min(MAX_DURATION_MS, Math.round(val * mult));
}

function formatDurationShort(ms) {
    const n = Math.max(0, Math.round(Number(ms) || 0));
    if (n <= 0) return 'Instant';
    const sec = Math.round(n / 1000);
    if (sec < 60) return `${sec}s`;
    const min = Math.floor(sec / 60);
    if (min < 60) {
        const remS = sec % 60;
        return remS > 0 ? `${min}m ${remS}s` : `${min}m`;
    }
    const hrs = Math.floor(min / 60);
    const remM = min % 60;
    return remM > 0 ? `${hrs}h ${remM}m` : `${hrs}h`;
}

function parseCountToken(raw) {
    if (raw == null) return null;
    const tok = String(raw).trim().toLowerCase();
    if (!tok) return null;
    if (/^(all|unlimited|full)$/i.test(tok) || /^(count|limit|max|n|reacts|votes|followers|follows)=(all|0|unlimited)$/i.test(tok)) {
        return 0;
    }
    const kv = tok.match(/^(?:count|limit|max|n|reacts|votes|followers|follows)=(\d+)$/i);
    if (kv) return Math.min(5000, Math.max(0, parseInt(kv[1], 10)));
    const xMatch = tok.match(/^(\d+)x$/i);
    if (xMatch) return Math.min(5000, Math.max(1, parseInt(xMatch[1], 10)));
    return null;
}

/**
 * Extracts explicit count and duration tokens from command args while preserving
 * channel links, @newsletter JIDs, emojis, and vote options.
 */
function extractRateOverrides(args = [], opts = {}) {
    const mode = opts.mode || 'react'; // 'react' | 'vote' | 'follow' | 'arc'
    const hasFixedOpt = Boolean(opts.hasFixedOpt);
    const hasUrlPostId = Boolean(opts.hasUrlPostId);
    const hasQuoted = Boolean(opts.hasQuoted);

    let count = null;
    let durationMs = null;
    const remaining = [];
    const plainNumbers = [];

    for (const raw of (args || [])) {
        const tok = String(raw || '').trim();
        if (!tok) continue;

        if (/whatsapp\.com\/channel\//i.test(tok) || /@newsletter/i.test(tok)) {
            remaining.push(tok);
            continue;
        }

        const dur = parseDurationMs(tok);
        if (dur !== null) {
            durationMs = dur;
            continue;
        }

        const explicitCount = parseCountToken(tok);
        if (explicitCount !== null) {
            count = explicitCount;
            continue;
        }

        if (/^\d{1,5}$/.test(tok)) {
            plainNumbers.push({ tok, val: parseInt(tok, 10), idx: remaining.length });
            remaining.push(tok);
            continue;
        }

        remaining.push(tok);
    }

    // Resolve plain standalone numbers intelligently without stealing vote option or postId
    if (count === null && plainNumbers.length > 0) {
        const indicesToRemove = new Set();
        if (mode === 'arc' || mode === 'follow') {
            const picked = plainNumbers.find((p) => p.val >= 1 && p.val <= 5000);
            if (picked) {
                count = picked.val;
                indicesToRemove.add(picked.idx);
            }
        } else if (mode === 'vote') {
            if (hasFixedOpt) {
                const picked = plainNumbers.find((p) => p.val >= 1 && p.val <= 5000);
                if (picked) {
                    count = picked.val;
                    indicesToRemove.add(picked.idx);
                }
            } else if (plainNumbers.length >= 2) {
                // First small number is option (unless > 12), last reasonable number is count
                const last = plainNumbers[plainNumbers.length - 1];
                if (last.val >= 1 && last.val <= 5000) {
                    count = last.val;
                    indicesToRemove.add(last.idx);
                }
            }
        } else if (mode === 'react') {
            if (hasUrlPostId || hasQuoted) {
                const picked = plainNumbers.find((p) => p.val >= 1 && p.val <= 5000);
                if (picked) {
                    count = picked.val;
                    indicesToRemove.add(picked.idx);
                }
            } else if (plainNumbers.length >= 2) {
                const last = plainNumbers[plainNumbers.length - 1];
                if (last.val >= 1 && last.val <= 5000) {
                    count = last.val;
                    indicesToRemove.add(last.idx);
                }
            }
        }

        if (indicesToRemove.size > 0) {
            const filtered = remaining.filter((_, i) => !indicesToRemove.has(i));
            return { count, durationMs, cleanArgs: filtered };
        }
    }

    return { count, durationMs, cleanArgs: remaining };
}

function selectTargetItems(items = [], count = 0, shuffle = false) {
    const arr = Array.isArray(items) ? [...items] : [];
    if (shuffle && arr.length > 1) {
        for (let i = arr.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [arr[i], arr[j]] = [arr[j], arr[i]];
        }
    }
    if (count > 0 && count < arr.length) {
        return arr.slice(0, count);
    }
    return arr;
}

function hasRecentJobKey(jobKey, ttlMs = 15 * 60 * 1000) {
    if (!jobKey) return false;
    const now = Date.now();
    const prev = seenJobKeys.get(jobKey);
    if (prev && now - prev < ttlMs) return true;
    return false;
}

function markJobKeySeen(jobKey) {
    if (!jobKey) return;
    seenJobKeys.set(jobKey, Date.now());
    while (seenJobKeys.size > 2000) {
        seenJobKeys.delete(seenJobKeys.values().next().value);
    }
}

/**
 * Schedules execution across `items` capped to `count` and spread across `durationMs`.
 * Returns immediately with job metadata; timers run asynchronously in the background.
 */
function startDripJob({
    jobKey = null,
    type = 'react',
    label = 'Channel Task',
    items = [],
    count = 0,
    durationMs = 0,
    minStaggerMs = 220,
    shuffle = false,
    perItemFn
}) {
    if (jobKey && hasRecentJobKey(jobKey)) {
        return { skipped: true, reason: 'duplicate' };
    }
    const targets = selectTargetItems(items, count, shuffle);
    if (!targets.length || typeof perItemFn !== 'function') {
        return { skipped: true, reason: 'empty', total: 0 };
    }
    if (jobKey) markJobKeySeen(jobKey);

    const id = `${type}-${++jobSeq}`;
    const safeDur = Math.max(0, Math.min(MAX_DURATION_MS, Number(durationMs) || 0));
    const startedAt = Date.now();
    const total = targets.length;
    const estEnd = safeDur > 0 ? startedAt + safeDur : startedAt + total * minStaggerMs;

    const job = {
        id,
        jobKey,
        type,
        label,
        total,
        completed: 0,
        succeeded: 0,
        failed: 0,
        durationMs: safeDur,
        startedAt,
        endsAt: estEnd,
        cancelled: false,
        timers: new Set()
    };
    activeJobs.set(id, job);

    const finalizeIfDone = () => {
        if (job.completed >= job.total || job.cancelled) {
            for (const t of job.timers) clearTimeout(t);
            job.timers.clear();
            activeJobs.delete(id);
        }
    };

    targets.forEach((item, idx) => {
        let delayMs = idx * minStaggerMs;
        if (safeDur > 0 && total > 1) {
            const base = Math.round((idx / (total - 1)) * safeDur);
            const jitterMax = Math.min(8000, Math.floor((safeDur / total) * 0.15));
            const jitter = idx === 0 || idx === total - 1 ? 0 : Math.floor((Math.random() * 2 - 1) * jitterMax);
            delayMs = Math.max(50, Math.min(safeDur, base + jitter));
        } else if (safeDur > 0 && total === 1) {
            delayMs = 50;
        }

        const t = setTimeout(async () => {
            job.timers.delete(t);
            if (job.cancelled) {
                finalizeIfDone();
                return;
            }
            try {
                const res = await perItemFn(item, idx, total);
                if (res === false) job.failed++;
                else job.succeeded++;
            } catch (_) {
                job.failed++;
            } finally {
                job.completed++;
                finalizeIfDone();
            }
        }, delayMs);
        t.unref?.();
        job.timers.add(t);
    });

    return {
        skipped: false,
        id,
        total,
        durationMs: safeDur,
        endsAt: estEnd
    };
}

function getActiveJobs() {
    const now = Date.now();
    return Array.from(activeJobs.values()).map((j) => ({
        id: j.id,
        type: j.type,
        label: j.label,
        total: j.total,
        completed: j.completed,
        succeeded: j.succeeded,
        failed: j.failed,
        durationMs: j.durationMs,
        remainingMs: Math.max(0, j.endsAt - now)
    }));
}

function cancelJob(id) {
    const job = activeJobs.get(id);
    if (!job) return false;
    job.cancelled = true;
    for (const t of job.timers) clearTimeout(t);
    job.timers.clear();
    activeJobs.delete(id);
    return true;
}

function cancelAllJobs(type = null) {
    let count = 0;
    for (const [id, job] of Array.from(activeJobs.entries())) {
        if (type && job.type !== type) continue;
        job.cancelled = true;
        for (const t of job.timers) clearTimeout(t);
        job.timers.clear();
        activeJobs.delete(id);
        count++;
    }
    return count;
}

module.exports = {
    parseDurationMs,
    formatDurationShort,
    parseCountToken,
    extractRateOverrides,
    selectTargetItems,
    hasRecentJobKey,
    markJobKeySeen,
    startDripJob,
    getActiveJobs,
    cancelJob,
    cancelAllJobs
};
