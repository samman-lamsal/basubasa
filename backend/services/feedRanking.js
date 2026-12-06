'use strict';

// Rank only an already-authorized, bounded newest-first page. Pagination keeps
// the database's last candidate, not the last displayed item. No cross-user
// cache, behavioral tracking, aggregate popularity score or external ranker.
function feedOrder(value) {
    if (value === undefined || value === 'recent') return 'recent';
    if (value === 'recommended') return value;
    throw Object.assign(new Error('Invalid feed order'), { status: 400 });
}

function rankFeedPage(rows) {
    if (!Array.isArray(rows) || rows.length > 50) throw new TypeError('Bounded authorized page required');
    const seen = new Set();
    const candidates = rows.filter(row => {
        if (!row || typeof row.id !== 'string' || seen.has(row.id)) return false;
        seen.add(row.id); return true;
    }).map((row, index) => ({ row, index }));
    const ranked = [];
    // Explicit dislike is always a negative signal. A follow cannot erase it.
    for (const disliked of [false, true]) {
        const remaining = candidates.filter(x => (x.row.my_reaction === 'dislike') === disliked)
            .sort((a,b) => Number(b.row.is_followed === true) - Number(a.row.is_followed === true) || a.index-b.index);
        while (remaining.length) {
            const previous = ranked.at(-1);
            // Prefer another creator when available; preserve priority/recency
            // among those alternatives. Sparse pages keep every eligible item.
            let next = previous ? remaining.findIndex(x => (x.row.account_id || x.row.id) !== (previous.account_id || previous.id)) : 0;
            if (next < 0) next = 0;
            ranked.push(remaining.splice(next,1)[0].row);
        }
    }
    return ranked;
}

module.exports = { feedOrder, rankFeedPage };
