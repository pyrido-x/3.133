const { timingSafeEqual } = require('node:crypto');
const supabase = require('./supabase-config');

const gameCost = 20;
const terrain = { white: '.', gray: '#', blue: '~', green: 'T' };
const targetModes = new Set(['spawn', 'normal', 'blink', 'tree-jump', 'defuse']);
const validPoint = p => Number.isInteger(p?.r) && Number.isInteger(p?.c) &&
    p.r >= 0 && p.r < 10 && p.c >= 0 && p.c < 10;

function enabled() {
    return Boolean(process.env.DEEPSEEK_API_KEY?.trim() && process.env.DEEPSEEK_TRIAL_CODE?.length >= 16);
}

function acceptsCode(value) {
    if (!enabled() || typeof value !== 'string' || value.length > 128) return false;
    const code = Buffer.from(value);
    const expected = Buffer.from(process.env.DEEPSEEK_TRIAL_CODE);
    return code.length === expected.length && timingSafeEqual(code, expected);
}

async function chargeChallenge(token) {
    if (typeof token !== 'string' || token.length > 4096 ||
        !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) return { ok: false, reason: 'login' };

    const response = await fetch(supabase.url + '/rest/v1/rpc/pay_deepseek_challenge', {
        method: 'POST',
        headers: {
            apikey: supabase.anonKey,
            Authorization: 'Bearer ' + token,
            'Content-Type': 'application/json'
        },
        body: '{}',
        signal: AbortSignal.timeout(7000)
    });
    if (response.status === 401 || response.status === 403) return { ok: false, reason: 'login' };
    if (!response.ok) throw new Error('Coin RPC HTTP ' + response.status);
    return await response.json();
}

function buildTurn(state) {
    const ai = state?.players?.[2];
    const opponent = state?.players?.[1];
    const grid = state?.gridData;
    const placing = ai?.r === -1 && ai?.c === -1;
    if (!ai?.alive || (!placing && !validPoint(ai)) || !Array.isArray(grid) || grid.length !== 10 ||
        !grid.every(row => Array.isArray(row) && row.length === 10)) return null;

    const seen = new Set(Array.isArray(ai.knowledge) ? ai.knowledge : []);
    const explored = [];
    const board = grid.map((row, r) => row.map((cell, c) => {
        if (seen.has(r + ',' + c) && Number.isInteger(cell?.num) && cell.num >= 100 && cell.num <= 999) {
            explored.push([r, c, cell.num, cell.mineP2 === true]);
        }
        return Object.hasOwn(terrain, cell?.type) ? terrain[cell.type] : '?';
    }).join(''));
    return {
        board,
        explored,
        self: { at: placing ? null : [ai.r, ai.c], sp: Number.isFinite(ai.sp) ? ai.sp : 0 },
        opponent: opponent?.alive && validPoint(opponent) && seen.has(opponent.r + ',' + opponent.c)
            ? [opponent.r, opponent.c] : null,
        recentSteps: Array.isArray(ai.history) ? ai.history.slice(-8).filter(validPoint).map(({r, c}) => [r, c]) : []
    };
}

function parseAction(result) {
    if (result?.mode === 'mine') return { mode: 'mine' };
    if (targetModes.has(result?.mode) && validPoint(result)) {
        return { mode: result.mode, r: result.r, c: result.c };
    }
    if (result?.mode === 'blast' && Array.isArray(result.path) && result.path.length >= 1 &&
        result.path.length <= 3 && result.path.every(validPoint)) {
        return { mode: 'blast', blastPath: result.path.map(({r, c}) => ({ r, c })) };
    }
    return null;
}

async function chooseAction(turn) {
    const response = await fetch('https://api.deepseek.com/chat/completions', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + process.env.DEEPSEEK_API_KEY, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(5000),
        body: JSON.stringify({
            model: process.env.DEEPSEEK_MODEL || 'deepseek-flash',
            thinking: { type: 'disabled' },
            response_format: { type: 'json_object' },
            max_tokens: 220,
            messages: [
                { role: 'system', content: [
                    'You play 3.133, a fog-of-war game. Infer a move from the visible state and your recent steps. Your goal is to win. Do not assume hidden information.',
                    'Coordinates are zero-based [row,column]. Board: . plain, # mountain, ~ water, T tree. Explored entries contain row, column, number, and own mine.',
                    'If self.at is null, use spawn on a plain cell. Otherwise normal moves one orthogonal step without entering mountains, or between any two cells in the same connected body of water.',
                    'Blink costs 3 SP and cannot start in water. Tree-jump starts on a tree and costs 0. Both can target a plain or tree within Manhattan distance 1 to 3.',
                    'Mine costs 2 SP and places a mine under you on a plain cell without a mine. Defuse costs 1 SP and reveals one orthogonally adjacent cell and removes its enemy mine if present.',
                    'Blast costs 7 SP and cannot start in water. Give 1 to 3 consecutive orthogonal cells, starting adjacent to you; blast cannot enter water.',
                    'Moving onto the opponent or blasting their square eliminates them. Enemy mines are hidden and lethal. An unused plain cell with middle digit 1 awards SP; middle digit 2 slows you.',
                    'Output one JSON action with a "reason" field: a short Simplified Chinese explanation for the player, under 35 Chinese characters. State the immediate tactical goal or tradeoff of this exact action using only visible information. Be concrete, acknowledge guesses, and give a summary, not step-by-step reasoning.',
                    'Examples: {"mode":"normal","r":2,"c":3,"reason":"保留SP，先绕开狭窄路口"}, {"mode":"mine","reason":"在对手可能经过的路口设伏"}, {"mode":"blast","path":[{"r":2,"c":3},{"r":2,"c":4}],"reason":"尝试命中视野内的对手"}'
                ].join(' ') },
                { role: 'user', content: JSON.stringify(turn) }
            ]
        })
    });
    if (!response.ok) throw new Error('DeepSeek HTTP ' + response.status);
    const data = await response.json();
    const result = JSON.parse(data.choices?.[0]?.message?.content || '{}');
    const action = parseAction(result);
    if (!action) return null;
    const reason = typeof result.reason === 'string' ? result.reason.replace(/\s+/g, ' ').trim() : '';
    return { ...action, reason: Array.from(reason).slice(0, 56).join('') };
}

module.exports = { enabled, acceptsCode, gameCost, chargeChallenge, buildTurn, chooseAction };
